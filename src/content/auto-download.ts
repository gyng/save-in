import {
  cssSelectorsForRules,
  matchedCssSelectorsByOrigin,
  sourceOriginElements,
} from "./css-routing.ts";
import {
  isAdmittedAutomaticSource,
  normalizeAutomaticSourceUrl,
  type AutomaticRoutingCandidate,
} from "../automation/automatic-routing.ts";
import {
  collectBackgroundSourceCandidates,
  collectPageSourceCandidates,
  collectResourceHintSources,
  createPageSourcePayloadBudget,
  iterateBackgroundElements,
  resourceTimingByUrl,
  type PageSourceCandidate,
  type PageSourceKind,
  type ResourceTimingByUrl,
} from "./source-panel-model.ts";
import { startChunkedElementScan, type ChunkedElementScan } from "./chunked-element-scan.ts";
import { pageRouting } from "./page-routing.ts";
import { pageTextSelectorsForPage } from "../routing/page-text.ts";
import { capturePageText } from "./page-text.ts";
import type { PageTextCapture } from "../shared/page-text-capture.ts";
import { composedContains, openShadowRoots, shadowHostOf } from "./open-shadow-roots.ts";
import { normalizeAutoDownloadLimit } from "../config/content-options.ts";
import { isPageSourceKind, SCRIPT_MEDIA_SOURCE_LIMIT } from "../shared/page-source.ts";
import {
  automaticSeenKey,
  DATA_URL_COLLECTION_CHARACTER_BUDGET,
  DATA_URL_DEDUP_THRESHOLD,
  isDataUrl,
} from "../shared/data-url.ts";

// "interrupted" is local to the content script: teardown settled a send whose
// delivery outcome is unknown, so its once-per-visit slot stays held.
export type AutoDownloadSendResult = "started" | "skipped" | "failed" | "interrupted" | "declined";

// The once-per-visit dedup set and its consumed budget (seen.size) outlive a
// discovery instance: a disable-list edit remounts discovery, and a fresh set
// there would re-download everything already saved on every open matching
// tab. Rule, limit, and toggle edits reset it (the 4.0 contract: edited rules
// apply to media already on the page).
export type AutoDownloadDedup = {
  seen: Set<string>;
  limitNotified: boolean;
  excluded?: Set<string> | undefined;
  excludedPageUrl?: string | undefined;
  failedAttempts?: Map<string, number> | undefined;
};
export const createAutoDownloadDedup = (): AutoDownloadDedup => ({
  seen: new Set<string>(),
  limitNotified: false,
  excluded: new Set<string>(),
  failedAttempts: new Map<string, number>(),
});

export type AutoDownloadDiscoveryOptions = {
  rules: string;
  live: boolean;
  maxPerPage: number;
  // Adopting anchors that point at previewable media is opt-in: pre-4.1 rules
  // matched only media embedded on the page, so link adoption stays off unless
  // the user enabled the autoDownloadLinks content option.
  includeLinks: boolean;
  // Phase B channels (4.2), each its own default-off content option, gated
  // per candidate by isAdmittedAutomaticSource so enabling one channel never
  // silently adopts a kind that only belongs to another. includeDocuments
  // turns on anchor collection on its own (like includeLinks), so linked
  // documents/streams are adopted whether or not includeLinks is also on.
  includeDocuments: boolean;
  includeBackgrounds: boolean;
  resourceHints: boolean;
  // Phase C (4.2): a protocol gate, not a fifth channel. When on, self-contained
  // data: URLs are admitted through whatever channel discovered them (an inline
  // <img src="data:…"> stays channel-absent embedded media; a data: anchor still
  // needs its channel gate). blob: is never admitted. Off by default.
  includeDataUrls: boolean;
  // Adopts whole media files the opt-in webRequest collector observed
  // (autoDownloadScriptMedia). They arrive through addScriptMedia, never from
  // the DOM scan; the background re-checks each one against its own buffer.
  includeScriptMedia: boolean;
  // When the current page visit began (wall-clock epoch ms; see page-visit.ts).
  // Collector media observed earlier belongs to another page of the tab.
  scriptMediaVisitStart: () => number;
  // Enforced at dispatch time against the live URL so a single-page-app
  // navigation onto the disable list stops queued saves without an options
  // change, and one off it resumes them.
  isPageDisabled: () => boolean;
  send: (candidate: AutomaticRoutingCandidate) => Promise<AutoDownloadSendResult>;
  onLimitReached?: (() => void) | undefined;
  dedup?: AutoDownloadDedup | undefined;
};
export type ScriptMediaCandidate = { url: string; kind: PageSourceKind; at: number };

// Narrows a background message's script-media list to automatic candidates.
// A live push carries every buffered kind for the panel, so only entries the
// collector marked as whole files are kept; a replay already holds only those.
export const scriptMediaCandidates = (
  raw: unknown,
  requireAutoMarker: boolean,
): ScriptMediaCandidate[] => {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown): ScriptMediaCandidate[] => {
    if (!entry || typeof entry !== "object") return [];
    const { url, kind, at, auto } = entry as Record<string, unknown>;
    if (typeof url !== "string" || !isPageSourceKind(kind)) return [];
    if (typeof at !== "number" || !Number.isFinite(at)) return [];
    if (requireAutoMarker && auto !== true) return [];
    return [{ url, kind, at }];
  });
};
export type AutoDownloadDiscovery = {
  scan(root?: Document | Element): void;
  addScriptMedia(sources: readonly ScriptMediaCandidate[]): void;
  idle(): Promise<void>;
  stop(): void;
};

const LIVE_SCAN_DEBOUNCE_MS = 200;
const LIVE_SCAN_MAX_WAIT_MS = 1000;
const LIVE_SCAN_ROOT_LIMIT = 64;
const AUTO_EXCLUSION_CACHE_LIMIT = 1024;
// A "failed" launch may be transient, so it earns one re-offer. A source that
// keeps failing must then hold its slot: releasing it every time re-sent it on
// each live rescan, outside the per-page budget, with a failure notice each time.
const AUTO_FAILED_RETRY_LIMIT = 1;
const AUTO_FAILED_ATTEMPT_LIMIT = 1024;
const MUTABLE_AUTOMATIC_MATCHERS = new Set([
  "css",
  "pagetext",
  "mediatype",
  "pagetitle",
  "sourcekind",
]);

const hasMutableAutomaticEvidence = (rule: readonly { name: string }[]): boolean =>
  rule.some((clause) => MUTABLE_AUTOMATIC_MATCHERS.has(clause.name));

export const setupAutoDownloadDiscovery = (
  options: AutoDownloadDiscoveryOptions,
): AutoDownloadDiscovery => {
  const { automaticRules, select } = pageRouting(options.rules);
  const cacheableExclusionRules = new Set<(typeof automaticRules)[number]>();
  let stableRulePrefix = true;
  for (const rule of automaticRules) {
    // DOM/title/kind evidence can change without the URL changing. A stable
    // exclusion is cacheable only when every higher-priority rule is stable
    // too; otherwise the cache could hide a newly matching earlier route.
    if (hasMutableAutomaticEvidence(rule)) stableRulePrefix = false;
    if (stableRulePrefix) cacheableExclusionRules.add(rule);
  }
  const cssSelectors = cssSelectorsForRules(automaticRules);
  const dedup = options.dedup ?? createAutoDownloadDedup();
  const seen = dedup.seen;
  const excluded = dedup.excluded ?? new Set<string>();
  dedup.excluded = excluded;
  const failedAttempts = dedup.failedAttempts ?? new Map<string, number>();
  dedup.failedAttempts = failedAttempts;
  const queue: AutomaticRoutingCandidate[] = [];
  const noResourceTimings: ResourceTimingByUrl = new Map();

  // The pure-JS SHA-256 over a ≤2 MB data: URL is the one expensive step of a
  // scan, and a live page rescans on every DOM mutation. Memoize the hashed
  // keys so an already-seen data: URL is hashed once — not on every rescan, and
  // not again when its slot is later released in drain()/stop(). The cache is
  // bounded (a data: string can be ~2 MB) and only the hashed case is stored;
  // http(s) and short data: URLs key on themselves and cost nothing to derive.
  const seenKeyCache = new Map<string, string>();
  // Bound both the memoized raw strings and queued/in-flight candidates by
  // characters, not entry count: a hostile page controls both size and count.
  const AUTO_DATA_CHARACTER_BUDGET = DATA_URL_COLLECTION_CHARACTER_BUDGET;
  let seenKeyCacheCharacters = 0;
  const seenKeyFor = (url: string): string => {
    if (!(isDataUrl(url) && url.length > DATA_URL_DEDUP_THRESHOLD)) return automaticSeenKey(url);
    const cached = seenKeyCache.get(url);
    if (cached !== undefined) return cached;
    const key = automaticSeenKey(url);
    while (
      seenKeyCache.size > 0 &&
      seenKeyCacheCharacters + url.length > AUTO_DATA_CHARACTER_BUDGET
    ) {
      for (const oldest of seenKeyCache.keys()) {
        seenKeyCache.delete(oldest);
        seenKeyCacheCharacters -= oldest.length;
        break;
      }
    }
    seenKeyCache.set(url, key);
    seenKeyCacheCharacters += url.length;
    return key;
  };

  // A candidate that never reached a download frees its once-per-visit slot and
  // budget so a later rescan can re-offer it; the limit notice may then fire
  // again for the refilled budget.
  const releaseSlot = (seenKey: string) => {
    seen.delete(seenKey);
    dedup.limitNotified = false;
  };
  // The background declined a source it could have saved (History already
  // holds it). It stays de-duplicated for the visit like a rule exclusion, but
  // gives its place in the per-visit limit back: a revisit would otherwise
  // spend the whole limit on sources saved last time. A full exclusion set
  // drops the key instead, which only costs a repeat of the cheap check.
  const declineSlot = (seenKey: string) => {
    releaseSlot(seenKey);
    if (excluded.size >= AUTO_EXCLUSION_CACHE_LIMIT) return;
    excluded.add(seenKey);
    // Only a decline that is now remembered may ask for another scan: one that
    // could not be remembered would be offered and declined again without end.
    declinedSinceScan = true;
  };
  // A scan that stops at the per-visit limit drops the sources beyond it. If
  // the sources it did queue are then declined, their places come back and
  // nothing would ever offer the dropped ones on a page that does not change:
  // the drain rescans once instead. Whether the limit was really reached is
  // only known after the drain, so that is when it is reported.
  // A document rescan cannot rediscover network-only sources. Hold the
  // overflow until this drain decides whether any slots came back.
  const deferredMedia = new Map<string, ScriptMediaCandidate>();
  let limitPending = false;
  let declinedSinceScan = false;
  const recordFailure = (seenKey: string) => {
    const previous = failedAttempts.get(seenKey);
    // Once the attempt map is full, an unknown source gets no retry rather
    // than evicting another source's count and restarting its budget.
    if (previous === undefined && failedAttempts.size >= AUTO_FAILED_ATTEMPT_LIMIT) return;
    const attempts = (previous ?? 0) + 1;
    failedAttempts.set(seenKey, attempts);
    if (attempts <= AUTO_FAILED_RETRY_LIMIT) releaseSlot(seenKey);
  };
  const idleWaiters = new Set<() => void>();
  const maxPerPage = normalizeAutoDownloadLimit(options.maxPerPage);
  let stopped = false;
  let draining = false;
  let refreshTimer = 0;
  let refreshMaxWaitTimer = 0;
  let lastScannedPageUrl: string | undefined;
  let outstandingDataCharacters = 0;

  const settleIdle = () => {
    if (draining || queue.length > 0 || backgroundScans.size > 0) return;
    idleWaiters.forEach((resolve) => resolve());
    idleWaiters.clear();
  };

  const drain = async () => {
    if (draining || stopped) return;
    draining = true;
    while (true) {
      const candidate = queue.shift();
      if (!candidate) {
        if (!limitPending || !declinedSinceScan || stopped) break;
        limitPending = false;
        declinedSinceScan = false;
        const retryMedia =
          dedup.excludedPageUrl === String(window.location) ? [...deferredMedia.values()] : [];
        deferredMedia.clear();
        // Keep the drain active until both scans have queued their work.
        scan();
        if (retryMedia.length) addScriptMedia(retryMedia);
        continue;
      }
      const seenKey = seenKeyFor(candidate.sourceUrl);
      try {
        // Re-check between queueing and dispatch: the page may have navigated
        // onto the disable list while earlier candidates were being sent.
        if (options.isPageDisabled()) {
          releaseSlot(seenKey);
          continue;
        }
        try {
          const result = await options.send(candidate);
          // A started or interrupted save holds its once-per-visit slot, and
          // so does a source that exhausted its failure retries. A skip never
          // consumed the candidate and can be offered again.
          if (result === "failed") recordFailure(seenKey);
          else if (result === "skipped") releaseSlot(seenKey);
          else if (result === "declined") declineSlot(seenKey);
        } catch {
          // Keep observing across a reloaded extension context or one rejected
          // automatic download; neither consumed the candidate.
          releaseSlot(seenKey);
        }
      } finally {
        if (isDataUrl(candidate.sourceUrl)) {
          outstandingDataCharacters -= candidate.sourceUrl.length;
        }
      }
    }
    draining = false;
    declinedSinceScan = false;
    deferredMedia.clear();
    if (limitPending && !stopped) {
      limitPending = false;
      if (!dedup.limitNotified) {
        options.onLimitReached?.();
        // A slot this drain gave back (a skip, a failure, a dispatch-time
        // drop) leaves the notice armed for the budget a later scan refills.
        dedup.limitNotified = seen.size >= maxPerPage;
      }
    }
    settleIdle();
  };

  // Background discovery calls getComputedStyle per candidate element, so a
  // page-wide scan (the initial one, a stylesheet change, an html/body class
  // flip) runs in idle-callback slices instead of one synchronous pass. Routing
  // waits for the whole scan so rule order sees the same candidate set as
  // before. A new scan supersedes pending ones inside its root; past the root
  // limit, one document scan replaces them all. A root removed from the page
  // is contained by nothing, so its scan is always superseded: otherwise it
  // would survive the document fallback and stop() and hold a limit slot.
  const backgroundScans = new Map<Document | Element, ChunkedElementScan>();
  const cancelBackgroundScans = (within: Document | Element) => {
    for (const [root, pending] of backgroundScans) {
      const superseded =
        within === document ||
        !root.isConnected ||
        (within instanceof Element && root instanceof Element && composedContains(within, root));
      if (!superseded) continue;
      pending.cancel();
      backgroundScans.delete(root);
    }
  };

  const observedShadowRoots = (root: Document | Element): ShadowRoot[] => {
    const shadowRoots = openShadowRoots(root);
    if (options.live) shadowRoots.forEach(observeRoot);
    return shadowRoots;
  };

  const scan = (
    requestedRoot: Document | Element = document,
    includeResourceHints = options.resourceHints,
    suppliedTimingByUrl?: ResourceTimingByUrl,
  ) => {
    let root = requestedRoot;
    if (stopped || automaticRules.length === 0) return;
    // A disabled page must consume nothing: recording sources or per-page
    // budget here would block their adoption after the page leaves the list.
    // Live mutations scan their changed subtrees, while a changed page URL
    // promotes the next mutation to a document scan. This makes discovery
    // resume after a pushState navigation off the list; a perfectly static
    // page stays idle until an option change remounts discovery (content
    // scripts get no navigation event for pushState).
    if (options.isPageDisabled()) return;
    lastScannedPageUrl = `${window.location}`;
    const timingByUrl =
      suppliedTimingByUrl || (includeResourceHints ? resourceTimingByUrl() : noResourceTimings);
    const payloadBudget = createPageSourcePayloadBudget(
      [],
      AUTO_DATA_CHARACTER_BUDGET,
      (url) => isDataUrl(url) && seen.has(seenKeyFor(url)),
    );
    // Only CSS routing consumes per-origin DOM evidence. Other automatic
    // rules can keep one representative instead of every duplicate node.
    const preserveDuplicateOrigins = cssSelectors.length > 0;
    const collectorOptions = {
      includeBackgrounds: false,
      includeDeclared: false,
      resourceHints: false,
      // Documents/streams are anchor-classified, so their option turns on
      // anchor collection by itself — it does not require includeLinks.
      includeLinks: options.includeLinks || options.includeDocuments,
    };
    if (!options.includeBackgrounds) {
      const shadowRoots = observedShadowRoots(root);
      route(
        collectPageSourceCandidates(
          root,
          { ...collectorOptions, resourceHints: includeResourceHints },
          timingByUrl,
          payloadBudget,
          preserveDuplicateOrigins,
          shadowRoots,
        ),
      );
      return;
    }
    cancelBackgroundScans(root);
    if (backgroundScans.size >= LIVE_SCAN_ROOT_LIMIT) {
      root = document;
      cancelBackgroundScans(document);
    }
    const shadowRoots = observedShadowRoots(root);
    const elementCandidates = collectPageSourceCandidates(
      root,
      collectorOptions,
      timingByUrl,
      payloadBudget,
      preserveDuplicateOrigins,
      shadowRoots,
    );
    const backgroundCandidates: PageSourceCandidate[] = [];
    let finished = false;
    const pending = startChunkedElementScan(
      iterateBackgroundElements(root),
      (element) => {
        backgroundCandidates.push(
          ...collectBackgroundSourceCandidates(
            [element],
            timingByUrl,
            payloadBudget,
            preserveDuplicateOrigins,
          ),
        );
      },
      () => {
        finished = true;
        backgroundScans.delete(root);
        // Keep the single-pass collector's order: elements, backgrounds,
        // then resource hints.
        route([
          ...elementCandidates,
          ...backgroundCandidates,
          ...(includeResourceHints ? collectResourceHintSources(timingByUrl) : []),
        ]);
        settleIdle();
      },
      { firstChunkNow: true },
    );
    if (!finished) backgroundScans.set(root, pending);
  };

  const route = (candidates: readonly PageSourceCandidate[]) => {
    // A scan settling after stop() must not claim slots in the dedup a
    // remounted discovery inherits, for a queue nothing will drain.
    if (stopped) return;
    const pageUrl = `${window.location}`;
    if (dedup.excludedPageUrl !== pageUrl) {
      excluded.clear();
      deferredMedia.clear();
      dedup.excludedPageUrl = pageUrl;
    }
    const admittedSources = [];
    for (const source of candidates) {
      if (source.previewable === false) continue;
      const gates = {
        includeLinks: options.includeLinks,
        includeDocuments: options.includeDocuments,
        includeBackgrounds: options.includeBackgrounds,
        resourceHints: options.resourceHints,
        includeDataUrls: options.includeDataUrls,
        includeScriptMedia: options.includeScriptMedia,
      };
      if (!isAdmittedAutomaticSource(source.kind, source.channel, gates)) continue;
      const sourceUrl = normalizeAutomaticSourceUrl(source.url, gates);
      if (!sourceUrl) continue;
      admittedSources.push({ ...source, url: sourceUrl });
    }
    // A URL can be declared by several elements. Route it with the complete
    // origin set so configured rule order—not collector traversal order—picks
    // the destination. Keep each admitted kind/channel variant for the normal
    // non-CSS matchers; only the DOM-origin evidence is shared by URL.
    const sourcesByUrl = new Map<string, typeof admittedSources>();
    for (const source of admittedSources) {
      const variants = sourcesByUrl.get(source.url);
      if (variants) variants.push(source);
      else sourcesByUrl.set(source.url, [source]);
    }
    // Page text is read at most once per scan, and only once a source that has
    // not been decided yet needs routing: a rescan of an unchanged page, or a
    // page no pagetext: rule applies to, reads nothing.
    let scanPageText: PageTextCapture | undefined;
    const pageTextForScan = (): PageTextCapture => {
      scanPageText ??= capturePageText(document, pageTextSelectorsForPage(automaticRules, pageUrl));
      return scanPageText;
    };
    for (const [sourceUrl, sources] of sourcesByUrl) {
      // A long data: URL keys the dedup set on its hash so the set never holds a
      // megabyte string; http(s) and short data: URLs key on the string itself.
      const seenKey = seenKeyFor(sourceUrl);
      if (seen.has(seenKey) || excluded.has(seenKey)) continue;
      const capturedPageText = pageTextForScan();
      const firstSource = sources[0];
      const cssAttestation =
        cssSelectors.length > 0
          ? matchedCssSelectorsByOrigin(
              sources.length === 1 && firstSource
                ? sourceOriginElements(firstSource)
                : sources.flatMap(sourceOriginElements),
              automaticRules,
            )
          : undefined;
      const candidatesForUrl = sources.map((source): AutomaticRoutingCandidate => ({
        pageUrl,
        sourceUrl,
        sourceKind: source.kind,
        ...(source.channel ? { sourceChannel: source.channel } : {}),
        ...(cssAttestation ? { matchedCssSelectorsByOrigin: cssAttestation } : {}),
        ...(capturedPageText.length > 0 ? { capturedPageText } : {}),
      }));
      const choice = select(candidatesForUrl);
      if (!choice) continue;
      if (choice.match.outcome === "exclude") {
        // Keep the first bounded working set instead of replacing one entry
        // on every overflow. FIFO eviction makes a stable page just over the
        // limit miss every entry on every live rescan; refusing overflow keeps
        // memory bounded and limits repeat matching to the uncached tail.
        if (
          cacheableExclusionRules.has(choice.match.rule) &&
          excluded.size < AUTO_EXCLUSION_CACHE_LIMIT
        ) {
          excluded.add(seenKey);
        }
        continue;
      }
      const selected = choice.candidate;
      if (
        isDataUrl(sourceUrl) &&
        outstandingDataCharacters + sourceUrl.length > AUTO_DATA_CHARACTER_BUDGET
      )
        continue;
      if (seen.size >= maxPerPage) {
        if (
          selected.sourceChannel === "script-media" &&
          firstSource?.detectedAt !== undefined &&
          deferredMedia.size < SCRIPT_MEDIA_SOURCE_LIMIT
        ) {
          deferredMedia.set(sourceUrl, {
            url: sourceUrl,
            kind: selected.sourceKind,
            at: firstSource.detectedAt,
          });
        }
        limitPending = true;
        continue;
      }
      seen.add(seenKey);
      queue.push(selected);
      if (isDataUrl(sourceUrl)) outstandingDataCharacters += sourceUrl.length;
    }
    void drain();
  };

  const pendingRoots = new Set<Element>();
  let fullScanPending = false;
  const mutationScanRoot = (element: Element): Element => {
    if (!element.matches("source")) return element;
    return (
      element.closest("video, audio") || element.closest("picture")?.querySelector("img") || element
    );
  };
  const queueRoot = (element: Element) => {
    if (fullScanPending) return;
    const root = mutationScanRoot(element);
    for (const pending of pendingRoots) {
      if (pending === root || pending.contains(root)) return;
      if (root.contains(pending)) pendingRoots.delete(pending);
    }
    if (pendingRoots.size >= LIVE_SCAN_ROOT_LIMIT) {
      pendingRoots.clear();
      fullScanPending = true;
      return;
    }
    pendingRoots.add(root);
  };
  const flushLiveScan = () => {
    window.clearTimeout(refreshTimer);
    window.clearTimeout(refreshMaxWaitTimer);
    refreshTimer = 0;
    refreshMaxWaitTimer = 0;
    const pageChanged = lastScannedPageUrl !== `${window.location}`;
    if (fullScanPending || pageChanged) {
      fullScanPending = false;
      pendingRoots.clear();
      scan(document);
      return;
    }
    let timingByUrl: ResourceTimingByUrl | undefined;
    let includeResourceHints = options.resourceHints;
    for (const root of pendingRoots) {
      if (!root.isConnected) continue;
      timingByUrl ||= includeResourceHints ? resourceTimingByUrl() : noResourceTimings;
      scan(root, includeResourceHints, timingByUrl);
      includeResourceHints = false;
    }
    pendingRoots.clear();
  };
  const scheduleLiveScan = () => {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(flushLiveScan, LIVE_SCAN_DEBOUNCE_MS);
    if (!refreshMaxWaitTimer) {
      refreshMaxWaitTimer = window.setTimeout(flushLiveScan, LIVE_SCAN_MAX_WAIT_MS);
    }
  };
  const scheduleResponsiveScan = () => {
    if (stopped) return;
    fullScanPending = true;
    pendingRoots.clear();
    scheduleLiveScan();
  };

  const observer = new MutationObserver((mutations) => {
    if (stopped) return;
    let relevant = false;
    for (const mutation of mutations) {
      if (fullScanPending) break;
      const target = mutation.target instanceof Element ? mutation.target : null;
      let addedElementCount = 0;
      for (const node of mutation.addedNodes) {
        if (node instanceof Element && ++addedElementCount > LIVE_SCAN_ROOT_LIMIT) break;
      }
      if (addedElementCount > LIVE_SCAN_ROOT_LIMIT) {
        fullScanPending = true;
        pendingRoots.clear();
        relevant = true;
        break;
      }
      const changedElements = [...mutation.addedNodes].filter(
        (node): node is Element => node instanceof Element,
      );
      const removedElements = [...mutation.removedNodes].filter(
        (node): node is Element => node instanceof Element,
      );
      const stylesheetRelationshipChanged =
        mutation.type === "attributes" &&
        mutation.attributeName === "rel" &&
        target?.matches("link") === true;
      const affectsGlobalDiscovery =
        stylesheetRelationshipChanged ||
        target?.matches("base, style, link[rel~='stylesheet']") === true ||
        Boolean(target?.closest("style")) ||
        [...changedElements, ...removedElements].some(
          (element) =>
            element.matches("base, style, link[rel~='stylesheet']") ||
            Boolean(element.querySelector("base, style, link[rel~='stylesheet']")),
        );
      const shadowHost = shadowHostOf(mutation.target);
      if (affectsGlobalDiscovery && shadowHost) {
        // Styles in a shadow root reach no further than its host.
        queueRoot(shadowHost);
        relevant = true;
        continue;
      }
      if (affectsGlobalDiscovery) {
        fullScanPending = true;
        pendingRoots.clear();
        relevant = true;
        continue;
      }
      // An attribute change can also reveal a computed background elsewhere in
      // the document through a sibling or ancestor combinator. Rescanning only
      // the mutated element is the accepted bound: chasing selector reach
      // would turn every attribute flip into a document scan, and the panel
      // observer accepts the same bound.
      if (mutation.type === "attributes" && target) {
        queueRoot(target);
        relevant = true;
      }
      for (const element of changedElements) {
        queueRoot(element);
        relevant = true;
      }
      // Removing a <source> child changes the owner's selected media without
      // adding any element; rescan the media owner itself, as the panel
      // observer does.
      if (mutation.type === "childList" && target?.matches("video, audio, picture")) {
        queueRoot(target);
        relevant = true;
      }
    }
    if (relevant) scheduleLiveScan();
  });

  // Background discovery reads computed styles, so any attribute can change
  // a selector match and reveal a new URL. Media-only scans retain the narrow
  // filter unless CSS routing itself needs arbitrary selector attributes.
  const observesStyleSensitiveAttributes = cssSelectors.length > 0 || options.includeBackgrounds;
  const observeRoot = (root: Node) =>
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      ...(observesStyleSensitiveAttributes ? {} : { attributeFilter: ["href", "src", "srcset"] }),
    });

  if (options.live && automaticRules.length > 0) {
    observeRoot(document.documentElement);
    if (options.includeBackgrounds) {
      window.addEventListener("resize", scheduleResponsiveScan);
      window.visualViewport?.addEventListener("resize", scheduleResponsiveScan);
    }
  }
  scan(document);

  const addScriptMedia = (sources: readonly ScriptMediaCandidate[]) => {
    if (stopped || !options.includeScriptMedia || automaticRules.length === 0) return;
    // Same contract as scan(): a disabled page consumes no slot or budget.
    if (options.isPageDisabled()) return;
    const visitStart = options.scriptMediaVisitStart();
    route(
      sources
        .filter(({ at }) => at >= visitStart)
        .map(({ url, kind, at }): PageSourceCandidate => ({
          detectedAt: at,
          url,
          kind,
          element: document.body,
          collectorOriginElements: [],
          channel: "script-media",
        })),
    );
  };

  return {
    scan,
    addScriptMedia,
    idle: () =>
      draining || queue.length > 0 || backgroundScans.size > 0
        ? new Promise<void>((resolve) => idleWaiters.add(resolve))
        : Promise.resolve(),
    stop: () => {
      if (stopped) return;
      stopped = true;
      observer.disconnect();
      window.removeEventListener("resize", scheduleResponsiveScan);
      window.visualViewport?.removeEventListener("resize", scheduleResponsiveScan);
      window.clearTimeout(refreshTimer);
      window.clearTimeout(refreshMaxWaitTimer);
      pendingRoots.clear();
      deferredMedia.clear();
      cancelBackgroundScans(document);
      // The dedup outlives this instance across a remount, so queued-but-
      // unsent candidates must return their slot and budget (symmetric with
      // the dispatch-time drop) or the remounted rescan would skip them
      // forever; the limit notice may then fire again for the refill.
      if (queue.length > 0) {
        for (const candidate of queue) {
          seen.delete(seenKeyFor(candidate.sourceUrl));
          if (isDataUrl(candidate.sourceUrl)) {
            outstandingDataCharacters -= candidate.sourceUrl.length;
          }
        }
        dedup.limitNotified = false;
        queue.length = 0;
      }
      settleIdle();
    },
  };
};
