// MV3 service worker compatibility: data URL fallbacks and the
// onDeterminingFilename session-storage recovery path

import { TextEncoder } from "util";
import { Blob as NodeBlob } from "buffer";

global.TextEncoder = global.TextEncoder || TextEncoder;

// Listener registration belongs to the entry, so these worker-safe modules can
// be imported against the minimal host fixture without messaging side effects.

import * as Download from "../../src/downloads/download.ts";
import { OffscreenClient } from "../../src/platform/offscreen-client.ts";
import {
  fetchUrlForDownload,
  makeUrlFromBlob,
  resolveContent,
} from "../../src/downloads/content-fetch.ts";
import * as RefererRules from "../../src/downloads/referer-rules.ts";
import type { DownloadPipelineState } from "../../src/downloads/download-types.ts";

const decodeDataUrl = (url: string) => {
  const [meta, b64] = url.split(",");
  return {
    meta,
    content: Buffer.from(b64 ?? "", "base64").toString("utf8"),
  };
};

describe("makeObjectUrl", () => {
  // vitest's jsdom provides URL.createObjectURL; the MV3 service worker
  // path is the one without it, so stub it away for these tests
  let originalCreateObjectURL: typeof URL.createObjectURL;

  beforeEach(() => {
    originalCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      value: undefined,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(URL, "createObjectURL", {
      value: originalCreateObjectURL,
      configurable: true,
      writable: true,
    });
  });

  test("falls back to a base64 data URL without URL.createObjectURL (MV3)", () => {
    expect(typeof URL.createObjectURL).toBe("undefined");

    const url = Download.makeObjectUrl("hello world");
    const { meta, content } = decodeDataUrl(url);

    expect(meta).toBe("data:text/plain;charset=utf-8;base64");
    expect(content).toBe("hello world");
  });

  test("data URL fallback round-trips unicode content", () => {
    const input = "héllo wörld — 日本語 🎉";
    const { content } = decodeDataUrl(Download.makeObjectUrl(input));
    expect(content).toBe(input);
  });

  test("data URL fallback respects the mime type", () => {
    const { meta } = decodeDataUrl(Download.makeObjectUrl("<html></html>", "text/html"));
    expect(meta).toBe("data:text/html;charset=utf-8;base64");
  });

  test("uses URL.createObjectURL in a DOM-capable background", () => {
    URL.createObjectURL = vi.fn(() => "blob:fake-object-url");

    const url = Download.makeObjectUrl("hello");
    expect(url).toBe("blob:fake-object-url");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });
});

describe("makeUrlFromBlob", () => {
  // vitest's jsdom provides URL.createObjectURL; the MV3 service worker
  // path is the one without it, so stub it away for these tests
  let originalCreateObjectURL: typeof URL.createObjectURL;

  beforeEach(() => {
    originalCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      value: undefined,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(URL, "createObjectURL", {
      value: originalCreateObjectURL,
      configurable: true,
      writable: true,
    });
  });

  test("falls back to a data URL without URL.createObjectURL (MV3)", async () => {
    const blob = new NodeBlob(["binary-ish content"], { type: "image/png" });

    const url = await makeUrlFromBlob(blob);
    const { meta, content } = decodeDataUrl(url);

    expect(meta).toBe("data:image/png;base64");
    expect(content).toBe("binary-ish content");
  });

  test("defaults to application/octet-stream for untyped blobs", async () => {
    const blob = new NodeBlob(["x"]);
    const url = await makeUrlFromBlob(blob);
    expect(url.startsWith("data:application/octet-stream;base64,")).toBe(true);
  });

  test("handles blobs larger than the base64 chunk size", async () => {
    const big = "a".repeat(0x8000 * 2 + 17);
    const blob = new NodeBlob([big], { type: "text/plain" });
    const { content } = decodeDataUrl(await makeUrlFromBlob(blob));
    expect(content).toBe(big);
  });

  test("uses URL.createObjectURL in a DOM-capable background", async () => {
    URL.createObjectURL = vi.fn(() => "blob:fake-object-url");
    const blob = new NodeBlob(["x"]);
    await expect(makeUrlFromBlob(blob)).resolves.toBe("blob:fake-object-url");
  });

  test("rejects blob-like values before calling the DOM object URL API", async () => {
    URL.createObjectURL = vi.fn(() => "blob:fake-object-url");
    const blobLike = {
      type: "text/plain",
      size: 1,
      arrayBuffer: async () => new ArrayBuffer(1),
    };

    await expect(makeUrlFromBlob(blobLike)).rejects.toThrow("Object URL creation requires a Blob");
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});

describe("offscreen document fetch (Chrome MV3)", () => {
  let originalCreateObjectURL: typeof URL.createObjectURL;

  beforeEach(() => {
    // simulate a service worker: no URL.createObjectURL
    originalCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    global.chrome = {
      offscreen: {
        createDocument: vi.fn(() => Promise.resolve()),
      },
      runtime: {
        getURL: vi.fn((path: string) => `chrome-extension://id/${path}`),
        getContexts: vi.fn(() => Promise.resolve([])),
        sendMessage: vi.fn(() => Promise.resolve({ blobUrl: "blob:offscreen-url" })),
      },
    } as any;
  });

  afterEach(() => {
    Object.defineProperty(URL, "createObjectURL", {
      value: originalCreateObjectURL,
      configurable: true,
      writable: true,
    });
    Reflect.deleteProperty(globalThis, "chrome");
  });

  test("OffscreenClient.canUse is true in a worker that has chrome.offscreen", () => {
    expect(OffscreenClient.canUse()).toBe(true);
  });

  test("OffscreenClient.canUse is false when createObjectURL exists (Firefox event page)", () => {
    URL.createObjectURL = () => "blob:x";
    expect(OffscreenClient.canUse()).toBe(false);
  });

  test("creates the offscreen document and returns its blob URL", async () => {
    const url = await OffscreenClient.fetch("https://x/big.bin", "omit");

    expect(global.chrome.offscreen.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ url: "src/offscreen.html", reasons: ["BLOBS"] }),
    );
    expect(global.chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: "OFFSCREEN_FETCH",
      url: "https://x/big.bin",
      credentials: "omit",
      requestId: expect.any(String),
    });
    expect(url).toBe("blob:offscreen-url");
  });

  test("reuses an existing offscreen document", async () => {
    global.chrome.runtime.getContexts = vi.fn(() => Promise.resolve([{}])) as any;
    await OffscreenClient.fetch("https://x/a", "omit");
    expect(global.chrome.offscreen.createDocument).not.toHaveBeenCalled();
  });

  test("tolerates a concurrent create-document race", async () => {
    global.chrome.runtime.getContexts = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{}]);
    global.chrome.offscreen.createDocument = vi.fn(() =>
      Promise.reject(new Error("Only a single offscreen document may be created")),
    );
    await expect(OffscreenClient.fetch("https://x/a", "omit")).resolves.toBe("blob:offscreen-url");
  });

  test("preserves a create failure when no racing document appeared", async () => {
    global.chrome.runtime.getContexts = vi.fn(() => Promise.resolve([])) as any;
    global.chrome.offscreen.createDocument = vi.fn(() => Promise.reject(new Error("denied")));

    await expect(OffscreenClient.ensure()).rejects.toThrow("denied");
  });

  test("deduplicates concurrent offscreen-document creation", async () => {
    let resolvePending!: () => void;
    const pending = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });
    global.chrome.offscreen.createDocument = vi.fn(() => pending);
    const first = OffscreenClient.ensure();
    const second = OffscreenClient.ensure();
    await vi.waitFor(() => expect(global.chrome.offscreen.createDocument).toHaveBeenCalledTimes(1));
    resolvePending();
    await Promise.all([first, second]);
  });

  test("releases an offscreen blob explicitly", async () => {
    await OffscreenClient.release("request-1");
    expect(global.chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: "OFFSCREEN_BLOB_RELEASE",
      requestId: "request-1",
    });
  });

  test("rejects when the offscreen fetch reports an error", async () => {
    global.chrome.runtime.sendMessage = vi.fn(() => Promise.resolve({ error: "HTTP 403" }));
    await expect(OffscreenClient.fetch("https://x/a", "omit")).rejects.toThrow("HTTP 403");
  });

  test("preserves offscreen HTTP status and redirected URL", async () => {
    global.chrome.runtime.sendMessage = vi
      .fn()
      .mockResolvedValueOnce({ error: "HTTP 403", status: 403 })
      .mockResolvedValueOnce({
        error: "redirect failed",
        finalUrl: "https://s3.example/file?sig=1",
      });

    await expect(OffscreenClient.fetch("https://x/a", "omit")).rejects.toMatchObject({
      message: "HTTP 403",
      status: 403,
      finalUrl: undefined,
    });
    await expect(OffscreenClient.fetch("https://x/b", "omit")).rejects.toMatchObject({
      message: "redirect failed",
      status: undefined,
      finalUrl: "https://s3.example/file?sig=1",
    });
  });

  test("uses a generic error for an empty offscreen response", async () => {
    global.chrome.runtime.sendMessage = vi.fn(() => Promise.resolve({}));
    await expect(OffscreenClient.fetch("https://x/a", "omit")).rejects.toThrow(
      "offscreen fetch failed",
    );
  });

  test("resolveContent fetches once via offscreen, returning hash + download URL", async () => {
    global.chrome.runtime.sendMessage = vi.fn(() =>
      Promise.resolve({ blobUrl: "blob:offscreen-url", hash: "deadbeef" }),
    );
    const content = await resolveContent("https://x/a");
    // one offscreen fetch, asked to hash the same bytes it blob-ifies
    expect(global.chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "OFFSCREEN_FETCH",
        url: "https://x/a",
        hash: "SHA-256",
        credentials: "include",
      }),
    );
    expect(content).toEqual({
      sha256: "deadbeef",
      downloadUrl: "blob:offscreen-url",
      offscreenRequestId: expect.any(String),
    });
  });

  test("resolveContent resolves null when the offscreen fetch fails", async () => {
    global.chrome.runtime.sendMessage = vi.fn(() => Promise.resolve({ error: "HTTP 500" }));
    await expect(resolveContent("https://x/a")).resolves.toBeNull();
  });

  test("resolveContent cancels before starting an offscreen fetch when already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("Canceled", "AbortError"));

    await expect(resolveContent("https://x/a", false, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(global.chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "OFFSCREEN_FETCH_CANCEL" }),
    );
    expect(global.chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "OFFSCREEN_FETCH" }),
    );
  });

  test("resolveContent rejects and releases a blob when cancellation races the response", async () => {
    let resolveFetch!: (value: unknown) => void;
    const fetchResponse = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    global.chrome.runtime.sendMessage = vi.fn((message) =>
      message.type === "OFFSCREEN_FETCH" ? fetchResponse : Promise.resolve({ canceled: true }),
    );
    const controller = new AbortController();
    const content = resolveContent("https://x/a", false, controller.signal, "request-race");
    await vi.waitFor(() =>
      expect(global.chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "OFFSCREEN_FETCH" }),
      ),
    );

    controller.abort(new DOMException("Canceled", "AbortError"));
    resolveFetch({ blobUrl: "blob:late-response", hash: "deadbeef" });

    await expect(content).rejects.toMatchObject({ name: "AbortError" });
    expect(global.chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: "OFFSCREEN_BLOB_RELEASE",
      requestId: "request-race",
    });
  });

  test("resolveContent tolerates a missing hash from a legacy offscreen response", async () => {
    global.chrome.runtime.sendMessage = vi.fn(() =>
      Promise.resolve({ blobUrl: "blob:offscreen-url" }),
    );
    const content = await resolveContent("https://x/a");
    expect(content).toEqual({
      sha256: "",
      downloadUrl: "blob:offscreen-url",
      offscreenRequestId: expect.any(String),
    });
  });

  test("extends Referer protection to an offscreen redirect target and retries", async () => {
    global.chrome.runtime.sendMessage = vi
      .fn()
      .mockResolvedValueOnce({
        error: "HTTP 403",
        status: 403,
        finalUrl: "https://s3.example/file",
      })
      .mockResolvedValueOnce({ blobUrl: "blob:offscreen-url", hash: "deadbeef" });
    const extend = vi.fn(async () => true);
    vi.spyOn(RefererRules, "withRequestReferer").mockImplementation(
      async (_url, _referer, operation) => operation({ extend }),
    );

    await expect(
      resolveContent(
        "https://cdn.example/file",
        false,
        undefined,
        "redirected-request",
        "https://gallery.example/view",
      ),
    ).resolves.toEqual({
      sha256: "deadbeef",
      downloadUrl: "blob:offscreen-url",
      offscreenRequestId: "redirected-request",
    });

    expect(extend).toHaveBeenCalledExactlyOnceWith("https://s3.example/file");
    // The retry reuses the requestId so cancellation stays wired to the live attempt.
    const requests = vi.mocked(global.chrome.runtime.sendMessage).mock.calls.map(([m]) => m);
    expect(requests).toEqual([
      expect.objectContaining({ requestId: "redirected-request" }),
      expect.objectContaining({ requestId: "redirected-request" }),
    ]);
  });

  test("does not retry a legacy offscreen failure without redirect detail", async () => {
    global.chrome.runtime.sendMessage = vi.fn(() => Promise.resolve({ error: "HTTP 403" }));
    const extend = vi.fn(async () => true);
    vi.spyOn(RefererRules, "withRequestReferer").mockImplementation(
      async (_url, _referer, operation) => operation({ extend }),
    );

    await expect(
      resolveContent(
        "https://cdn.example/file",
        false,
        undefined,
        "legacy-request",
        "https://gallery.example/view",
      ),
    ).resolves.toBeNull();

    expect(extend).not.toHaveBeenCalled();
    expect(global.chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  test("surfaces the failure when protection refuses the offscreen redirect target", async () => {
    global.chrome.runtime.sendMessage = vi.fn(() =>
      Promise.resolve({ error: "HTTP 403", status: 403, finalUrl: "https://s3.example/file" }),
    );
    const extend = vi.fn(async () => false);
    vi.spyOn(RefererRules, "withRequestReferer").mockImplementation(
      async (_url, _referer, operation) => operation({ extend }),
    );

    await expect(
      fetchUrlForDownload(
        "https://cdn.example/file",
        false,
        undefined,
        "refused-request",
        "https://gallery.example/view",
      ),
    ).rejects.toThrow("HTTP 403");

    expect(extend).toHaveBeenCalledExactlyOnceWith("https://s3.example/file");
    expect(global.chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  test("uses the direct fetch path with cancellation and Referer protection", async () => {
    URL.createObjectURL = vi.fn(() => "blob:direct");
    const controller = new AbortController();
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("content", { status: 200 }));
    const withReferer = vi
      .spyOn(RefererRules, "withRequestReferer")
      .mockImplementation(async (_url, _referer, operation) => operation());

    await expect(
      resolveContent(
        "https://x/direct",
        false,
        controller.signal,
        "direct-request",
        "https://x/page",
      ),
    ).resolves.toMatchObject({ downloadUrl: "blob:direct", ownedObjectUrl: "blob:direct" });
    expect(fetcher).toHaveBeenCalledWith(
      "https://x/direct",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(withReferer).toHaveBeenCalled();
  });

  test("returns null for a direct HTTP failure", async () => {
    URL.createObjectURL = vi.fn(() => "blob:unused");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("denied", { status: 403 }));

    await expect(resolveContent("https://x/denied")).resolves.toBeNull();
  });

  test("fetches a download directly as a data URL with Referer protection", async () => {
    (global.chrome as any).offscreen = undefined;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("download", { status: 200 }));
    const withReferer = vi
      .spyOn(RefererRules, "withRequestReferer")
      .mockImplementation(async (_url, _referer, operation) => operation());

    const controller = new AbortController();
    const content = await fetchUrlForDownload(
      "https://x/download",
      false,
      controller.signal,
      "download-request",
      "https://x/page",
    );

    expect(content.downloadUrl).toMatch(/^data:/);
    expect(content).not.toHaveProperty("ownedObjectUrl");
    expect(withReferer).toHaveBeenCalled();
  });

  test("fetches an offscreen download without an AbortSignal", async () => {
    global.chrome.runtime.sendMessage = vi.fn(() =>
      Promise.resolve({ blobUrl: "blob:offscreen-download" }),
    );

    await expect(
      fetchUrlForDownload("https://x/offscreen", false, undefined, "offscreen-download"),
    ).resolves.toEqual({
      sha256: "",
      downloadUrl: "blob:offscreen-download",
      offscreenRequestId: "offscreen-download",
    });
  });

  test("contains cancel failure while reporting an abort without a host reason", async () => {
    vi.spyOn(OffscreenClient, "cancel").mockRejectedValueOnce(new Error("cancel failed"));
    const signal = {
      aborted: true,
      reason: undefined,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;

    await expect(
      OffscreenClient.fetchContent("https://x/a", "omit", { signal, requestId: "no-reason" }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  test("contains release failure when an abort races an offscreen response", async () => {
    let abortReads = 0;
    const signal = {
      get aborted() {
        abortReads += 1;
        return abortReads >= 3;
      },
      reason: undefined,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    vi.spyOn(OffscreenClient, "release").mockRejectedValueOnce(new Error("release failed"));
    global.chrome.runtime.sendMessage = vi.fn(() =>
      Promise.resolve({ blobUrl: "blob:late-response" }),
    );

    await expect(
      OffscreenClient.fetchContent("https://x/a", "omit", { signal, requestId: "late" }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("onDeterminingFilename listener (Chrome)", () => {
  let listener: (
    item: {
      id?: number;
      byExtensionId?: string;
      filename: string;
      url?: string;
      finalUrl?: string;
      incognito?: boolean;
    },
    suggest: (suggestion?: { filename: string; conflictAction: string }) => void,
  ) => boolean;
  let sessionStore: Record<string, any>;
  // download.ts was split into download-plan.ts / download-disposition.ts /
  // download-execution.ts and the downloadRuntime singleton moved to
  // download-runtime-instance.ts (Phase 2.5); this describe block merges a
  // fresh import of each into one object so its many `freshDownload.X`
  // references don't need to track which file now owns which export.
  let freshDownload: typeof import("../../src/downloads/download.ts") &
    typeof import("../../src/downloads/download-plan.ts") &
    typeof import("../../src/downloads/download-disposition.ts") &
    typeof import("../../src/downloads/download-runtime-instance.ts");
  let freshOptions: typeof import("../../src/config/options-data.ts").options;
  let logAdd: ReturnType<typeof vi.fn<(message: string, data?: unknown) => unknown>>;

  beforeEach(async () => {
    vi.resetModules();
    sessionStore = {};
    logAdd = vi.fn<(message: string, data?: unknown) => unknown>();

    global.chrome = {
      downloads: {
        onDeterminingFilename: {
          addListener: vi.fn(),
        },
      },
    } as any;
    global.browser = {
      runtime: { id: "self-extension-id" },
      i18n: { getMessage: vi.fn((key: string) => key) },
      notifications: {
        create: vi.fn(() => Promise.resolve()),
        clear: vi.fn(() => Promise.resolve(true)),
      },
    } as any;

    // vi.resetModules() gives download.ts (below) a fresh module graph, so
    // options/SessionState must be re-imported here to get the SAME
    // instances that graph resolves to — the pre-reset top-level imports
    // above are a different, stale module instance after the reset.
    ({ options: freshOptions } = await import("../../src/config/options-data.ts"));
    Object.assign(freshOptions, { conflictAction: "uniquify" });

    const freshSessionState = await import("../../src/shared/session-state.ts");
    vi.spyOn(freshSessionState, "getSession").mockImplementation(
      (_storage: any, key: string | string[]) =>
        Promise.resolve(
          Object.fromEntries(
            (Array.isArray(key) ? key : [key]).map((entry) => [entry, sessionStore[entry]]),
          ),
        ),
    );
    vi.spyOn(freshSessionState, "setSession").mockImplementation(
      (_storage: any, obj: Record<string, any>) => {
        Object.assign(sessionStore, obj);
        return Promise.resolve();
      },
    );
    vi.spyOn(freshSessionState, "updateSession").mockImplementation(
      (_writes: any, _storage: any, key: string, fn: (v: any) => any) => {
        sessionStore[key] = fn(sessionStore[key]);
        return Promise.resolve();
      },
    );

    // Attach onDeterminingFilename against the fresh Chrome stub, then capture.
    const currentDownload = await import("../../src/downloads/download.ts");
    const currentPlan = await import("../../src/downloads/download-plan.ts");
    const currentDisposition = await import("../../src/downloads/download-disposition.ts");
    const currentRuntimeInstance = await import("../../src/downloads/download-runtime-instance.ts");
    const { configureDownloadPorts } = await import("../../src/downloads/ports.ts");
    configureDownloadPorts({
      runtime: { ready: Promise.resolve(), debug: false },
      history: {
        add: () => "history-id",
        patch: () => Promise.resolve(),
        patchStrict: () => Promise.resolve(),
        setDownloadId: () => Promise.resolve(),
        setStatus: () => Promise.resolve(),
        setStatusStrict: () => Promise.resolve(),
        entries: () => Promise.resolve([]),
        hasCompletedUrl: () => Promise.resolve(false),
        anchorStartTime: () => Promise.resolve(),
      },
      log: { add: logAdd },
      retry: currentDownload.retryViaFetch,
      sourceSidecar: () => Promise.resolve(),
    });
    freshDownload = {
      ...currentPlan,
      ...currentDisposition,
      ...currentRuntimeInstance,
      ...currentDownload,
    };
    // Register with deferred lookups instead of registerDownloadListener():
    // the production records capture module locals at build time, which a
    // later vi.spyOn on the namespace cannot reach.
    const { registerFilenameAndObjectUrlListeners } =
      await import("../../src/downloads/filename-listener.ts");
    const { BrowserDownloadRouting, routeBrowserDownload } =
      await import("../../src/downloads/browser-downloads.ts");
    const routedDownload = {
      getRoutingMatches: (state: any) => freshDownload.getRoutingMatches(state),
      resolveRenameTransform: (state: any) => freshDownload.resolveRenameTransform(state),
      finalizeFullPath: (state: any) => freshDownload.finalizeFullPath(state),
    };
    BrowserDownloadRouting.route = (item) => routeBrowserDownload(routedDownload, item);
    registerFilenameAndObjectUrlListeners({
      ...currentRuntimeInstance.downloadRuntime,
      retryViaFetch: (downloadId: number) => freshDownload.retryViaFetch(downloadId),
      ...routedDownload,
    });
    [[listener]] = (global.chrome.downloads.onDeterminingFilename.addListener as any).mock.calls;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("ignores downloads from other extensions", () => {
    const suggest = vi.fn();
    const returned = listener({ byExtensionId: "someone-else", filename: "x" }, suggest);
    expect(returned).toBe(false);
    expect(suggest).not.toHaveBeenCalled();
  });

  test("leaves ordinary browser downloads unchanged when global routing is disabled", async () => {
    freshOptions.routeBrowserDownloads = false;
    const suggest = vi.fn();

    expect(
      listener(
        {
          filename: "C:\\Downloads\\cat.jpg",
          url: "https://cdn.example/cat.jpg",
        },
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
  });

  test("routes matching ordinary browser downloads when enabled", async () => {
    freshOptions.routeBrowserDownloads = true;
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue("sorted/:filename:");
    vi.spyOn(freshDownload, "finalizeFullPath").mockReturnValue("sorted/cat.jpg");
    const suggest = vi.fn();

    expect(
      listener(
        {
          filename: "C:\\Downloads\\cat.jpg",
          url: "https://cdn.example/cat.jpg",
        },
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith({
        filename: "sorted/cat.jpg",
        conflictAction: "uniquify",
      }),
    );
  });

  test("routes on the referring tab's page details when enabled", async () => {
    freshOptions.routeBrowserDownloads = true;
    freshOptions.browserDownloadPageDetails = true;
    const referrer = "https://gallery.example/albums/cats";
    (global.browser as any).tabs = {
      query: vi.fn(async () => [{ url: referrer, title: "Cats", incognito: false }]),
    };
    const matches = vi
      .spyOn(freshDownload, "getRoutingMatches")
      .mockImplementation((state) =>
        state.info.currentTab?.title === "Cats" ? "cats/:filename:" : null,
      );
    vi.spyOn(freshDownload, "finalizeFullPath").mockReturnValue("cats/cat.jpg");
    const suggest = vi.fn();

    expect(
      listener(
        { filename: "cat.jpg", url: "https://cdn.example/cat.jpg", referrer } as any,
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith({
        filename: "cats/cat.jpg",
        conflictAction: "uniquify",
      }),
    );
    expect(matches.mock.calls[0]?.[0].info.pageUrl).toBe(referrer);
  });

  test("answers Chrome without page details when the tab query never settles", async () => {
    freshOptions.routeBrowserDownloads = true;
    freshOptions.browserDownloadPageDetails = true;
    (global.browser as any).tabs = { query: vi.fn(() => new Promise(() => {})) };
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue(null);
    const suggest = vi.fn();
    vi.useFakeTimers();
    try {
      expect(
        listener(
          {
            filename: "cat.jpg",
            url: "https://cdn.example/cat.jpg",
            referrer: "https://gallery.example/albums/cats",
          } as any,
          suggest,
        ),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(suggest).toHaveBeenCalledWith(undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  test("records that a rule applied so History can report the routing", async () => {
    freshOptions.routeBrowserDownloads = true;
    freshOptions.trackBrowserDownloads = true;
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue("sorted/:filename:");
    vi.spyOn(freshDownload, "finalizeFullPath").mockReturnValue("sorted/cat.jpg");
    const suggest = vi.fn();

    listener({ id: 91, filename: "cat.jpg", url: "https://cdn.example/cat.jpg" }, suggest);

    const { getTrackedDownload } = await import("../../src/downloads/expected-downloads.ts");
    await vi.waitFor(async () =>
      expect(await getTrackedDownload(91)).toMatchObject({ browserDownloadRouted: true }),
    );
  });

  test("leaves no record behind when routing runs without tracking", async () => {
    // Nothing clears a record that no History row and no handler owns.
    freshOptions.routeBrowserDownloads = true;
    freshOptions.trackBrowserDownloads = false;
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue("sorted/:filename:");
    vi.spyOn(freshDownload, "finalizeFullPath").mockReturnValue("sorted/cat.jpg");
    const suggest = vi.fn();

    listener({ id: 92, filename: "cat.jpg", url: "https://cdn.example/cat.jpg" }, suggest);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalled());

    const { getTrackedDownload } = await import("../../src/downloads/expected-downloads.ts");
    expect(await getTrackedDownload(92)).toBeNull();
  });

  test("marks a route for the Last used observer when History is off", async () => {
    freshOptions.routeBrowserDownloads = true;
    freshOptions.trackBrowserDownloads = false;
    freshOptions.browserDownloadsUpdateLastUsed = true;
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue("sorted/:filename:");
    vi.spyOn(freshDownload, "finalizeFullPath").mockReturnValue("sorted/cat.jpg");
    const suggest = vi.fn();

    listener({ id: 93, filename: "cat.jpg", url: "https://cdn.example/cat.jpg" }, suggest);

    const { getTrackedDownload } = await import("../../src/downloads/expected-downloads.ts");
    await vi.waitFor(async () =>
      expect(await getTrackedDownload(93)).toMatchObject({ browserDownloadRouted: true }),
    );
  });

  test("keeps Chrome naming when an enabled ordinary route does not match", async () => {
    freshOptions.routeBrowserDownloads = true;
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue(null);
    const suggest = vi.fn();

    listener({ filename: "cat.jpg", url: "https://cdn.example/cat.jpg" }, suggest);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith(undefined));
  });

  test("falls back to Chrome naming when ordinary routing rejects", async () => {
    freshOptions.routeBrowserDownloads = true;
    vi.spyOn(freshDownload, "getRoutingMatches").mockImplementation(() => {
      throw new Error("routing failed");
    });
    const suggest = vi.fn();

    expect(listener({ filename: "cat.jpg", url: "https://cdn.example/cat.jpg" }, suggest)).toBe(
      true,
    );
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
  });

  test("continues ordinary routing after failed startup initialization", async () => {
    const { configureDownloadPorts } = await import("../../src/downloads/ports.ts");
    configureDownloadPorts({
      runtime: { ready: Promise.reject(new Error("startup failed")), debug: false },
      history: {
        add: () => "history-id",
        patch: () => Promise.resolve(),
        patchStrict: () => Promise.resolve(),
        setDownloadId: () => Promise.resolve(),
        setStatus: () => Promise.resolve(),
        setStatusStrict: () => Promise.resolve(),
        entries: () => Promise.resolve([]),
        hasCompletedUrl: () => Promise.resolve(false),
        anchorStartTime: () => Promise.resolve(),
      },
      log: { add: vi.fn() },
      retry: freshDownload.retryViaFetch,
      sourceSidecar: () => Promise.resolve(),
    });
    freshOptions.routeBrowserDownloads = false;
    const suggest = vi.fn();

    listener({ filename: "cat.jpg", url: "https://cdn.example/cat.jpg" }, suggest);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
  });

  test("routes ordinary downloads without a startup promise", async () => {
    const { configureDownloadPorts } = await import("../../src/downloads/ports.ts");
    configureDownloadPorts({
      runtime: { debug: false },
      history: {
        add: () => "history-id",
        patch: () => Promise.resolve(),
        patchStrict: () => Promise.resolve(),
        setDownloadId: () => Promise.resolve(),
        setStatus: () => Promise.resolve(),
        setStatusStrict: () => Promise.resolve(),
        entries: () => Promise.resolve([]),
        hasCompletedUrl: () => Promise.resolve(false),
        anchorStartTime: () => Promise.resolve(),
      },
      log: { add: vi.fn() },
      retry: freshDownload.retryViaFetch,
      sourceSidecar: () => Promise.resolve(),
    });
    freshOptions.routeBrowserDownloads = false;
    const suggest = vi.fn();

    listener({ filename: "cat.jpg", url: "https://cdn.example/cat.jpg" }, suggest);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
  });

  test("leaves private ordinary browser downloads untouched", () => {
    freshOptions.routeBrowserDownloads = true;
    const route = vi.spyOn(freshDownload, "getRoutingMatches");
    const suggest = vi.fn();

    expect(
      listener(
        {
          incognito: true,
          filename: "C:\\Downloads\\private.jpg",
          url: "https://private.example/private.jpg",
        },
        suggest,
      ),
    ).toBe(false);

    expect(route).not.toHaveBeenCalled();
    expect(suggest).toHaveBeenCalledWith();
  });

  test("recovers the persisted filename after a service worker restart", async () => {
    // Module-fresh download.js has empty globalChromeState (no .path),
    // simulating a service worker that restarted mid-download. The filename map
    // is keyed by the download URL so overlapping downloads don't clobber it.
    sessionStore.siFinalFilenames = {
      version: 1,
      names: { "https://x/recover.png": "route/recovered.txt" },
    };

    const suggest = vi.fn();
    const returned = listener(
      {
        id: 17,
        byExtensionId: "self-extension-id",
        filename: "original.txt",
        url: "https://x/recover.png",
      },
      suggest,
    );

    // Chrome requires a synchronous `return true` for async suggest()
    expect(returned).toBe(true);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalled());

    expect(suggest).toHaveBeenCalledWith({
      filename: "route/recovered.txt",
      conflictAction: "uniquify",
    });
  });

  test("keeps a private download's recovered filename out of session storage", async () => {
    // With private persistence left at its default, the restart above leaves
    // no retained record. downloadItem.incognito is the surviving evidence,
    // and storage.session is restart state, which isolated activity stays out
    // of.
    sessionStore.siFinalFilenames = {
      version: 1,
      names: { "https://x/private.png": "route/recovered.txt" },
    };

    const suggest = vi.fn();
    listener(
      {
        id: 21,
        byExtensionId: "self-extension-id",
        filename: "original.txt",
        url: "https://x/private.png",
        incognito: true,
      },
      suggest,
    );

    await vi.waitFor(() => expect(suggest).toHaveBeenCalled());
    // The private download is still routed; only the persisted record is denied.
    expect(suggest).toHaveBeenCalledWith({
      filename: "route/recovered.txt",
      conflictAction: "uniquify",
    });
    expect(sessionStore.siDownloads?.[21]).toBeUndefined();
  });

  test("keeps a persisted private marker when Chrome recovery looks public", async () => {
    const { downloadsState } = await import("../../src/downloads/download-state-instances.ts");
    downloadsState.records.set(22, {
      historyEntryId: "h-private",
      privateContext: true,
      adopted: true,
    });
    sessionStore.siDownloads = {
      22: { historyEntryId: "h-private", privateContext: true, adopted: true },
    };
    sessionStore.siFinalFilenames = {
      version: 1,
      names: { "https://x/private-public-shaped.png": "route/private.txt" },
    };

    const suggest = vi.fn();
    listener(
      {
        id: 22,
        byExtensionId: "self-extension-id",
        filename: "original.txt",
        url: "https://x/private-public-shaped.png",
        incognito: false,
      },
      suggest,
    );

    await vi.waitFor(() => expect(suggest).toHaveBeenCalled());
    expect(downloadsState.records.get(22)?.privateContext).toBe(true);
    expect(sessionStore.siDownloads[22]?.privateContext).toBe(true);
  });

  test("still suggests a retry filename when persisted cleanup fails", async () => {
    const sessionState = await import("../../src/shared/session-state.ts");
    vi.mocked(sessionState.updateSession).mockRejectedValueOnce(new Error("storage failed"));
    const url = "blob:retry-cleanup-failure";
    freshDownload.downloadRuntime.pendingRetryFilenames.set(url, "route/retried.txt");
    const suggest = vi.fn();

    expect(
      listener({ byExtensionId: "self-extension-id", filename: "download", url }, suggest),
    ).toBe(false);
    expect(suggest).toHaveBeenCalledWith({
      filename: "route/retried.txt",
      conflictAction: "uniquify",
    });
    await vi.waitFor(() => expect(sessionState.updateSession).toHaveBeenCalled());
  });

  test("an in-memory retry consumes its persisted filename only when Chrome asks", async () => {
    const url = "blob:retry-url";
    freshDownload.downloadRuntime.pendingRetryFilenames.set(url, "route/retried.txt");
    sessionStore.siFinalFilenames = { version: 1, names: { [url]: "route/retried.txt" } };
    const suggest = vi.fn();

    expect(
      listener({ byExtensionId: "self-extension-id", filename: "download", url }, suggest),
    ).toBe(false);
    expect(suggest).toHaveBeenCalledWith({
      filename: "route/retried.txt",
      conflictAction: "uniquify",
    });
    await vi.waitFor(() =>
      expect(sessionStore.siFinalFilenames).toEqual({ version: 1, names: {} }),
    );
  });

  test("recovers same-URL persisted filenames in request order", async () => {
    sessionStore.siFinalFilenames = {
      version: 1,
      names: { "https://x/same.png": ["first/a.png", "second/b.png"] },
    };

    const first = vi.fn();
    expect(
      listener(
        { byExtensionId: "self-extension-id", filename: "original", url: "https://x/same.png" },
        first,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(first).toHaveBeenCalled());
    expect(first).toHaveBeenCalledWith({
      filename: "first/a.png",
      conflictAction: "uniquify",
    });
    expect(sessionStore.siFinalFilenames).toEqual({
      version: 1,
      names: { "https://x/same.png": "second/b.png" },
    });

    const second = vi.fn();
    listener(
      { byExtensionId: "self-extension-id", filename: "original", url: "https://x/same.png" },
      second,
    );
    await vi.waitFor(() => expect(second).toHaveBeenCalled());
    expect(second).toHaveBeenCalledWith({
      filename: "second/b.png",
      conflictAction: "uniquify",
    });
    expect(sessionStore.siFinalFilenames).toEqual({ version: 1, names: {} });
  });

  test("falls back to default naming when nothing was persisted", async () => {
    const suggest = vi.fn();
    const returned = listener(
      { byExtensionId: "self-extension-id", filename: "original.txt" },
      suggest,
    );

    expect(returned).toBe(true);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalled());
    expect(suggest).toHaveBeenCalledWith();
  });

  test("passes Save In's failure Save As prompt through when unmatched saves are skipped", async () => {
    freshOptions.routeSkipUnmatched = true;
    const { allowUnroutedDownload } = await import("../../src/downloads/expected-downloads.ts");
    allowUnroutedDownload("https://x/failed.png");
    const suggest = vi.fn();

    const returned = listener(
      {
        id: 5,
        byExtensionId: "self-extension-id",
        filename: "failed.png",
        url: "https://x/failed.png",
      },
      suggest,
    );

    // Answered synchronously, so the route-miss cancellation never runs.
    expect(returned).toBe(false);
    expect(suggest).toHaveBeenCalledWith();
    expect(global.browser.notifications.create).not.toHaveBeenCalled();
    // The mark is single-use: a later same-URL save is judged normally.
    expect(
      listener(
        {
          id: 6,
          byExtensionId: "self-extension-id",
          filename: "failed.png",
          url: "https://x/failed.png",
        },
        vi.fn(),
      ),
    ).toBe(true);
  });

  test("falls back to default naming for malformed persisted filename maps", async () => {
    sessionStore.siFinalFilenames = {
      version: 1,
      names: { "https://x/recover.png": [{ filename: "not-a-string" }] },
    };
    const suggest = vi.fn();

    expect(
      listener(
        {
          byExtensionId: "self-extension-id",
          filename: "original.txt",
          url: "https://x/recover.png",
        },
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
    expect(suggest).toHaveBeenCalledTimes(1);
  });

  test("falls back to default naming when session recovery rejects", async () => {
    const sessionState = await import("../../src/shared/session-state.ts");
    vi.mocked(sessionState.getSession).mockRejectedValueOnce(new Error("storage unavailable"));
    const suggest = vi.fn();

    expect(
      listener({ byExtensionId: "self-extension-id", filename: "original.txt" }, suggest),
    ).toBe(true);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
    expect(suggest).toHaveBeenCalledTimes(1);
  });

  test("falls back to default naming when actual-filename resolution rejects", async () => {
    freshOptions.filenamePatterns = [{}] as any;
    const state = {
      path: { raw: ":filename:", finalize: () => "old.txt", toString: () => "old.txt" },
      scratch: { pathTemplateRaw: ":filename:", routeTabAction: "close" },
      info: { url: "https://x/file", filename: "old.txt" },
    } as any;
    freshDownload.downloadRuntime.rememberPendingState(state);
    const variable = await import("../../src/routing/variable.ts");
    vi.spyOn(variable, "applyVariables").mockRejectedValueOnce(new Error("variable failed"));
    const suggest = vi.fn();

    expect(
      listener(
        {
          byExtensionId: "self-extension-id",
          filename: "server.txt",
          url: "https://x/file",
        },
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
    expect(suggest).toHaveBeenCalledTimes(1);
    expect(state.scratch.routeTabAction).toBeUndefined();
  });

  test("rejects a deferred route when actual-filename resolution rejects", async () => {
    freshOptions.filenamePatterns = [{}] as any;
    freshOptions.notifyOnFailure = false;
    const state = {
      path: { raw: ":filename:", finalize: () => "old.txt", toString: () => "old.txt" },
      scratch: { pathTemplateRaw: ":filename:", deferredRouteRequirement: true },
      info: { url: "https://x/deferred", filename: "old.txt" },
    } as any;
    freshDownload.downloadRuntime.rememberPendingState(state);
    const variable = await import("../../src/routing/variable.ts");
    vi.spyOn(variable, "applyVariables").mockRejectedValueOnce(new Error("variable failed"));
    const suggest = vi.fn();

    expect(
      listener(
        {
          byExtensionId: "self-extension-id",
          filename: "server.txt",
          url: "https://x/deferred",
        },
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
  });

  test("resolves a changed filename without a persisted path template", async () => {
    freshOptions.filenamePatterns = [[]] as any;
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue(null);
    const state = {
      path: { finalize: () => "old.txt", toString: () => "old.txt" },
      scratch: {},
      info: { url: "https://x/no-template", filename: "old.txt" },
    } as any;
    freshDownload.downloadRuntime.rememberPendingState(state);
    vi.spyOn(freshDownload, "finalizeFullPath").mockReturnValue("server.txt");
    const suggest = vi.fn();

    listener(
      {
        byExtensionId: "self-extension-id",
        filename: "server.txt",
        url: "https://x/no-template",
      },
      suggest,
    );
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith({
        filename: "server.txt",
        conflictAction: "uniquify",
      }),
    );
  });

  test.each(["path", "route"] as const)(
    "refreshes :actualfileext: in a %s template without routing rules",
    async (templateOwner) => {
      const { Path } = await import("../../src/routing/path.ts");
      freshOptions.filenamePatterns = [];
      const state: DownloadPipelineState = {
        path: new Path(templateOwner === "path" ? "downloads/txt" : "downloads"),
        ...(templateOwner === "route" ? { route: new Path("routed/txt/saved.bin") } : {}),
        scratch:
          templateOwner === "path"
            ? { pathTemplateRaw: "downloads/:actualfileext:" }
            : { routeTemplateRaw: "routed/:actualfileext:/saved.bin" },
        info: { url: "https://x/original.txt", filename: "original.txt" },
      };
      freshDownload.downloadRuntime.rememberPendingState(state);
      const suggest = vi.fn();

      expect(
        listener(
          {
            byExtensionId: "self-extension-id",
            filename: "server.jpg",
            url: "https://x/original.txt",
          },
          suggest,
        ),
      ).toBe(true);
      await vi.waitFor(() =>
        expect(suggest).toHaveBeenCalledWith({
          filename:
            templateOwner === "path"
              ? "downloads/jpg/server.jpg"
              : "downloads/routed/jpg/saved.bin",
          conflictAction: "uniquify",
        }),
      );
    },
  );

  // Chrome resolves the name itself, from Content-Disposition or the last
  // address of a redirect, after the silent download has started.
  describe("a browser-resolved program name for a media save", () => {
    const pending = (info: Record<string, unknown>, scratch: Record<string, unknown> = {}) => {
      const state = {
        path: { finalize: () => "downloads", toString: () => "downloads" },
        scratch: { browserFilenameResolution: true, ...scratch },
        info: { url: "https://x/cat.jpg", filename: "cat.jpg", ...info },
      } as any;
      freshDownload.downloadRuntime.rememberPendingState(state);
      return state;
    };
    const resolve = (filename: string) => {
      const suggest = vi.fn();
      const asynchronous = listener(
        { byExtensionId: "self-extension-id", filename, url: "https://x/cat.jpg" },
        suggest,
      );
      return { suggest, asynchronous };
    };
    const refusals = () =>
      logAdd.mock.calls.filter(
        ([message]) =>
          message === "server file name not used for a media save: executable extension",
      );

    test.each([
      ["a media click", { context: "MEDIA", mediaType: "image" }],
      ["an automatic save", { context: "AUTO", sourceKind: "image" }],
      ["a click-to-save on audio", { context: "CLICK", mediaType: "audio" }],
    ])("%s is suggested the name its address gave it", async (_label, declared) => {
      const state = pending(declared);

      const { suggest, asynchronous } = resolve("cat.jpg.exe");

      // Answered within the event, so no asynchronous suggestion is promised.
      expect(asynchronous).toBe(false);
      expect(suggest).toHaveBeenCalledExactlyOnceWith({
        filename: "downloads/cat.jpg",
        conflictAction: "uniquify",
      });
      expect(state.info.filename).toBe("cat.jpg");
      expect(state.info.resolvedFilename).toBeUndefined();
      expect(refusals()).toEqual([
        [
          "server file name not used for a media save: executable extension",
          { refused: "cat.jpg.exe" },
        ],
      ]);
    });

    test("the page's suggested name is preferred to the address when the browser's is refused", () => {
      pending({ context: "MEDIA", mediaType: "image", suggestedFilename: "page-title.jpg" });

      const { suggest } = resolve("payload.scr");

      expect(suggest).toHaveBeenCalledExactlyOnceWith({
        filename: "downloads/page-title.jpg",
        conflictAction: "uniquify",
      });
    });

    test("a private media save logs its refusal as private", async () => {
      pending({ context: "MEDIA", mediaType: "image", currentTab: { incognito: true } });

      resolve("cat.jpg.exe");

      expect(logAdd).toHaveBeenCalledWith(
        "server file name not used for a media save: executable extension",
        { refused: "cat.jpg.exe" },
        { privateContext: true },
      );
    });

    test("a harmless browser-resolved name is still adopted for media", async () => {
      const state = pending({ context: "MEDIA", mediaType: "image" });

      const { suggest } = resolve("holiday.png");

      expect(suggest).toHaveBeenCalledExactlyOnceWith({
        filename: "downloads/holiday.png",
        conflictAction: "uniquify",
      });
      expect(state.info.resolvedFilename).toBe("holiday.png");
      expect(refusals()).toEqual([]);
    });

    test.each([
      ["a link save", { context: "LINK" }],
      ["a page save", { context: "PAGE" }],
    ])("%s still takes the installer's name", async (_label, declared) => {
      pending(declared);

      const { suggest } = resolve("setup.exe");

      expect(suggest).toHaveBeenCalledExactlyOnceWith({
        filename: "downloads/setup.exe",
        conflictAction: "uniquify",
      });
      expect(refusals()).toEqual([]);
    });

    test("a name Save In passed to the browser itself is not treated as the server's", async () => {
      const state = pending(
        {
          context: "MEDIA",
          mediaType: "image",
          filename: "kept.exe",
          resolvedFilename: "kept.exe",
        },
        { browserFilenameResolution: false },
      );

      resolve("kept.exe");

      expect(state.info.resolvedFilename).toBe("kept.exe");
      expect(refusals()).toEqual([]);
    });

    test("a route recovered after a worker restart refuses the name as well", async () => {
      const url = "https://x/cat.jpg";
      sessionStore.siDeferredRoutes = {
        [url]: {
          version: 1,
          id: "recovery-media",
          state: { info: { url, filename: "cat.jpg", context: "MEDIA", mediaType: "image" } },
          routeTemplateRaw: "routed/:filename:",
        },
      };
      const suggest = vi.fn();

      listener({ byExtensionId: "self-extension-id", filename: "cat.jpg.exe", url }, suggest);

      await vi.waitFor(() =>
        expect(suggest).toHaveBeenCalledWith({
          filename: "routed/cat.jpg",
          conflictAction: "uniquify",
        }),
      );
      expect(refusals()).toHaveLength(1);
    });
  });

  test("a converted copy recovered after a worker restart keeps its own name", async () => {
    const url = "blob:chrome-extension://self-extension-id/39d6bba3-406d-434f-99ef-e06d4e99fa63";
    sessionStore.siDeferredRoutes = {
      [url]: {
        version: 1,
        id: "recovery-converted",
        state: { info: { url: "https://x/photo.webp", filename: "photo.webp" } },
        routeTemplateRaw: "gallery/:filename:",
        convertedExtension: "png",
      },
    };
    const suggest = vi.fn();

    listener(
      {
        byExtensionId: "self-extension-id",
        filename: "39d6bba3-406d-434f-99ef-e06d4e99fa63.png",
        url,
      },
      suggest,
    );

    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith({
        filename: "gallery/photo.png",
        conflictAction: "uniquify",
      }),
    );
  });

  // Measured on Chrome 150 with a Referer-protected pixiv image: the fetched
  // blob: copy reached onDeterminingFilename named after the blob's UUID, and a
  // :filename: route saved it as "<hash>-<uuid>.jpeg".
  test("a fetched blob copy keeps its own name, not the blob's address", async () => {
    const { Path } = await import("../../src/routing/path.ts");
    freshOptions.filenamePatterns = [[{ name: "sourcedomain", value: "x" }]] as any;
    const blobUrl =
      "blob:chrome-extension://self-extension-id/39d6bba3-406d-434f-99ef-e06d4e99fa63";
    const state: DownloadPipelineState = {
      path: new Path("downloads"),
      route: new Path("pixiv/151846258_p0.jpg"),
      scratch: { browserFilenameResolution: false, routeTemplateRaw: "pixiv/:filename:" },
      info: {
        url: "https://i.pximg.net/151846258_p0.jpg",
        filename: "151846258_p0.jpg",
        // A page suggestion must not replace the name the plan matched on.
        suggestedFilename: "Page title",
        resolvedFilename: "151846258_p0.jpg",
      },
    };
    freshDownload.downloadRuntime.launchPendingState(state, blobUrl);
    const suggest = vi.fn();

    listener(
      {
        byExtensionId: "self-extension-id",
        filename: "39d6bba3-406d-434f-99ef-e06d4e99fa63.jpeg",
        url: blobUrl,
      },
      suggest,
    );

    await vi.waitFor(() => expect(suggest).toHaveBeenCalled());
    expect(suggest.mock.calls[0]?.[0]?.filename).toBe("downloads/pixiv/151846258_p0.jpg");
    expect(state.info.filename).toBe("151846258_p0.jpg");
    expect(state.info.resolvedFilename).toBe("151846258_p0.jpg");
  });

  test("keeps the pending filename when Chrome supplies no replacement", () => {
    const state = {
      path: { finalize: () => "old.txt", toString: () => "old.txt" },
      scratch: { browserFilenameResolution: false },
      info: { url: "https://x/no-replacement", filename: "old.txt" },
    } as any;
    freshDownload.downloadRuntime.rememberPendingState(state);
    vi.spyOn(freshDownload, "finalizeFullPath").mockReturnValue("old.txt");
    const suggest = vi.fn();

    expect(
      listener(
        {
          byExtensionId: "self-extension-id",
          filename: "",
          url: "https://x/no-replacement",
        },
        suggest,
      ),
    ).toBe(false);
    expect(state.info.filename).toBe("old.txt");
  });

  test("contains deferred recovery and cleanup failures", async () => {
    const url = "https://x/deferred-recovery";
    sessionStore.siDeferredRoutes = {
      [url]: {
        version: 1,
        id: "recovery-1",
        state: { info: { url, filename: "old.txt" } },
        mimeExtension: "pdf",
      },
    };
    const variable = await import("../../src/routing/variable.ts");
    vi.spyOn(variable, "applyVariables").mockRejectedValueOnce(new Error("recovery failed"));
    const sessionState = await import("../../src/shared/session-state.ts");
    vi.mocked(sessionState.updateSession).mockRejectedValue(new Error("cleanup failed"));
    const suggest = vi.fn();

    listener({ byExtensionId: "self-extension-id", filename: "server.txt", url }, suggest);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
  });

  test("recovers a deferred route from only its final URL and empty legacy state", async () => {
    const requestedUrl = "https://x/requested";
    const finalUrl = "https://x/final";
    sessionStore.siDeferredRoutes = {
      [finalUrl]: {
        version: 1,
        id: "recovery-final-url",
        state: { info: {} },
        renameTemplate: { find: "recovered", flags: "", replacement: "renamed" },
        convertedExtension: "png",
      },
    };
    freshOptions.filenamePatterns = [[{ name: "actualfileext" }]] as any;
    const variable = await import("../../src/routing/variable.ts");
    vi.spyOn(variable, "resolveMime").mockResolvedValue("application/x-unknown");
    vi.spyOn(variable, "mimeToExtension").mockReturnValue("");
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue("route/:filename:");
    vi.spyOn(freshDownload, "finalizeFullPath").mockReturnValue("route/recovered");
    const { configureDownloadPorts } = await import("../../src/downloads/ports.ts");
    configureDownloadPorts({
      runtime: { ready: Promise.reject(new Error("startup failed")), debug: false },
      history: {
        add: () => "history-id",
        patch: () => Promise.resolve(),
        patchStrict: () => Promise.resolve(),
        setDownloadId: () => Promise.resolve(),
        setStatus: () => Promise.resolve(),
        setStatusStrict: () => Promise.resolve(),
        entries: () => Promise.resolve([]),
        hasCompletedUrl: () => Promise.resolve(false),
        anchorStartTime: () => Promise.resolve(),
      },
      log: { add: vi.fn() },
      retry: freshDownload.retryViaFetch,
      sourceSidecar: () => Promise.resolve(),
    });
    const suggest = vi.fn();

    listener(
      {
        byExtensionId: "self-extension-id",
        filename: "",
        url: requestedUrl,
        finalUrl,
      },
      suggest,
    );
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith({
        filename: "route/recovered",
        conflictAction: "uniquify",
      }),
    );
    expect(sessionStore.siDeferredRoutes).toEqual({});
    // The persisted rename transform survives the recovery record round-trip
    // and is re-expanded before the final path settles.
    const finalized = vi.mocked(freshDownload.finalizeFullPath).mock.calls[0]![0]!;
    // So does a finished image conversion: the bytes are already PNG.
    expect(finalized.scratch?.convertedExtension).toBe("png");
    expect(finalized.scratch?.renameTemplate).toEqual({
      find: "recovered",
      flags: "",
      replacement: "renamed",
    });
    expect(finalized.scratch?.renameResolved).toEqual({
      find: "recovered",
      flags: "",
      replacement: "renamed",
    });
  });

  test("notifies for an unrecoverable legacy deferred route without a source URL", async () => {
    const url = "https://x/unrecoverable";
    sessionStore.siDeferredRoutes = {
      [url]: { version: 1, id: "recovery-no-url", state: { info: {} } },
    };
    freshOptions.notifyOnFailure = true;
    vi.spyOn(freshDownload, "getRoutingMatches").mockReturnValue(null);
    const suggest = vi.fn();

    listener({ byExtensionId: "self-extension-id", filename: "", url }, suggest);
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledWith());
  });

  test("uses a tracked final URL when the requested URL has no pending state", () => {
    const state = {
      path: { finalize: () => "final.txt", toString: () => "final.txt" },
      scratch: {},
      info: { url: "https://x/final-pending", filename: "final.txt" },
    } as any;
    freshDownload.downloadRuntime.rememberPendingState(state);
    const suggest = vi.fn();

    listener(
      {
        byExtensionId: "self-extension-id",
        filename: "final.txt",
        url: "https://x/request-pending",
        finalUrl: "https://x/final-pending",
      },
      suggest,
    );
    expect(freshDownload.downloadRuntime.pendingStates.has("https://x/final-pending")).toBe(false);
  });

  test("does not register Chrome filename handling when the capability is absent", async () => {
    vi.resetModules();
    const onChanged = { addListener: vi.fn() };
    global.chrome = { downloads: {} } as any;
    global.browser = {
      runtime: { id: "self-extension-id", getBrowserInfo: () => Promise.resolve({ version: "1" }) },
      downloads: { onChanged },
    } as any;
    const detector = await import("../../src/platform/chrome-detector.ts");
    detector.setCurrentBrowser("FIREFOX");
    const { registerFilenameAndObjectUrlListeners } =
      await import("../../src/downloads/filename-listener.ts");
    registerFilenameAndObjectUrlListeners({
      ...freshDownload.downloadRuntime,
      retryViaFetch: freshDownload.retryViaFetch,
      getRoutingMatches: freshDownload.getRoutingMatches,
      resolveRenameTransform: freshDownload.resolveRenameTransform,
      finalizeFullPath: freshDownload.finalizeFullPath,
    });

    expect(onChanged.addListener).toHaveBeenCalledOnce();
  });

  test("consuming a URL queue does not delete a distinct final-URL queue", () => {
    const makeState = (url: string, filename: string) =>
      ({
        path: { finalize: () => "dir", toString: () => "dir" },
        scratch: {},
        info: { url, filename },
      }) as any;
    const requested = makeState("https://x/request", "request.txt");
    const redirected = makeState("https://x/final", "final.txt");
    freshDownload.downloadRuntime.rememberPendingState(requested);
    freshDownload.downloadRuntime.rememberPendingState(redirected);

    listener(
      {
        byExtensionId: "self-extension-id",
        filename: "server.txt",
        url: "https://x/request",
        finalUrl: "https://x/final",
      } as any,
      vi.fn(),
    );

    expect(freshDownload.downloadRuntime.pendingStates.get("https://x/final")).toEqual([
      redirected,
    ]);
  });
});
