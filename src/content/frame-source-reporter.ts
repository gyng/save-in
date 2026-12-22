import {
  isFrameSourceKind,
  normalizeFrameSources,
  type FrameSource,
  type FrameSourcesRequest,
} from "../shared/frame-sources.ts";
import { createBlobMediaProbe, type BlobMediaProbe } from "./blob-media-probe.ts";
import { LAZY_MEDIA_ATTRIBUTES, isFetchedMedia } from "./declared-media.ts";
import { openShadowRoots } from "./open-shadow-roots.ts";
import { collectPageSourceCandidates, mergePageSourcesByUrl } from "./source-panel-model.ts";

const RESCAN_DELAY_MS = 500;

type FrameSourceReporter = { handle: (request: FrameSourcesRequest) => void };

const sendSources = (token: number, sources: FrameSource[], embeds: boolean): boolean => {
  try {
    chrome.runtime.sendMessage(
      { type: "FRAME_SOURCES", body: { token, sources, embeds } },
      () => chrome.runtime.lastError,
    );
    return true;
  } catch {
    // Extension context invalidated while the frame remained alive.
    return false;
  }
};

/** Reports a frame's video and audio while the page around it shows Page
 * Sources, and does nothing the rest of the time. */
export const createFrameSourceReporter = (): FrameSourceReporter => {
  let request: FrameSourcesRequest = { active: false, token: 0 };
  let probe: BlobMediaProbe | null = null;
  const streamFolders = new Set<string>();
  let reported = "";
  let hasReported = false;
  let embeds = false;
  let rescanTimer = 0;

  const collect = (): FrameSource[] => {
    const shadowRoots = openShadowRoots(document);
    if (request.live) shadowRoots.forEach(observeRoot);
    const media = mergePageSourcesByUrl(
      collectPageSourceCandidates(
        document,
        {
          includeBackgrounds: false,
          includeLinks: false,
          resourceHints: request.resourceHints === true,
        },
        undefined,
        undefined,
        false,
        shadowRoots,
        streamFolders,
      ),
    ).flatMap((source): FrameSource[] =>
      isFrameSourceKind(source.kind)
        ? [
            {
              url: source.url,
              kind: source.kind,
              ...(source.bytes ? { bytes: source.bytes } : {}),
              ...(probe?.stateOf(source) === "stream" ? { streaming: true } : {}),
            },
          ]
        : [],
    );
    // Drops what the background would refuse, inline data above all, unsent.
    return normalizeFrameSources(media);
  };

  const report = () => {
    const sources = collect();
    const next = JSON.stringify([request.token, sources]);
    // Most frames hold no media; staying silent keeps them from each waking the
    // background. One that has reported must still say when its media is gone.
    if (!embeds && (next === reported || (sources.length === 0 && !hasReported))) return;
    const newEmbeds = embeds;
    embeds = false;
    reported = next;
    hasReported = true;
    if (!sendSources(request.token, sources, newEmbeds)) stop();
  };
  // Not restarted by later changes, so a frame that never settles still reports.
  const scheduleReport = () => {
    rescanTimer ||= window.setTimeout(() => {
      rescanTimer = 0;
      report();
    }, RESCAN_DELAY_MS);
  };

  const mutations = new MutationObserver(scheduleReport);
  // Only this frame sees the frames it embeds load; the page around it asks them.
  const onLoad = ({ target }: Event) => {
    if (!request.live || !(target instanceof Element) || !target.matches("iframe, frame")) return;
    embeds = true;
    scheduleReport();
  };
  const observeRoot = (root: Node) => {
    root.addEventListener("load", onLoad, true);
    mutations.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", ...LAZY_MEDIA_ATTRIBUTES],
    });
  };
  const resources = new PerformanceObserver((entries) => {
    if (entries.getEntries().some(({ name }) => isFetchedMedia(name))) scheduleReport();
  });

  const stopFollowing = () => {
    mutations.disconnect();
    resources.disconnect();
  };
  const stop = () => {
    stopFollowing();
    request = { active: false, token: request.token };
    window.clearTimeout(rescanTimer);
    rescanTimer = 0;
    probe?.dispose();
    probe = null;
  };

  return {
    handle: (next) => {
      // Requests repeat while the panel is open, and its probes stay valid.
      if (!next.active) {
        stop();
        return;
      }
      request = next;
      stopFollowing();
      probe ??= createBlobMediaProbe(scheduleReport);
      if (next.live) {
        observeRoot(document);
        if (next.resourceHints) resources.observe({ type: "resource" });
      }
      report();
    },
  };
};
