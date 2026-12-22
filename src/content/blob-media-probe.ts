import type { PageSource } from "./source-panel-model.ts";

// A blob: address names either a file the page built or a player's live
// MediaSource, and only the first can be saved. Opening it a second time tells
// them apart: a file loads again, while a MediaSource already feeding a player
// refuses. A media element asks that without fetch(), whose refusals would
// depend on the page's connect-src policy and be reported to the site.
export type BlobMediaState = "unchecked" | "stream";

const PROBE_LIMIT = 32;

export type BlobMediaProbe = {
  stateOf: (source: Pick<PageSource, "url" | "element">) => BlobMediaState | undefined;
  dispose: () => void;
};

export const createBlobMediaProbe = (onChange: () => void): BlobMediaProbe => {
  const settled = new Map<string, BlobMediaState | undefined>();
  const probes = new Map<string, () => void>();
  const awaited = new WeakSet<Element>();
  const controller = new AbortController();
  const { signal } = controller;

  const startProbe = (url: string, kind: "video" | "audio") => {
    const probe = document.createElement(kind);
    const stop = () => {
      probes.delete(url);
      probe.removeAttribute("src");
      probe.load();
    };
    const settle = (state: BlobMediaState | undefined) => {
      if (!probes.has(url)) return;
      stop();
      settled.set(url, state);
      onChange();
    };
    probes.set(url, stop);
    probe.addEventListener("loadedmetadata", () => settle(undefined), { once: true });
    probe.addEventListener("error", () => settle("stream"), { once: true });
    probe.muted = true;
    probe.preload = "metadata";
    probe.src = url;
  };

  return {
    stateOf: ({ url, element }) => {
      if (!url.startsWith("blob:") || !(element instanceof HTMLMediaElement)) return undefined;
      if (settled.has(url)) return settled.get(url);
      if (probes.has(url)) return "unchecked";
      // A MediaSource accepts whichever element opens it first, so probing one
      // its own player has not opened yet would break that player.
      if (element.currentSrc !== url || element.readyState < HTMLMediaElement.HAVE_METADATA) {
        if (!awaited.has(element)) {
          awaited.add(element);
          element.addEventListener("loadedmetadata", onChange, { signal });
        }
        return "unchecked";
      }
      if (settled.size + probes.size >= PROBE_LIMIT) return "unchecked";
      startProbe(url, element instanceof HTMLVideoElement ? "video" : "audio");
      return "unchecked";
    },
    dispose: () => {
      controller.abort();
      probes.forEach((stop) => stop());
    },
  };
};
