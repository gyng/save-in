import { options } from "../config/options-data.ts";
import { webExtensionApi } from "../platform/web-extension-api.ts";
import { backgroundRuntime } from "./runtime.ts";
import { MESSAGE_TYPES } from "../shared/constants.ts";
import {
  isScriptMediaFromVisit,
  isWholeFileScriptMediaRequest,
  type ScriptMediaVisit,
} from "../automation/automatic-routing.ts";
import {
  classifyUrlKind,
  isMediaSourceKind,
  isPageSourceKind,
  SCRIPT_MEDIA_SOURCE_LIMIT,
  type PageSourceKind,
} from "../shared/page-source.ts";
import {
  SCRIPT_MEDIA_BY_TAB_SESSION_KEY,
  SCRIPT_MEDIA_STREAM_DOCUMENTS_SESSION_KEY,
} from "../shared/storage-keys.ts";
import type { ScriptMediaReplayEntry } from "../shared/message-protocol.ts";

// Opt-in webRequest collector for media a page loads with scripts (HLS/DASH
// manifests, fetch/XHR media) that the DOM scan and Resource Timing miss —
// notably requests made in workers or cross-origin frames. It observes only the
// request types that can carry media (xmlhttprequest/media/object/other), so
// script/stylesheet/font/image/ping traffic — never saveable media, or already
// covered by the DOM scan — costs nothing. Everything here is gated: it does
// nothing unless the sourcePanelScriptMedia option is on AND the optional
// webRequest permission is held. A dormant listener is registered synchronously
// during startup so it can wake an MV3 background, but no event or stored replay
// passes the permission proof and an absent permission removes that listener.
//
// Measured on Chrome 150 (natural 40s idle, worker target gone): the request
// that wakes a terminated service worker starts it within ~20ms but is never
// delivered to this listener — only requests issued once the worker is already
// running arrive. A page's first media load after an idle period is therefore
// missed; reloading recovers it, since by then the wake has happened (measured:
// the reloaded page's stream is collected). Two consequences follow. The
// dropped request can be the main_frame reset itself, so the previous load's
// buffer survives that navigation and the panel shows both — unfixable here,
// because the reset we would act on is the event we never receive. And the
// rest of the page's burst arrives while init is still in flight, which is why
// the deferred init wait below matters.
//
// Firefox does not activate a listener that was registered before webRequest
// was granted, so the completed config-apply boundary also rebinds it from the
// authoritative permission state. The permission is bound to that child toggle,
// not the parent sourcePanelEnabled,
// so with the panel disabled but the toggle still on the listener stays
// attached and simply no-ops each request (isConfigured below) rather than
// re-prompting for the permission on every parent re-enable.
//
// Perf/memory: the per-event handler is O(1) (classify + Map insert). Only
// recognized media is buffered, capped per tab with stream manifests pinned so
// segment-request floods cannot evict them. Pushes to the panel are debounced,
// not per request. The buffer mirrors to storage.session on the same debounced
// tick (never per request) so an evicted MV3 worker can rehydrate what it saw.

const MEDIA_TYPES = ["xmlhttprequest", "media", "object", "other"];
// The filter must also deliver main_frame so a top-level navigation can reset
// the tab's buffer (record() drops it and returns — main_frame is never
// buffered as media). Without it that reset branch never fires and a tab's
// media would bleed across page navigations.
const OBSERVED_TYPES = [...MEDIA_TYPES, "main_frame"];
const FLUSH_DELAY_MS = 300;

// `auto` marks a whole file automatic saves may adopt (see
// isWholeFileScriptMediaRequest). `at` (latest observation time) and `doc` (the
// top-level document that made it, when the browser says) tie the entry to a
// page visit: the buffer is reset by a top-level navigation request, but the
// previous document keeps issuing requests until the new one commits, a
// back/forward-cache restore sends no navigation request, and Chrome can drop
// the navigation that should have reset it (see above). See
// isScriptMediaFromVisit. `opaque` marks a media-element load whose URL named
// no media type (see isStreamEvidence). `framed` marks media only an embedded
// frame requested, which Page Sources must not open in the page around it.
type BufferedMedia = {
  kind: PageSourceKind;
  auto: boolean;
  at: number;
  doc?: string;
  opaque?: true;
  framed?: true;
};
type ScriptMediaEntry = {
  url: string;
  kind: PageSourceKind;
  auto?: true;
  at?: number;
  framed?: true;
};
// The session mirror also keeps the document identity and the opaque marker,
// which pages never see.
type StoredScriptMediaEntry = ScriptMediaEntry & { doc?: string; opaque?: true };
type WebRequestDetails = {
  url: string;
  tabId: number;
  type: string;
  incognito?: boolean;
  timeStamp?: number;
  // Chrome, and Firefox releases that implement documentId (140 does not):
  frameId?: number;
  parentFrameId?: number;
  frameType?: string;
  documentId?: string;
  parentDocumentId?: string;
};
type PermissionChange = { permissions?: string[] };

// tabId → (url → media), insertion order = age for LRU eviction.
const buffers = new Map<number, Map<string, BufferedMedia>>();
// Privacy belongs to the buffer, not just the latest request. Rehydrated
// buffers are public; live buffers are classified before their first write.
const bufferPrivate = new Map<number, boolean>();
// Chrome webRequest details omit incognito, so resolve the owning tab once and
// share that promise across a burst. Firefox supplies details.incognito.
const tabPrivacyChecks = new Map<number, Promise<boolean>>();
// Preserve browser event order across the asynchronous init, permission,
// tab-private, and session-hydration checks. A panel replay joins the same
// queue in both directions: it must not overtake the main_frame reset that
// preceded it, nor send a pre-navigation buffer that a reset behind it in the
// queue is about to drop.
const tabOperations = new Map<number, Promise<void>>();
// tabId → the top-level documents that showed stream evidence (see
// isStreamEvidence), oldest first. Unlike the buffer, a main_frame request does
// not clear it: a back/forward-cache restore brings a document back without
// any request, so the restored page never re-records the manifest or opaque
// marker the reset dropped, and its native stream's segment loads would
// otherwise read as whole files. It holds only the browser's opaque document
// ids, bounded per tab, and lives until the tab closes. Privacy follows the
// buffer's rule: only a public tab's ids are mirrored to storage.session.
// `unattributed` notes stream evidence from a frame below the first level,
// whose top-level page the browser does not name; one flag covers every such
// frame, so they never compete with pages for the bounded list.
type StreamDocuments = { private: boolean; docs: string[]; unattributed?: true };
const streamDocuments = new Map<number, StreamDocuments>();
// A tab rarely keeps more than a few stream pages in its back/forward cache;
// forgetting the oldest only gives up the extra caution for that page.
export const SCRIPT_MEDIA_STREAM_DOCUMENT_LIMIT = 8;
// tabId → media urls observed since the last flush (for the live push).
const pending = new Map<number, Set<string>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let hydratePromise: Promise<void> | null = null;
// Bumped by stopListening so an in-flight rehydrate that read the session
// snapshot before the teardown does not repopulate the just-cleared buffers.
let generation = 0;
// `null` means the startup/retry permissions.contains check has not proved the
// state yet. Web requests and buffer replay wait for a positive result; a
// failed check never grants access merely because the stored option says on.
let webRequestPermissionHeld: boolean | null = null;
let permissionCheck: Promise<boolean | null> | null = null;
let permissionCheckGeneration = 0;

const permissionsApi = ():
  | {
      contains?: (p: { permissions: string[] }) => Promise<boolean>;
      remove?: (p: { permissions: string[] }) => Promise<boolean>;
      onAdded?: { addListener: (fn: (permissions?: PermissionChange) => void) => void };
      onRemoved?: { addListener: (fn: (permissions?: PermissionChange) => void) => void };
    }
  | undefined =>
  (
    webExtensionApi as {
      permissions?: { contains?: (p: { permissions: string[] }) => Promise<boolean> };
    }
  ).permissions;

const webRequestApi = ():
  | {
      onBeforeRequest?: {
        addListener: (
          listener: (details: WebRequestDetails) => void,
          filter: { urls: string[]; types?: string[] },
        ) => void;
        removeListener: (listener: (details: WebRequestDetails) => void) => void;
        hasListener?: (listener: (details: WebRequestDetails) => void) => boolean;
      };
    }
  | undefined => (webExtensionApi as { webRequest?: unknown }).webRequest as never;

const isConfigured = (): boolean =>
  options.sourcePanelEnabled === true && options.sourcePanelScriptMedia === true;

// Automatic saves read the collector only when its own opt-in is on as well.
const isAutomaticConfigured = (): boolean =>
  isConfigured() &&
  options.autoDownloadEnabled === true &&
  options.autoDownloadScriptMedia === true;

// MV3: a request or panel-open message routinely arrives while the worker is
// still starting — on Chrome the whole burst that follows a wake lands in that
// window (see the measured note above) — and until init resolves the options
// bag still holds the seeded defaults, where script media reads as off.
// Judging the toggle before then would discard those events, including the
// main_frame reset that keeps a rehydrated buffer from bleeding into the next
// page. A failed init leaves the seeded defaults, so this still fails closed.
const initialized = (): Promise<void> =>
  backgroundRuntime.ready?.then(
    () => {},
    () => {},
  ) ?? Promise.resolve();

const isHttp = (url: string): boolean => url.startsWith("http://") || url.startsWith("https://");

const sessionStorage = () => webExtensionApi.storage.session;

const queueTabOperation = (tabId: number, operation: () => Promise<void>): void => {
  const previous = tabOperations.get(tabId);
  const current = previous?.then(operation, operation) ?? operation();
  tabOperations.set(tabId, current);
  const cleanup = () => {
    if (tabOperations.get(tabId) === current) tabOperations.delete(tabId);
  };
  void current.then(cleanup, cleanup);
};

const resolvePrivateContext = (details: WebRequestDetails): Promise<boolean> => {
  if (typeof details.incognito === "boolean") return Promise.resolve(details.incognito);
  const existing = tabPrivacyChecks.get(details.tabId);
  if (existing) return existing;
  let check: Promise<boolean>;
  try {
    check = webExtensionApi.tabs.get(details.tabId).then(
      (tab) => tab.incognito === true,
      () => true,
    );
  } catch {
    check = Promise.resolve(true);
  }
  tabPrivacyChecks.set(details.tabId, check);
  return check;
};

const setWebRequestPermission = (held: boolean): void => {
  permissionCheckGeneration += 1;
  permissionCheck = null;
  webRequestPermissionHeld = held;
};

const checkWebRequestPermission = (refresh = false): Promise<boolean | null> => {
  if (refresh) {
    permissionCheckGeneration += 1;
    permissionCheck = null;
    webRequestPermissionHeld = null;
  }
  if (webRequestPermissionHeld !== null) return Promise.resolve(webRequestPermissionHeld);
  if (permissionCheck) return permissionCheck;
  const contains = permissionsApi()?.contains;
  if (!contains) {
    webRequestPermissionHeld = false;
    return Promise.resolve(false);
  }
  const checkGeneration = permissionCheckGeneration;
  permissionCheck = contains({ permissions: ["webRequest"] }).then(
    (held) => {
      // An explicit permission event supersedes this older snapshot. Returning
      // its stale value would let the startup caller tear down a listener that
      // onAdded just proved and retained.
      if (checkGeneration !== permissionCheckGeneration) return null;
      webRequestPermissionHeld = held;
      permissionCheck = null;
      return held;
    },
    () => {
      if (checkGeneration === permissionCheckGeneration) permissionCheck = null;
      return null;
    },
  );
  return permissionCheck;
};

// One-time rehydrate of the per-tab buffer after a worker restart. Every caller
// awaits the SAME promise, so a live request that wakes the worker cannot run
// record() (and claim a tabId) before the stored buffer is merged back in —
// otherwise the restored history for exactly the busy tab would be dropped.
// Malformed stored shapes are dropped rather than trusted.
const hydrate = (): Promise<void> => (hydratePromise ??= doHydrate());

const doHydrate = async (): Promise<void> => {
  const storage = sessionStorage();
  if (!storage) return;
  const readGeneration = generation;
  try {
    const snapshot = await storage.get([
      SCRIPT_MEDIA_BY_TAB_SESSION_KEY,
      SCRIPT_MEDIA_STREAM_DOCUMENTS_SESSION_KEY,
    ]);
    // A teardown (permission revoke) between the read and here cleared the
    // buffers on purpose; do not resurrect the stale snapshot we just read.
    if (readGeneration !== generation) return;
    hydrateStreamDocuments(snapshot[SCRIPT_MEDIA_STREAM_DOCUMENTS_SESSION_KEY]);
    const stored = snapshot[SCRIPT_MEDIA_BY_TAB_SESSION_KEY];
    if (!stored || typeof stored !== "object") return;
    for (const [tabKey, entries] of Object.entries(stored as Record<string, unknown>)) {
      const tabId = Number(tabKey);
      if (!Number.isInteger(tabId) || !Array.isArray(entries)) continue;
      const map = new Map<string, BufferedMedia>();
      for (const entry of entries as StoredScriptMediaEntry[]) {
        if (
          !entry ||
          typeof entry.url !== "string" ||
          !isHttp(entry.url) ||
          !isPageSourceKind(entry.kind) ||
          !isMediaSourceKind(entry.kind)
        )
          continue;
        if (map.has(entry.url)) map.delete(entry.url);
        // A missing or malformed marker is not whole-file evidence, and a
        // missing time can never be newer than the page asking for it.
        map.set(entry.url, {
          kind: entry.kind,
          auto: entry.auto === true,
          at: typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : 0,
          ...(typeof entry.doc === "string" ? { doc: entry.doc } : {}),
          ...(entry.opaque === true ? { opaque: true as const } : {}),
          ...(entry.framed === true ? { framed: true as const } : {}),
        });
        while (map.size > SCRIPT_MEDIA_SOURCE_LIMIT) evictOldest(map);
      }
      // Every caller awaits the shared hydrate promise before touching buffers,
      // so nothing has populated this tab yet — a plain set, no has() guard.
      if (map.size) {
        buffers.set(tabId, map);
        bufferPrivate.set(tabId, false);
      }
    }
  } catch {
    // No session storage (older hosts): the in-memory buffer alone still works.
  }
};

// Malformed shapes are dropped: a non-string id is no identity, and a list
// longer than the bound keeps its newest ids.
const hydrateStreamDocuments = (stored: unknown): void => {
  if (!stored || typeof stored !== "object") return;
  for (const [tabKey, docs] of Object.entries(stored as Record<string, unknown>)) {
    const tabId = Number(tabKey);
    if (!Number.isInteger(tabId)) continue;
    // A bare list, or { docs, unattributed: true } when a nested frame showed
    // a stream.
    const flagged =
      docs !== null &&
      typeof docs === "object" &&
      !Array.isArray(docs) &&
      Reflect.get(docs, "unattributed") === true;
    const list: unknown = flagged ? Reflect.get(docs as object, "docs") : docs;
    if (!Array.isArray(list)) continue;
    const valid = list
      .filter((doc): doc is string => typeof doc === "string")
      .slice(-SCRIPT_MEDIA_STREAM_DOCUMENT_LIMIT);
    if (valid.length || flagged) {
      streamDocuments.set(tabId, {
        private: false,
        docs: valid,
        ...(flagged ? { unattributed: true as const } : {}),
      });
    }
  }
};

const persist = async (): Promise<void> => {
  const storage = sessionStorage();
  if (!storage) return;
  const record: Record<string, StoredScriptMediaEntry[]> = {};
  for (const [tabId, map] of buffers) {
    // Script-media discovery is not one of the admitted private activity
    // stores. Keep private and unclassified URLs in memory only.
    if (bufferPrivate.get(tabId) !== false) continue;
    record[String(tabId)] = [...map].map(([url, media]) => ({
      ...wireEntry(url, media),
      ...(media.doc !== undefined ? { doc: media.doc } : {}),
      ...(media.opaque ? { opaque: true as const } : {}),
    }));
  }
  const documents: Record<string, string[] | { docs: string[]; unattributed: true }> = {};
  for (const [tabId, entry] of streamDocuments) {
    if (entry.private) continue;
    documents[String(tabId)] = entry.unattributed
      ? { docs: entry.docs, unattributed: true }
      : entry.docs;
  }
  try {
    await storage.set({
      [SCRIPT_MEDIA_BY_TAB_SESSION_KEY]: record,
      [SCRIPT_MEDIA_STREAM_DOCUMENTS_SESSION_KEY]: documents,
    });
  } catch {
    // Persist is best-effort; the in-memory mirror remains authoritative.
  }
};

const wireEntry = (url: string, media: BufferedMedia): ScriptMediaEntry => ({
  url,
  kind: media.kind,
  ...(media.auto ? { auto: true as const } : {}),
  at: media.at,
  ...(media.framed ? { framed: true as const } : {}),
});

const send = (tabId: number, sources: ScriptMediaEntry[]): void => {
  try {
    void webExtensionApi.tabs
      .sendMessage(tabId, { type: MESSAGE_TYPES.SCRIPT_MEDIA_DETECTED, body: { sources } })
      .catch(() => {});
  } catch {
    // Tabs without the content script (restricted pages) cannot receive it.
  }
};

const flush = (): void => {
  flushTimer = null;
  // Iterate buffers (each map is definitely present) and cross-reference the
  // per-tab pending set — a tab may hold media yet have no new urls this tick.
  for (const [tabId, map] of buffers) {
    const urls = pending.get(tabId);
    if (!urls) continue;
    const sources: ScriptMediaEntry[] = [];
    for (const url of urls) {
      const media = map.get(url);
      if (media) sources.push(wireEntry(url, media));
    }
    send(tabId, sources);
  }
  pending.clear();
  void persist();
};

const scheduleFlush = (): void => {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
};

// Whether an entry shows the tab playing a stream, after which its video and
// audio media-element loads are presumed to be that stream's segments: a
// recognized manifest, or a media element loading a URL that names no media
// type. A natively played HLS/DASH stream whose playlist has no extension
// (`<video src="/api/stream/123/master">`) leaves only the latter, and its
// segments (`seg_00001.mp4`) are media-element loads with ordinary extensions.
// The collector cannot tell such a playlist from an extensionless progressive
// file, so it assumes the stream and stops adopting the tab's video and audio.
const isStreamEvidence = (media: BufferedMedia): boolean =>
  media.kind === "stream" || media.opaque === true;

// Evict the oldest entry, preferring entries that are not stream evidence so a
// manifest survives a flood of ordinary media requests, and with it the
// judgment that the tab's media loads are segments. Stream evidence goes only
// when nothing else remains. Eviction runs only on overflow, so the loop always
// executes and assigns a victim; a URL is never "", so that sentinel just means
// "not yet chosen".
const evictOldest = (map: Map<string, BufferedMedia>): void => {
  let victim = "";
  for (const [url, media] of map) {
    if (victim === "") victim = url; // oldest entry (first iteration)
    if (!isStreamEvidence(media)) {
      victim = url; // the oldest non-stream is the better victim
      break;
    }
  }
  map.delete(victim);
};

// A page id joins the bounded list; evidence the browser attributes to no page
// (a frame below the first level) only sets the tab's flag.
const rememberStreamDocument = (
  tabId: number,
  doc: string | undefined,
  privateContext: boolean,
): void => {
  const known = streamDocuments.get(tabId);
  const docs = known?.docs.filter((id) => id !== doc) ?? [];
  if (doc !== undefined) docs.push(doc);
  const unattributed = doc === undefined || known?.unattributed === true;
  streamDocuments.set(tabId, {
    private: privateContext,
    docs: docs.slice(-SCRIPT_MEDIA_STREAM_DOCUMENT_LIMIT),
    ...(unattributed ? { unattributed: true as const } : {}),
  });
};

// Whether a video/audio load belongs to a page that showed a stream: evidence
// still in the tab's buffer (from any document, as before), or its own
// document remembered as a stream page. A load the browser attributes to no
// document (Firefox 140, a Firefox worker, a frame below the first level)
// cannot be matched to one, so once any page in the tab showed a stream it is
// presumed to be that stream's segment. Firefox plays no HLS or DASH natively,
// so there the presumption costs at most an extensionless progressive file.
const tabHasStream = (
  tabId: number,
  map: Map<string, BufferedMedia>,
  doc: string | undefined,
): boolean => {
  if ([...map.values()].some(isStreamEvidence)) return true;
  const remembered = streamDocuments.get(tabId);
  if (!remembered) return false;
  if (doc !== undefined) return remembered.docs.includes(doc);
  return remembered.docs.length > 0 || remembered.unattributed === true;
};

const record = (
  tabId: number,
  url: string,
  requestType: string,
  privateContext: boolean,
  at: number,
  doc: string | undefined,
  frameDoc: string | undefined,
  framed: boolean,
): void => {
  let kind = classifyUrlKind(url);
  // A `media`-typed request with no telltale extension is still a media element
  // load; treat it as video rather than dropping it, and as stream evidence.
  const opaque = !isMediaSourceKind(kind) && requestType === "media";
  if (opaque) kind = "video";
  if (!isMediaSourceKind(kind)) return; // not saveable media: never buffered

  let map = buffers.get(tabId);
  const previousPrivacy = bufferPrivate.get(tabId);
  if (map && previousPrivacy !== undefined && previousPrivacy !== privateContext) {
    map = undefined;
    buffers.delete(tabId);
    pending.delete(tabId);
  }
  const remembered = streamDocuments.get(tabId);
  if (remembered && remembered.private !== privateContext) streamDocuments.delete(tabId);
  if (!map) {
    map = new Map();
    buffers.set(tabId, map);
  }
  bufferPrivate.set(tabId, privateContext);
  const previous = map.get(url);
  // Refresh recency without changing the kind; whole-file evidence from any
  // observation of the URL is kept.
  if (previous) map.delete(url);
  const auto =
    previous?.auto === true ||
    isWholeFileScriptMediaRequest({
      url,
      kind: previous?.kind ?? kind,
      requestType,
      // Only video/audio consult it, so other kinds skip the buffer walk.
      tabHasStream: (kind === "video" || kind === "audio") && tabHasStream(tabId, map, doc),
    });
  // The latest observation also names the document that made it: a URL the
  // next page requests again belongs to that page from then on.
  const media: BufferedMedia = {
    kind: previous?.kind ?? kind,
    auto,
    at,
    ...(doc !== undefined ? { doc } : {}),
    ...(opaque ? { opaque: true as const } : {}),
    // Media this page already requested itself is no secret from it.
    ...(framed && !(previous && !previous.framed && previous.doc === doc)
      ? { framed: true as const }
      : {}),
  };
  map.set(url, media);
  // A stream in a frame below the first level has no top-level document, and
  // neither will its segments after a back/forward restore. A frame the
  // browser does name still marks the tab, so those unattributed loads are
  // presumed segments (tabHasStream).
  if (isStreamEvidence(media) && (doc !== undefined || frameDoc !== undefined)) {
    rememberStreamDocument(tabId, doc, privateContext);
  }
  while (map.size > SCRIPT_MEDIA_SOURCE_LIMIT) evictOldest(map);

  let queued = pending.get(tabId);
  if (!queued) {
    queued = new Set();
    pending.set(tabId, queued);
  }
  queued.add(url);
  scheduleFlush();
};

// The top-level document a request belongs to. A top-level request names it
// directly and a first-level frame's request names it as its parent. A deeper
// frame's parent is another frame, and Firefox reports no document for a
// worker's requests, so those stay unattributed and only the visit's time
// bound applies to them (isScriptMediaFromVisit).
const isTopLevelRequest = (details: WebRequestDetails): boolean =>
  details.frameId === 0 || details.frameType === "outermost_frame";

const requestDocument = (details: WebRequestDetails): string | undefined => {
  if (isTopLevelRequest(details)) {
    return typeof details.documentId === "string" ? details.documentId : undefined;
  }
  return details.parentFrameId === 0 && typeof details.parentDocumentId === "string"
    ? details.parentDocumentId
    : undefined;
};

const dropTab = (tabId: number): void => {
  tabPrivacyChecks.delete(tabId);
  bufferPrivate.delete(tabId);
  if (!buffers.delete(tabId)) return;
  pending.delete(tabId);
  void persist();
};

// A closed tab's id can be reused, so its remembered stream pages go with it.
// dropTab persists only when a buffer existed, so cover the case where a
// navigation already emptied it.
const forgetTab = (tabId: number): void => {
  if (streamDocuments.delete(tabId) && !buffers.has(tabId)) void persist();
  dropTab(tabId);
};

const onBeforeRequest = (details: WebRequestDetails): void => {
  if (typeof details.tabId !== "number" || details.tabId < 0) return;
  if (!isHttp(details.url)) return;
  // Capture the generation now: a teardown (permission revoke) can land while
  // hydrate awaits storage, and the deferred callback below survives it. Drop
  // the callback if that happened so a torn-down collector never repopulates
  // the cleared buffers or re-persists the removed session key.
  const eventGeneration = generation;
  queueTabOperation(details.tabId, async () => {
    await initialized();
    const held = await checkWebRequestPermission();
    if (held !== true || eventGeneration !== generation || !isConfigured()) return;
    const privateContext = await resolvePrivateContext(details);
    if (eventGeneration !== generation) return;
    // A top-level navigation starts a fresh page; forget the old tab's media.
    // Hydrate first so a cold-woken worker cannot leave the persisted buffer to
    // be resurrected by the next request. queueTabOperation preserves the
    // browser's main_frame-before-subresource order through every await.
    await hydrate();
    if (eventGeneration !== generation) return;
    if (details.type === "main_frame") {
      dropTab(details.tabId);
      return;
    }
    const at =
      typeof details.timeStamp === "number" && Number.isFinite(details.timeStamp)
        ? details.timeStamp
        : Date.now();
    record(
      details.tabId,
      details.url,
      details.type,
      privateContext,
      at,
      requestDocument(details),
      typeof details.documentId === "string" ? details.documentId : undefined,
      details.frameId !== undefined && !isTopLevelRequest(details),
    );
  });
};

let listening = false;

const startListening = (): void => {
  const api = webRequestApi()?.onBeforeRequest;
  if (!api || listening) return;
  api.addListener(onBeforeRequest, { urls: ["<all_urls>"], types: OBSERVED_TYPES });
  listening = true;
};

const stopListening = (): void => {
  const api = webRequestApi()?.onBeforeRequest;
  if (api && listening) api.removeListener(onBeforeRequest);
  listening = false;
  setWebRequestPermission(false);
  generation += 1;
  hydratePromise = null;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  buffers.clear();
  bufferPrivate.clear();
  streamDocuments.clear();
  tabPrivacyChecks.clear();
  tabOperations.clear();
  pending.clear();
  void sessionStorage()?.remove?.([
    SCRIPT_MEDIA_BY_TAB_SESSION_KEY,
    SCRIPT_MEDIA_STREAM_DOCUMENTS_SESSION_KEY,
  ]);
};

// Push a tab's whole buffered media set — used when its Page Sources panel
// opens, so media observed before the panel existed still appears. Media the
// browser attributed to another document of the tab (the page before a
// navigation committed, or the one left by a back/forward restore) is not this
// page's and is left out when the opening document is known.
export const pushBufferedScriptMedia = (tabId: number, documentId?: string): void => {
  const pushGeneration = generation;
  queueTabOperation(tabId, async () => {
    await initialized();
    const held = await checkWebRequestPermission();
    if (held !== true || pushGeneration !== generation || !isConfigured()) return;
    await hydrate();
    if (pushGeneration !== generation) return;
    const map = buffers.get(tabId);
    if (!map || map.size === 0) return;
    const sources = [...map].flatMap(([url, media]) =>
      documentId !== undefined && media.doc !== undefined && media.doc !== documentId
        ? []
        : [wireEntry(url, media)],
    );
    if (sources.length > 0) send(tabId, sources);
  });
};

// Runs a read of one tab's buffer behind that tab's queued events, so it can
// neither overtake the main_frame reset before it nor read a buffer a queued
// reset is about to drop. Resolves `fallback` whenever the collector or its
// automatic opt-in is off.
const readAutomaticBuffer = <T>(
  tabId: number,
  fallback: T,
  read: (map: Map<string, BufferedMedia>) => T,
): Promise<T> =>
  new Promise((resolve) => {
    const readGeneration = generation;
    queueTabOperation(tabId, async () => {
      await initialized();
      const held = await checkWebRequestPermission();
      if (held !== true || readGeneration !== generation || !isAutomaticConfigured()) {
        resolve(fallback);
        return;
      }
      await hydrate();
      const map = buffers.get(tabId);
      resolve(readGeneration === generation && map ? read(map) : fallback);
    });
  });

// The whole-file media this tab's collector buffer holds for one page visit,
// for an automatic discovery that mounted after the requests were already
// pushed (or lost).
export const automaticScriptMediaForTab = (
  tabId: number,
  visit: ScriptMediaVisit,
): Promise<ScriptMediaReplayEntry[]> =>
  readAutomaticBuffer(tabId, [], (map) =>
    [...map].flatMap(([url, media]) =>
      media.auto && isScriptMediaFromVisit(media, visit)
        ? [{ url, kind: media.kind, at: media.at }]
        : [],
    ),
  );

// Background backstop for a content-claimed script-media candidate: the URL
// must still be in this tab's buffer, judged a whole file, of the claimed kind,
// and observed during the claiming page's visit. The content scan strips a
// fragment the webRequest URL never carries, so the buffer is compared on the
// same fragment-free form.
export const isAutomaticScriptMediaCollected = (
  tabId: number,
  sourceUrl: string,
  kind: PageSourceKind,
  visit: ScriptMediaVisit,
): Promise<boolean> =>
  readAutomaticBuffer(tabId, false, (map) => {
    const media = map.get(sourceUrl);
    return media?.auto === true && media.kind === kind && isScriptMediaFromVisit(media, visit);
  });

// Firefox event pages do not reliably wake the background permissions.onAdded
// listener for a silently granted optional webRequest permission. The config
// apply boundary calls this before acknowledging the toggle, so the listener
// state is also rebound from the permission's authoritative current value.
export const refreshScriptMediaCollectorPermission = async (): Promise<void> => {
  const held = await checkWebRequestPermission(true);
  if (held === true) {
    // Firefox does not activate a listener registered before the optional
    // permission existed. Rebind even when our bookkeeping says it is present.
    const api = webRequestApi()?.onBeforeRequest;
    if (api && listening) api.removeListener(onBeforeRequest);
    listening = false;
    startListening();
  } else if (held === false) {
    stopListening();
  }
};

// The permission is held only while the toggle is on. The options checkbox's
// change handler is the usual remover, but Restore defaults rewrites the toggle
// without a change event, so the reset boundary hands the permission back here.
// Callers follow with refreshScriptMediaCollectorPermission, which detaches the
// listener from the authoritative result; a failed removal keeps the permission
// and the listener, whose events already no-op while the toggle is off.
export const releaseScriptMediaPermissionWhenOff = async (): Promise<void> => {
  if (isConfigured()) return;
  const permissions = permissionsApi();
  if (typeof permissions?.remove !== "function") return;
  try {
    await permissions.remove({ permissions: ["webRequest"] });
  } catch {
    // The reset must still be acknowledged.
  }
};

// Registered synchronously at startup (MV3 rule). A dormant webRequest listener
// is removed once startup proves the permission absent, (re)attached when the
// user grants it mid-session, and detached immediately on explicit revocation.
export const registerScriptMediaCollector = (): void => {
  // Register synchronously so a granted permission can wake an MV3 background,
  // then prove the optional permission before processing any event or replay.
  // A startup check that proves it absent removes the dormant listener.
  startListening();
  void checkWebRequestPermission().then((held) => {
    if (held === false) stopListening();
  });

  const permissions = permissionsApi();
  permissions?.onAdded?.addListener((added) => {
    if (added?.permissions && !added.permissions.includes("webRequest")) return;
    if (added?.permissions?.includes("webRequest")) {
      setWebRequestPermission(true);
      startListening();
      return;
    }
    void checkWebRequestPermission(true).then((held) => {
      if (held === true) startListening();
    });
  });
  permissions?.onRemoved?.addListener((removed) => {
    if (removed?.permissions && !removed.permissions.includes("webRequest")) return;
    if (removed?.permissions?.includes("webRequest")) {
      stopListening();
      return;
    }
    if (!permissionsApi()?.contains) {
      stopListening();
      return;
    }
    void checkWebRequestPermission(true).then((held) => {
      if (!held) stopListening();
    });
  });

  // Route through hydrate for the same reason main_frame does: a tab close can
  // wake a cold worker whose in-memory buffer is empty, so a bare forgetTab would
  // early-return and leave the closed tab's persisted media to be resurrected
  // (and surfaced) under a reused tabId. Restore the buffer first, then drop.
  webExtensionApi.tabs?.onRemoved?.addListener((tabId: number) => {
    const eventGeneration = generation;
    queueTabOperation(tabId, async () => {
      await hydrate();
      if (eventGeneration === generation) forgetTab(tabId);
    });
  });
};
