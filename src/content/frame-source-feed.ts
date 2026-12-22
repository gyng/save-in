import type { FrameSourcesReport, FrameSourcesRequest } from "../shared/frame-sources.ts";
import { openShadowRoots } from "./open-shadow-roots.ts";
import type { PageSourceCandidate } from "./source-panel-model.ts";

/** How the panel reaches embedded frames; content.ts supplies the messaging. */
export type FrameSourceTransport = {
  request: (request: FrameSourcesRequest) => void;
  subscribe: (listener: (report: FrameSourcesReport) => void) => () => void;
};

type FrameSourceFeedOptions = { live: boolean; resourceHints: boolean };
export type FrameSourceFeed = {
  /** A full scan of the page: ask again if its frames or options changed. */
  refresh: (options: FrameSourceFeedOptions) => void;
  /** A partial scan, which only notices frames that were removed. */
  prune: () => void;
  /** Follow frames that load inside a shadow root. */
  watch: (root: ShadowRoot) => void;
  dispose: () => void;
};

// A page can embed any number of frames, and each may report.
const FRAME_LIMIT = 40;
const FRAME_LOAD_DELAY_MS = 300;
// Asking adds the script to every frame, so frames that keep reloading, as
// advertisements do, must not be able to make the page ask without pause.
const FRAME_ASK_INTERVAL_MS = 2000;
// Longer than a frame needs to answer; one that stays silent is gone or empty.
const FRAME_ANSWER_WAIT_MS = 1500;

const embeddedFrames = (): HTMLIFrameElement[] =>
  [document, ...openShadowRoots(document)].flatMap((root) => [
    ...root.querySelectorAll<HTMLIFrameElement>("iframe, frame"),
  ]);

const originOf = (address: string): string | null => {
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
};

// Used only to show the user where a source sits. A frame that navigated no
// longer matches its element's address, but its site usually still does.
const frameElementFor = (frameUrl: string): Element => {
  const frames = embeddedFrames();
  const sameSite = frames.filter(({ src }) => originOf(src) === originOf(frameUrl));
  return (
    frames.find(({ src }) => src === frameUrl) ??
    (sameSite.length === 1 ? sameSite[0] : undefined) ??
    document.body
  );
};

export const createFrameSourceFeed = (
  transport: FrameSourceTransport,
  onChange: (sources: PageSourceCandidate[]) => void,
): FrameSourceFeed => {
  const reports = new Map<number, { token: number; sources: PageSourceCandidate[] }>();
  let options: FrameSourceFeedOptions = { live: false, resourceHints: false };
  // Time-based so that whichever page of the tab asked last has the highest one,
  // including a page the user went back to with its panel still open.
  let token = 0;
  const nextToken = () => Math.max(token + 1, Date.now());
  let requested = false;
  let answerTimer = 0;
  let loadTimer = 0;
  let askedAt = -Infinity;
  let askedFrames: HTMLIFrameElement[] = [];
  const controller = new AbortController();
  const publish = () => onChange([...reports.values()].flatMap(({ sources }) => sources));

  const unsubscribe = transport.subscribe((report) => {
    if (report.token !== token || !requested) return;
    if (report.embeds) scheduleRequest();
    if (report.sources.length === 0) {
      // Frames that only hold other frames answer too, and must not use up the limit.
      if (reports.delete(report.frameId)) publish();
      return;
    }
    if (!reports.has(report.frameId) && reports.size >= FRAME_LIMIT) return;
    const element = frameElementFor(report.frameUrl);
    reports.set(report.frameId, {
      token,
      sources: report.sources.map(({ url, kind, bytes, streaming }) => ({
        url,
        kind,
        element,
        collectorOriginElements: [],
        frameUrl: report.frameUrl,
        frameId: report.frameId,
        ...(bytes ? { bytes } : {}),
        ...(streaming ? { blobState: "stream" as const } : {}),
      })),
    });
    publish();
  });

  const requestAll = () => {
    window.clearTimeout(answerTimer);
    window.clearTimeout(loadTimer);
    loadTimer = 0;
    askedFrames = embeddedFrames();
    askedAt = performance.now();
    if (askedFrames.length === 0) {
      // A frame just removed may have an answer on its way.
      token = nextToken();
      if (reports.size > 0) {
        reports.clear();
        publish();
      }
      return;
    }
    token = nextToken();
    requested = true;
    transport.request({ active: true, token, ...options });
    answerTimer = window.setTimeout(() => {
      const before = reports.size;
      reports.forEach((report, frameId) => {
        if (report.token !== token) reports.delete(frameId);
      });
      if (reports.size !== before) publish();
    }, FRAME_ANSWER_WAIT_MS);
  };

  const scheduleRequest = () => {
    if (!options.live) return;
    loadTimer ||= window.setTimeout(
      requestAll,
      Math.max(FRAME_LOAD_DELAY_MS, askedAt + FRAME_ASK_INTERVAL_MS - performance.now()),
    );
  };

  // Load events do not bubble, but capture sees them pass. They stop at a shadow
  // root, so each root is watched too.
  const onLoad = ({ target }: Event) => {
    if (target instanceof Element && target.matches("iframe, frame")) scheduleRequest();
  };
  const watch = (root: Document | ShadowRoot) =>
    root.addEventListener("load", onLoad, { capture: true, signal: controller.signal });
  watch(document);

  return {
    refresh: (next) => {
      const frames = embeddedFrames();
      const unchanged =
        next.live === options.live &&
        next.resourceHints === options.resourceHints &&
        frames.length === askedFrames.length &&
        frames.every((frame, index) => frame === askedFrames[index]);
      options = next;
      // Live frames report their own changes, so a busy page need not ask again.
      if (!next.live || !unchanged) requestAll();
    },
    prune: () => {
      if (askedFrames.some((frame) => !frame.isConnected)) requestAll();
    },
    watch,
    dispose: () => {
      unsubscribe();
      controller.abort();
      window.clearTimeout(answerTimer);
      window.clearTimeout(loadTimer);
      // A higher number than the last request, so the two cannot swap places.
      if (requested) transport.request({ active: false, token: nextToken() });
    },
  };
};
