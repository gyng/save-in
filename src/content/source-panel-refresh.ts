import {
  collectBackgroundSourceCandidates,
  collectPageSourceCandidates,
  compactPageSourceCandidates,
  createPageSourceCandidateCollection,
  collectResourceHintSources,
  createPageSourcePayloadBudget,
  isPerformanceResourceTiming,
  iterateBackgroundElements,
  mergeResourceTimings,
  indexPageSources,
  resourceTimingByUrl,
  type PageSourceCandidate,
} from "./source-panel-model.ts";
import { startChunkedElementScan, type ChunkedElementScan } from "./chunked-element-scan.ts";
import { SCRIPT_MEDIA_SOURCE_LIMIT } from "../shared/page-source.ts";
import { PANEL_HOST_ID, cleanupPanelHost, panelOpenChanges } from "./source-panel-host.ts";
import { createBlobMediaProbe } from "./blob-media-probe.ts";
import { LAZY_MEDIA_ATTRIBUTES, isFetchedMedia } from "./declared-media.ts";
import { createFrameSourceFeed } from "./frame-source-feed.ts";
import { composedContains, openShadowRoots, shadowHostOf } from "./open-shadow-roots.ts";
import type { SourcePanelContext } from "./source-panel-context.ts";

// Coalesce a burst of page mutations, but never postpone discovery past the
// max wait, however long the page keeps mutating.
const REFRESH_DEBOUNCE_MS = 200;
const REFRESH_MAX_WAIT_MS = 1000;
const INCREMENTAL_ROOT_LIMIT = 64;
const RESOURCE_RENDER_INTERVAL_MS = 100;

/** Source discovery: the initial scan, incremental DOM-mutation
 * reconciliation, background-element scanning, and resource-timing driven
 * byte-size updates. Owns ctx.sourcesByUrl and the observers that keep it
 * live. */
export const wirePanelRefresh = (ctx: SourcePanelContext): void => {
  const { host } = ctx;
  const timingByUrl = resourceTimingByUrl();
  let detectionSequence = 0;
  let sourceCandidates: PageSourceCandidate[] = [];
  let backgroundCandidates: PageSourceCandidate[] = [];
  let resourceHintSources: PageSourceCandidate[] = [];
  // Outlives the timings: once most of a stream's pieces are evicted, the few
  // left would pass for whole files.
  const streamFolders = new Set<string>();
  // Opt-in script-loaded media pushed by the background webRequest collector.
  // Push-accumulated (not rebuilt on refresh) and URL-only like resource hints.
  let scriptMediaSources: PageSourceCandidate[] = [];
  // Stream rows exist only as projections of timingByUrl: full refreshes
  // rebuild resourceHintSources from that map, so letting recency eviction
  // drop a manifest entry would also drop its discovered row and prune its
  // selection. Both backing sets are bounded by discovered sources.
  const pinnedTimingUrl = (url: string): boolean =>
    ctx.selectedSourceUrls.has(url) ||
    resourceHintSources.some((source) => source.url === url) ||
    scriptMediaSources.some((source) => source.url === url);
  let frameSources: PageSourceCandidate[] = [];
  const firstSeen = new Map<string, { at: number; order: number }>();
  const blobMediaProbe = createBlobMediaProbe(() => commitSources());
  const commitSources = () => {
    const candidates = [
      sourceCandidates,
      backgroundCandidates,
      resourceHintSources,
      // First of the two: script detection also sees inside frames, but cannot
      // say which frame, and a save needs that.
      frameSources,
      scriptMediaSources,
    ].flat();
    // A candidate that becomes the representative only after its duplicate is
    // removed still needs metadata observed since it was first collected.
    candidates.forEach((source) => {
      const timing = timingByUrl.get(source.url);
      if (timing) source.bytes = timing.encodedBodySize || timing.transferSize || undefined;
    });
    ctx.sourcesByUrl = indexPageSources(candidates);
    ctx.sourcesByUrl.forEach((source) => {
      // A frame probes its own addresses; they mean nothing here.
      if (!source.frameUrl) source.blobState = blobMediaProbe.stateOf(source);
      if (source.blobState === "stream") ctx.selectedSourceUrls.delete(source.url);
    });
    ctx.selectedSourceUrls.forEach((url) => {
      if (!ctx.sourcesByUrl.has(url)) ctx.selectedSourceUrls.delete(url);
    });
    firstSeen.forEach((_value, url) => {
      if (!ctx.sourcesByUrl.has(url)) firstSeen.delete(url);
    });
    ctx.sourcesByUrl.forEach((source) => {
      if (!firstSeen.has(source.url)) {
        firstSeen.set(source.url, { at: Date.now(), order: ++detectionSequence });
      }
      const detection = firstSeen.get(source.url) as { at: number; order: number };
      source.detectedAt = detection.at;
      source.detectedOrder = detection.order;
    });
    ctx.render();
  };
  const frameFeed =
    ctx.panelOptions.frameSources &&
    createFrameSourceFeed(ctx.panelOptions.frameSources, (sources) => {
      frameSources = sources;
      commitSources();
    });
  let backgroundScan: ChunkedElementScan | undefined;
  // Set when a rescan is asked for while one is running. Restarting the scan
  // each time would never let it finish on a page that keeps changing.
  let backgroundRescanQueued = false;
  const cancelBackgroundScan = () => {
    backgroundScan?.cancel();
    backgroundScan = undefined;
    backgroundRescanQueued = false;
  };
  const scheduleBackgroundRefresh = (
    payloadBudget = createPageSourcePayloadBudget(sourceCandidates),
  ) => {
    cancelBackgroundScan();
    if (ctx.panelOptions.includeBackgrounds === false) {
      backgroundCandidates = [];
      return;
    }
    const nextBackgroundCandidates = createPageSourceCandidateCollection();
    backgroundScan = startChunkedElementScan(
      iterateBackgroundElements(document),
      (element) => {
        if (element !== host && element.isConnected)
          nextBackgroundCandidates.addAll(
            collectBackgroundSourceCandidates([element], timingByUrl, payloadBudget),
          );
      },
      () => {
        backgroundScan = undefined;
        backgroundCandidates = nextBackgroundCandidates.values;
        commitSources();
        if (backgroundRescanQueued) scheduleBackgroundRefresh();
      },
    );
  };
  const requestBackgroundRefresh = () => {
    if (backgroundScan) backgroundRescanQueued = true;
    else scheduleBackgroundRefresh();
  };
  // Mutations inside a shadow root never reach an observer on the document.
  const discoverShadowRoots = (root: ParentNode): ShadowRoot[] => {
    const shadowRoots = openShadowRoots(root);
    if (ctx.panelOptions.live !== false) {
      shadowRoots.forEach((shadowRoot) => {
        observeRoot(shadowRoot);
        frameFeed?.watch(shadowRoot);
      });
    }
    return shadowRoots;
  };
  const refreshSources = () => {
    const payloadBudget = createPageSourcePayloadBudget();
    sourceCandidates = collectPageSourceCandidates(
      document,
      { ...ctx.panelOptions, includeBackgrounds: false, resourceHints: false },
      timingByUrl,
      payloadBudget,
      true,
      discoverShadowRoots(document),
    );
    resourceHintSources =
      ctx.panelOptions.resourceHints === false
        ? []
        : collectResourceHintSources(timingByUrl, document.body, streamFolders);
    scheduleBackgroundRefresh(payloadBudget);
    frameFeed?.refresh({
      live: ctx.panelOptions.live !== false,
      resourceHints: ctx.panelOptions.resourceHints !== false,
    });
    commitSources();
  };
  const removeSourcesUnder = (root: Element, keepBackgrounds: boolean) => {
    const retainOutsideRoot = (sources: PageSourceCandidate[]): PageSourceCandidate[] =>
      sources.flatMap((source) => {
        const origins = source.collectorOriginElements;
        const retained = origins.filter((element) => !composedContains(root, element));
        if (retained.length === origins.length) return [source];
        if (retained.length === 0) return [];
        source.collectorOriginElements = retained;
        if (!retained.includes(source.element)) {
          source.element = retained[0] as Element;
        }
        return [source];
      });
    sourceCandidates = retainOutsideRoot(sourceCandidates);
    if (!keepBackgrounds) backgroundCandidates = retainOutsideRoot(backgroundCandidates);
  };
  const reconcileRoot = (changedRoot: Element) => {
    const mediaOwner = changedRoot.matches("source") ? changedRoot.closest("video, audio") : null;
    const pictureOwner = changedRoot.matches("source")
      ? changedRoot.closest("picture")?.querySelector("img")
      : null;
    const root = mediaOwner || pictureOwner || changedRoot;
    // A changed attribute on <html> or <body> (scroll-state classes, theme
    // toggles) makes the whole page the root. Its backgrounds are rescanned in
    // idle chunks, not inline: scanning inline runs getComputedStyle over
    // every element in one task on each flush. Until that scan finishes the
    // rows already listed stay, or every background row — with its selection
    // and detection order — would vanish on each such change.
    const wholePage = root === document.documentElement || root === document.body;
    removeSourcesUnder(root, wholePage);
    const payloadBudget = createPageSourcePayloadBudget([
      ...sourceCandidates,
      ...backgroundCandidates,
      ...resourceHintSources,
    ]);
    sourceCandidates = compactPageSourceCandidates([
      ...sourceCandidates,
      ...collectPageSourceCandidates(
        root,
        { ...ctx.panelOptions, includeBackgrounds: false, resourceHints: false },
        timingByUrl,
        payloadBudget,
        true,
        discoverShadowRoots(root),
      ),
    ]);
    if (ctx.panelOptions.includeBackgrounds !== false) {
      if (backgroundScan || wholePage) requestBackgroundRefresh();
      else
        backgroundCandidates = compactPageSourceCandidates([
          ...backgroundCandidates,
          ...collectBackgroundSourceCandidates(
            iterateBackgroundElements(root),
            timingByUrl,
            payloadBudget,
          ),
        ]);
    }
  };

  let refreshTimer = 0;
  let refreshMaxWaitTimer = 0;
  const pendingRoots = new Set<Element>();
  const removedRoots = new Set<Element>();
  let fullRefreshPending = false;
  const queueBoundedRoot = (roots: Set<Element>, root: Element) => {
    if (fullRefreshPending) return;
    for (const pending of roots) {
      if (pending === root || pending.contains(root)) return;
      if (root.contains(pending)) roots.delete(pending);
    }
    // Each incremental reconciliation filters the complete candidate arrays.
    // Past this point one full scan is cheaper than a large burst multiplied
    // by a large source list, and it avoids retaining every changed subtree
    // until the debounce flushes.
    if (roots.size >= INCREMENTAL_ROOT_LIMIT) {
      fullRefreshPending = true;
      pendingRoots.clear();
      removedRoots.clear();
      return;
    }
    roots.add(root);
  };
  const queueRoot = (root: Element) => queueBoundedRoot(pendingRoots, root);
  const queueRemovedRoot = (root: Element) => queueBoundedRoot(removedRoots, root);
  const flushRefresh = () => {
    window.clearTimeout(refreshTimer);
    window.clearTimeout(refreshMaxWaitTimer);
    refreshTimer = 0;
    refreshMaxWaitTimer = 0;
    if (fullRefreshPending) {
      fullRefreshPending = false;
      pendingRoots.clear();
      removedRoots.clear();
      refreshSources();
      return;
    }
    removedRoots.forEach((root) => removeSourcesUnder(root, false));
    removedRoots.clear();
    pendingRoots.forEach((root) => {
      if (root.isConnected) reconcileRoot(root);
    });
    pendingRoots.clear();
    frameFeed?.prune();
    commitSources();
  };
  const scheduleRefresh = () => {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(flushRefresh, REFRESH_DEBOUNCE_MS);
    // The debounce above restarts on every batch, and the observer watches
    // style/class across the whole subtree — a page animating anything (a
    // player's progress bar, a carousel, a spinner) mutates faster than the
    // debounce and would postpone discovery for as long as it runs. This bound
    // is armed once per burst and never restarted, so a busy page costs latency
    // instead of silence, and the queued roots cannot pin removed DOM forever.
    if (!refreshMaxWaitTimer) {
      refreshMaxWaitTimer = window.setTimeout(flushRefresh, REFRESH_MAX_WAIT_MS);
    }
  };
  const scheduleResponsiveRefresh = () => {
    if (ctx.panelOptions.live === false) return;
    fullRefreshPending = true;
    scheduleRefresh();
  };
  window.addEventListener("resize", scheduleResponsiveRefresh);
  window.visualViewport?.addEventListener("resize", scheduleResponsiveRefresh);
  const hasOversizedElementBatch = (mutation: MutationRecord): boolean => {
    let elements = 0;
    for (const nodes of [mutation.addedNodes, mutation.removedNodes]) {
      for (const node of nodes) {
        if (node instanceof Element && ++elements > INCREMENTAL_ROOT_LIMIT) return true;
      }
    }
    return false;
  };
  const observer = new MutationObserver((mutations) => {
    if (!host.isConnected) {
      panelOpenChanges.get(host)?.(false);
      cleanupPanelHost(host);
      return;
    }
    if (
      mutations.every(
        ({ target }) =>
          target === host ||
          (target instanceof Element &&
            (ctx.highlightedElements.has(target) || target.closest(`#${PANEL_HOST_ID}`) === host)),
      )
    )
      return;
    mutations.forEach((mutation) => {
      if (fullRefreshPending) return;
      if (mutation.type === "childList" && hasOversizedElementBatch(mutation)) {
        fullRefreshPending = true;
        pendingRoots.clear();
        removedRoots.clear();
        return;
      }
      const target = mutation.target instanceof Element ? mutation.target : null;
      const stylesheetRelationshipChanged =
        mutation.type === "attributes" &&
        mutation.attributeName === "rel" &&
        target?.matches("link") === true;
      const affectsStylesheet =
        ctx.panelOptions.includeBackgrounds !== false &&
        (stylesheetRelationshipChanged ||
          Boolean(target?.closest("style")) ||
          target?.matches('link[rel~="stylesheet"]') === true ||
          [...mutation.addedNodes, ...mutation.removedNodes].some(
            (node) =>
              node instanceof Element &&
              (node.matches('style, link[rel~="stylesheet"]') ||
                Boolean(node.querySelector('style, link[rel~="stylesheet"]'))),
          ));
      const affectsBase =
        target?.matches("base") === true ||
        [...mutation.addedNodes, ...mutation.removedNodes].some(
          (node) =>
            node instanceof Element &&
            (node.matches("base") || Boolean(node.querySelector("base"))),
        );
      const shadowHost = shadowHostOf(mutation.target);
      if (shadowHost && (affectsStylesheet || affectsBase)) {
        // Styles in a shadow root reach no further than its host, but removed
        // elements are no longer under it.
        mutation.removedNodes.forEach((node) => {
          if (node instanceof Element) queueRemovedRoot(node);
        });
        queueRoot(shadowHost);
        return;
      }
      if (affectsStylesheet || affectsBase) {
        fullRefreshPending = true;
        return;
      }
      if (mutation.type === "attributes") {
        if (target) queueRoot(target);
        return;
      }
      mutation.removedNodes.forEach((node) => {
        if (node instanceof Element) queueRemovedRoot(node);
      });
      mutation.addedNodes.forEach((node) => {
        if (node instanceof Element) queueRoot(node);
      });
      if (target?.matches("video, audio, picture")) queueRoot(target);
    });
    scheduleRefresh();
  });
  let resourceRefreshTimer = 0;
  let resourceHintsRefreshPending = false;
  const cancelResourceRefresh = () => {
    window.clearTimeout(resourceRefreshTimer);
    resourceRefreshTimer = 0;
    resourceHintsRefreshPending = false;
  };
  const scheduleResourceRefresh = (refreshResourceHints: boolean) => {
    resourceHintsRefreshPending ||= refreshResourceHints;
    if (resourceRefreshTimer) return;
    resourceRefreshTimer = window.setTimeout(() => {
      resourceRefreshTimer = 0;
      if (resourceHintsRefreshPending) {
        resourceHintsRefreshPending = false;
        resourceHintSources = collectResourceHintSources(timingByUrl, document.body, streamFolders);
        commitSources();
      } else {
        ctx.render();
      }
    }, RESOURCE_RENDER_INTERVAL_MS);
  };
  const resourceObserver =
    typeof PerformanceObserver === "function"
      ? new PerformanceObserver((entries) => {
          const observed = entries.getEntries().filter(isPerformanceResourceTiming);
          mergeResourceTimings(timingByUrl, observed, pinnedTimingUrl);
          let changed = false;
          observed.forEach((timing) => {
            const source = ctx.sourcesByUrl.get(timing.name);
            if (!source) return;
            const bytes = timing?.encodedBodySize || timing?.transferSize || undefined;
            if (source.bytes === bytes) return;
            source.bytes = bytes;
            changed = true;
            ctx.rowCache.get(timing.name)?.updateBytes(bytes);
          });
          const resourceHintsChanged =
            ctx.panelOptions.resourceHints !== false &&
            observed.some(({ name }) => isFetchedMedia(name));
          // Visible byte labels were patched above, and future rows read the
          // updated source object. Only size sorting or a newly discovered
          // media file needs whole-list work; coalesce that work to at most 10 Hz.
          if (resourceHintsChanged || (changed && ctx.sort.value === "size-desc")) {
            scheduleResourceRefresh(resourceHintsChanged);
          }
        })
      : null;
  const configureLiveObservers = () => {
    observer.disconnect();
    resourceObserver?.disconnect();
    cancelResourceRefresh();
    if (ctx.panelOptions.live === false) return;
    observeRoot(document.documentElement);
    openShadowRoots(document).forEach(observeRoot);
    try {
      resourceObserver?.observe({ type: "resource", buffered: true });
    } catch {
      try {
        resourceObserver?.observe({ entryTypes: ["resource"] });
      } catch {
        // Some older engines expose PerformanceObserver without resource entries.
      }
    }
  };
  const observeRoot = (root: Node) =>
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      // Computed backgrounds can depend on any attribute selector. Keep the
      // narrow media/link filter only when background discovery is disabled;
      // the bounded reconciliation queue contains noisy pages while the panel
      // is open. hidden/aria-hidden/role stay in the narrow filter because
      // cached relevance scores read them through closest() and are refreshed
      // only when reconciliation replaces the source record.
      ...(ctx.panelOptions.includeBackgrounds === false
        ? {
            attributeFilter: [
              "src",
              "srcset",
              "style",
              "href",
              "content",
              "hidden",
              "aria-hidden",
              "role",
              ...LAZY_MEDIA_ATTRIBUTES,
            ],
          }
        : {}),
    });

  const addScriptMediaSources: SourcePanelContext["addScriptMediaSources"] = (sources) => {
    let changed = false;
    for (const { url, kind, framed: fromFrame } of sources) {
      if (!url) continue;
      const framed = fromFrame === true;
      const existingIndex = scriptMediaSources.findIndex((source) => source.url === url);
      const existing = existingIndex < 0 ? undefined : scriptMediaSources[existingIndex];
      if (existingIndex >= 0) scriptMediaSources.splice(existingIndex, 1);
      const candidate: PageSourceCandidate = {
        url,
        kind,
        element: document.body,
        collectorOriginElements: [],
        channel: "resource-hint",
        framed,
      };
      scriptMediaSources.push(candidate);
      changed ||= !existing || existing.kind !== kind || existing.framed !== framed;
      while (scriptMediaSources.length > SCRIPT_MEDIA_SOURCE_LIMIT) {
        const nonStreamIndex = scriptMediaSources.findIndex((source) => source.kind !== "stream");
        scriptMediaSources.splice(nonStreamIndex < 0 ? 0 : nonStreamIndex, 1);
        changed = true;
      }
    }
    if (changed) commitSources();
  };

  ctx.refreshSources = refreshSources;
  ctx.addScriptMediaSources = addScriptMediaSources;
  ctx.configureLiveObservers = configureLiveObservers;
  ctx.resyncResourceTiming = () =>
    mergeResourceTimings(timingByUrl, resourceTimingByUrl().values(), pinnedTimingUrl);
  ctx.cleanupTasks.push(() => {
    observer.disconnect();
    resourceObserver?.disconnect();
    window.clearTimeout(refreshTimer);
    window.clearTimeout(refreshMaxWaitTimer);
    cancelResourceRefresh();
    cancelBackgroundScan();
    blobMediaProbe.dispose();
    frameFeed?.dispose();
    window.removeEventListener("resize", scheduleResponsiveRefresh);
    window.visualViewport?.removeEventListener("resize", scheduleResponsiveRefresh);
  });
};
