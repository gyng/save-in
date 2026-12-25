// Focused execution coverage extracted from the pipeline suite.
import { resolveObjectURL } from "node:buffer";
import { DOWNLOAD_TYPES } from "../../src/shared/constants.ts";
import {
  backgroundRuntime,
  ActiveTransfers,
  capturedDownloadChangedListener,
  capturedListener,
  Download,
  downloaded,
  downloadState,
  extensionSessionStorage,
  hostBrowser,
  Log,
  makeState,
  Notifier,
  OffscreenClient,
  options,
  Path,
  router,
  routingRule,
  SaveHistory,
  SessionState,
  sessionStore,
  setCurrentBrowser,
  Variable,
} from "./download-flow.fixture.ts";
import { discardRoutingResolution } from "../../src/downloads/routing-resolution.ts";
import { installHostProperty, webExtensionEvent } from "../support/webextension-host.fixture.ts";

// A content script that owns one blob and answers the page-blob port protocol.
const servePageOwnedBlob = (bytes: Uint8Array, mime: string) => {
  const reads = vi.fn();
  installHostProperty(
    global.browser.tabs,
    "connect",
    vi.fn(() => {
      const onMessage = webExtensionEvent<[unknown]>();
      let offset = 0;
      return {
        onMessage,
        onDisconnect: webExtensionEvent(),
        disconnect: vi.fn(),
        postMessage: vi.fn((message: { type: string }) =>
          queueMicrotask(() => {
            if (message.type === "open") {
              onMessage.emit({ type: "metadata", size: bytes.length, mime });
              return;
            }
            reads();
            if (offset === bytes.length) {
              onMessage.emit({ type: "done" });
              return;
            }
            const chunk = bytes.subarray(offset, offset + 1024);
            offset += chunk.length;
            onMessage.emit({ type: "chunk", data: btoa(String.fromCharCode(...chunk)) });
          }),
        ),
      };
    }),
  );
  return reads;
};

const startFilenameResolvedLaunch = async (state: ReturnType<typeof makeState>) => {
  const launch = Download.renameAndDownload(state);
  await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());
  return { launch };
};

describe("renameAndDownload: terminal exclusion", () => {
  test("skips normally and reports the configured rule outcome", async () => {
    options.filenamePatterns = [routingRule()];
    options.notifyOnRuleMatch = true;
    vi.mocked(router.matchRulesDetailed).mockReturnValue({
      outcome: "exclude",
      rule: options.filenamePatterns[0]!,
      destination: null,
      fetch: null,
      rename: null,
      tabAction: null,
    });
    const state = makeState({ info: { url: "https://cdn.example/tracker.gif" } });

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "skipped" });

    expect(global.browser.downloads.download).not.toHaveBeenCalled();
    expect(SaveHistory.setHistoryStatus).not.toHaveBeenCalledWith(
      expect.anything(),
      "RULE_NO_MATCH",
      expect.anything(),
    );
    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "routeActionExcluded",
      "notificationRuleExcludedMessage",
      false,
      Notifier.EXTENSION_NOTIFICATION_STREAMS.ROUTE_MATCH,
      { privateContext: false },
    );
  });

  test("does not identify an excluded private item in its notification", async () => {
    options.filenamePatterns = [routingRule()];
    options.notifyOnRuleMatch = true;
    vi.mocked(router.matchRulesDetailed).mockReturnValue({
      outcome: "exclude",
      rule: options.filenamePatterns[0]!,
      destination: null,
      fetch: null,
      rename: null,
      tabAction: null,
    });
    const state = makeState({
      info: {
        currentTab: { incognito: true },
        url: "https://private.example/secret.png",
      },
    });

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "skipped" });

    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "routeActionExcluded",
      "notificationPrivateRuleExcludedMessage",
      false,
      Notifier.EXTENSION_NOTIFICATION_STREAMS.ROUTE_MATCH,
      { privateContext: true },
    );
    expect(Notifier.createExtensionNotification).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("private.example"),
      expect.anything(),
      expect.anything(),
    );
  });

  test("does not misreport a quiet exclusion as a routing failure", async () => {
    options.filenamePatterns = [routingRule()];
    options.notifyOnRuleMatch = false;
    options.notifyOnFailure = true;
    options.routeSkipUnmatched = true;
    vi.mocked(router.matchRulesDetailed).mockReturnValue({
      outcome: "exclude",
      rule: options.filenamePatterns[0]!,
      destination: null,
      fetch: null,
      rename: null,
      tabAction: null,
    });

    await expect(Download.renameAndDownload(makeState())).resolves.toEqual({ status: "skipped" });

    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();
  });
});

describe("renameAndDownload: page-owned blobs", () => {
  const pageBlobState = () =>
    makeState({ info: { url: "blob:https://page.example/uuid", currentTab: { id: 4 } } });

  test("an excluded page blob transfers no bytes and leaves no History row", async () => {
    const reads = servePageOwnedBlob(new Uint8Array(4096), "image/png");
    options.filenamePatterns = [routingRule()];
    vi.mocked(router.matchRulesDetailed).mockReturnValue({
      outcome: "exclude",
      rule: options.filenamePatterns[0]!,
      destination: null,
      fetch: null,
      rename: null,
      tabAction: null,
    });

    await expect(Download.renameAndDownload(pageBlobState())).resolves.toEqual({
      status: "skipped",
    });

    expect(reads).not.toHaveBeenCalled();
    expect(SaveHistory.addHistoryEntry).not.toHaveBeenCalled();
    expect(downloaded).not.toHaveBeenCalled();
    expect(ActiveTransfers.cancelActiveTransfer("h-test")).toBe(false);
  });

  test("a matched page blob is transferred after routing and downloaded as a local copy", async () => {
    const bytes = Uint8Array.from({ length: 3000 }, (_, i) => i % 13);
    const reads = servePageOwnedBlob(bytes, "image/png");

    await Download.renameAndDownload(pageBlobState());

    expect(reads).toHaveBeenCalledTimes(4);
    const [[request]] = vi.mocked(global.browser.downloads.download).mock.calls as any;
    expect(request.url).toMatch(/^blob:nodedata:/);
    const saved = resolveObjectURL(request.url);
    expect(saved?.type).toBe("image/png");
    expect(new Uint8Array(await saved!.arrayBuffer())).toEqual(bytes);
    expect(request.filename).toBe("downloads/uuid.png");
  });
});

describe("renameAndDownload: browserDownload", () => {
  test("passes Firefox private context without a conflicting cookie store", async () => {
    setCurrentBrowser("FIREFOX");
    const state = makeState({
      info: { currentTab: { incognito: true, cookieStoreId: "firefox-private" } },
    });

    await Download.renameAndDownload(state);

    expect(global.browser.downloads.download).toHaveBeenCalledWith(
      expect.objectContaining({
        url: state.info.url,
        incognito: true,
      }),
    );
    const [downloadOptions] = vi.mocked(global.browser.downloads.download).mock.calls[0]!;
    expect(downloadOptions).not.toHaveProperty("cookieStoreId");
  });

  test("persists session state, downloads, and tracks the result", async () => {
    setCurrentBrowser("CHROME");
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(555));

    const state = makeState();
    await Download.renameAndDownload(state);

    // pending counter + per-URL filename map are updated (see the session-
    // restart recovery tests for the values)
    expect(SessionState.updateSession).toHaveBeenCalledWith(
      expect.anything(),
      extensionSessionStorage,
      "siPendingDownloads",
      expect.any(Function),
    );
    expect(SessionState.updateSession).toHaveBeenCalledWith(
      expect.anything(),
      extensionSessionStorage,
      "siFinalFilenames",
      expect.any(Function),
    );
    expect(global.browser.downloads.download).toHaveBeenCalledWith({
      url: state.info.url,
      saveAs: false,
      conflictAction: "uniquify",
    });
    // download.js adopts its own download (the record is what the notifier
    // watches for a completion toast)
    expect(downloadState.records.get(555)).toMatchObject({ adopted: true });
    // incremented then cleared -> back to 0, and the filename key removed
    await vi.waitFor(() => expect(sessionStore.siPendingDownloads).toBe(0));
    expect(sessionStore.siFinalFilenames).toEqual({ version: 1, names: {} });
  });

  test("does not persist a data payload as a filename-map key or download-record URL", async () => {
    setCurrentBrowser("CHROME");
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(556));
    const url = `data:image/png;base64,${"A".repeat(4000)}`;
    const state = makeState({ info: { url } });
    const plan = Download.createDownloadPlan(state);

    await Download.executeBrowserDownload(plan, { url, source: "direct" });

    expect(SessionState.updateSession).not.toHaveBeenCalledWith(
      expect.anything(),
      extensionSessionStorage,
      "siFinalFilenames",
      expect.any(Function),
    );
    expect([...downloadState.records.entries()]).toContainEqual([
      556,
      expect.not.objectContaining({ url }),
    ]);
    expect(downloadState.records.get(556)).toMatchObject({ adopted: true });
    expect(sessionStore.siDownloads[556]).toMatchObject({ adopted: true });
    expect(sessionStore.siDownloads[556]).not.toHaveProperty("url");
  });

  test("contains a downloads.download rejection and clears pending state", async () => {
    setCurrentBrowser("CHROME");
    (global.browser.downloads as any).download = vi.fn(() =>
      Promise.reject(new Error("disk full")),
    );

    const state = makeState();
    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "failed" });

    // a fully failed download registers no adopted record
    expect([...downloadState.records.values()].some((r: any) => r.adopted)).toBe(false);
    expect(Log.addLogEntry).toHaveBeenCalledWith("downloads.download failed", "Error: disk full");
    await vi.waitFor(() => expect(sessionStore.siPendingDownloads).toBe(0));
    expect([...Download.downloadRuntime.pendingStates.values()].flat()).not.toContain(state);
  });

  test("does not replay an accepted download when History binding fails", async () => {
    setCurrentBrowser("CHROME");
    vi.mocked(SaveHistory.setHistoryDownloadId).mockRejectedValue(new Error("history unavailable"));
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({
      status: "started",
      downloadId: 101,
    });

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(SaveHistory.setHistoryStatus).not.toHaveBeenCalledWith("h-test", "DOWNLOAD_API_FAILED");
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "download history binding failed",
      "Error: history unavailable",
    );
  });

  test("contains an initial History patch failure without delaying the download", async () => {
    setCurrentBrowser("CHROME");
    vi.mocked(SaveHistory.patchHistoryEntry).mockImplementation((_id, fields) =>
      Object.hasOwn(fields, "mechanism")
        ? Promise.reject(new Error("history unavailable"))
        : Promise.resolve(),
    );
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({
      status: "started",
      downloadId: 101,
    });

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "download mechanism history update failed",
        "Error: history unavailable",
      ),
    );
  });

  test("does not replay an accepted download when its recovery record fails", async () => {
    setCurrentBrowser("CHROME");
    const update = vi.mocked(SessionState.updateSession);
    const realUpdate = update.getMockImplementation()!;
    update.mockImplementation((...args) =>
      args[2] === "siDownloads"
        ? Promise.reject(new Error("session record unavailable"))
        : realUpdate(...args),
    );
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({
      status: "started",
      downloadId: 101,
    });

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "download recovery record failed",
      "Error: session record unavailable",
    );
  });

  test("contains session cleanup failure after the browser accepts the download", async () => {
    setCurrentBrowser("CHROME");
    const update = vi.mocked(SessionState.updateSession);
    const realUpdate = update.getMockImplementation()!;
    let pendingWrites = 0;
    update.mockImplementation((...args) => {
      if (args[2] === "siPendingDownloads" && ++pendingWrites === 2) {
        return Promise.reject(new Error("cleanup unavailable"));
      }
      return realUpdate(...args);
    });
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({
      status: "started",
      downloadId: 101,
    });

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(1);
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "download session cleanup failed",
      "Error: cleanup unavailable",
    );
  });

  test("releases offscreen content after a terminal browser rejection", async () => {
    setCurrentBrowser("CHROME");
    options.fallbackFetch = false;
    vi.spyOn(OffscreenClient, "release").mockRejectedValue(new Error("worker stopped"));
    vi.mocked(global.browser.downloads.download).mockRejectedValue(new Error("disk full"));
    const state = makeState();
    const plan = Download.createDownloadPlan(state);

    await expect(
      Download.executeBrowserDownload(plan, {
        url: "blob:offscreen-content",
        source: "fetched",
        offscreenRequestId: "offscreen-request",
      }),
    ).resolves.toEqual({ status: "failed" });

    expect(OffscreenClient.release).toHaveBeenCalledWith("offscreen-request");
  });

  test("uses the source URL when an empty-path browser download fails", async () => {
    setCurrentBrowser("CHROME");
    options.fallbackFetch = false;
    vi.mocked(global.browser.downloads.download).mockRejectedValue(new Error("disk full"));
    const state = makeState();
    const plan = {
      state,
      finalFullPath: "",
      prompt: false,
      historyEntryId: "h-test",
    };

    await expect(
      Download.executeBrowserDownload(plan, { url: state.info.url, source: "direct" }),
    ).resolves.toEqual({ status: "failed" });

    expect(Notifier.reportDownloadFailure).toHaveBeenCalledWith(
      state.info.url,
      expect.stringContaining("disk full"),
    );
  });

  // Measured on Firefox: a refused connection fails before this bookkeeping
  // ends, and the automatic retry's registration supersedes the controller.
  test("a retry superseding a started save does not cancel it or report a user cancel", async () => {
    setCurrentBrowser("CHROME");
    vi.mocked(global.browser.downloads.download).mockImplementation(async () => {
      ActiveTransfers.registerActiveTransfer("h-test", new AbortController());
      return 101;
    });
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({
      status: "started",
      downloadId: 101,
    });

    expect(global.browser.downloads.cancel).not.toHaveBeenCalled();
    expect(SaveHistory.setHistoryStatus).not.toHaveBeenCalledWith("h-test", "USER_CANCELED", 101);
  });

  test("cancels a browser download when preparation is aborted as it starts", async () => {
    setCurrentBrowser("CHROME");
    vi.mocked(global.browser.downloads.cancel).mockRejectedValue(new Error("already stopped"));
    vi.mocked(global.browser.downloads.download).mockImplementation(async () => {
      expect(ActiveTransfers.cancelActiveTransfer("h-test")).toBe(true);
      return 101;
    });
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "skipped" });

    expect(global.browser.downloads.cancel).toHaveBeenCalledWith(101);
    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "USER_CANCELED", 101);
    // The canceled download may never fire its filename event; a state left
    // queued would consume the next same-URL save's event instead.
    expect(Download.downloadRuntime.pendingStates.has(state.info.url as string)).toBe(false);
  });

  test("contains a History failure after canceling an accepted download", async () => {
    setCurrentBrowser("CHROME");
    vi.mocked(SaveHistory.setHistoryStatus).mockRejectedValue(new Error("history unavailable"));
    vi.mocked(global.browser.downloads.download).mockImplementation(async () => {
      expect(ActiveTransfers.cancelActiveTransfer("h-test")).toBe(true);
      return 101;
    });
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "skipped" });

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(1);
    expect(global.browser.downloads.cancel).toHaveBeenCalledWith(101);
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "download cancellation history failed",
      "Error: history unavailable",
    );
  });

  test("rejects before browser setup when acquisition is already aborted", async () => {
    const state = makeState();
    const plan = Download.createDownloadPlan(state);
    const signal = { aborted: true, reason: undefined } as AbortSignal;

    await expect(
      Download.executeBrowserDownload(plan, { url: state.info.url, source: "direct" }, signal),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(Notifier.expectDownload).not.toHaveBeenCalled();
    expect(global.browser.downloads.download).not.toHaveBeenCalled();
  });

  // acquireDownloadUrl converts a data: payload without an abort signal, so a
  // cancel landing during that conversion is only seen by the check that
  // follows acquisition — outside executeBrowserDownload's own containment.
  test("contains an abort that lands as a data: acquisition completes", async () => {
    setCurrentBrowser("FIREFOX");
    vi.mocked(global.fetch).mockResolvedValue({
      headers: { has: () => false, get: () => null },
      blob: async () => ({ type: "image/png" }),
    } as any);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      expect(ActiveTransfers.cancelActiveTransfer("h-test")).toBe(true);
      return "blob:from-data";
    });
    const state = makeState({
      info: { url: "data:image/png;base64,AAAA", suggestedFilename: "x.png" },
    });

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "skipped" });

    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "USER_CANCELED");
    expect(global.browser.downloads.download).not.toHaveBeenCalled();
    expect(Notifier.reportDownloadFailure).not.toHaveBeenCalled();
    // The acquired blob is released and the preparation row retired, so the
    // options page cannot keep a stuck cancellable row or pin the keepalive.
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:from-data");
    expect(state.info.abortSignal).toBeUndefined();
    expect(ActiveTransfers.cancelActiveTransfer("h-test")).toBe(false);
  });

  // A generated object URL is local bytes this extension already owns, so the
  // Fetch API path would copy it into a second blob and strand the original.
  test("does not re-fetch a generated object URL when fetching via the Fetch API", async () => {
    setCurrentBrowser("FIREFOX");
    let made = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:made-${++made}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.mocked(global.fetch).mockResolvedValue({
      headers: { has: () => false, get: () => null },
      blob: async () => ({ type: "text/plain" }),
    } as any);
    options.fetchViaFetch = true;
    const url = Download.makeObjectUrl("selected text");
    const state = makeState({ info: { url, suggestedFilename: "selection.txt" } });

    await expect(Download.renameAndDownload(state)).resolves.toEqual({
      status: "started",
      downloadId: 101,
    });

    expect(global.fetch).not.toHaveBeenCalledWith(url, expect.anything());
    expect(global.browser.downloads.download).toHaveBeenCalledWith(
      expect.objectContaining({ url }),
    );
  });

  // The session writes that precede browser setup are outside
  // executeBrowserDownload's own try, so a storage failure there escapes it.
  test("contains a session write that fails before the browser download starts", async () => {
    setCurrentBrowser("CHROME");
    const update = vi.mocked(SessionState.updateSession);
    const realUpdate = update.getMockImplementation()!;
    update.mockImplementation((...args) =>
      args[2] === "siPendingDownloads"
        ? Promise.reject(new Error("session storage unavailable"))
        : realUpdate(...args),
    );
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "failed" });

    expect(global.browser.downloads.download).not.toHaveBeenCalled();
    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "DOWNLOAD_API_FAILED");
    expect(Notifier.reportDownloadFailure).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("session storage unavailable"),
    );
    // The preparation is retired rather than left cancellable forever.
    expect(state.info.abortSignal).toBeUndefined();
    expect(ActiveTransfers.cancelActiveTransfer("h-test")).toBe(false);
  });

  test("marks a private pre-browser session failure for generic notification copy", async () => {
    setCurrentBrowser("CHROME");
    options.persistPrivateActivity = true;
    const update = vi.mocked(SessionState.updateSession);
    const realUpdate = update.getMockImplementation()!;
    update.mockImplementation((...args) =>
      args[2] === "siPendingDownloads"
        ? Promise.reject(new Error("private URL leaked here"))
        : realUpdate(...args),
    );
    const state = makeState({ info: { currentTab: { incognito: true } } });

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "failed" });

    expect(Notifier.reportDownloadFailure).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("private URL leaked here"),
      { privateContext: true },
    );
  });

  test("treats an invalid acquired URL as ineligible for HTTP fallback", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState({ info: { url: "not a URL" } });
    const plan = Download.createDownloadPlan(state);

    await expect(
      Download.executeBrowserDownload(plan, { url: "not a URL", source: "direct" }),
    ).resolves.toEqual({ status: "started", downloadId: 101 });

    expect(downloadState.records.get(101)?.allowOriginalUrlFallback).toBe(false);
  });

  test("contains a browser rejection caused by cancellation", async () => {
    setCurrentBrowser("CHROME");
    vi.mocked(global.browser.downloads.download).mockImplementation(async () => {
      expect(ActiveTransfers.cancelActiveTransfer("h-test")).toBe(true);
      throw new Error("aborted by browser");
    });
    const state = makeState();

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "skipped" });

    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "USER_CANCELED");
    expect(Notifier.reportDownloadFailure).not.toHaveBeenCalled();
  });

  test("does not fetch-retry a generated object URL after browser rejection", async () => {
    setCurrentBrowser("FIREFOX");
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:generated-download");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const url = Download.makeObjectUrl("generated content");
    const state = makeState({ info: { url, suggestedFilename: "generated.txt" } });
    vi.mocked(global.browser.downloads.download).mockRejectedValueOnce(new Error("disk full"));
    const fetchSpy = vi.mocked(global.fetch);

    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "failed" });

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalledWith(url, { credentials: "include" });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
  });

  test("stores _ as the recovery filename for an empty planned path", async () => {
    setCurrentBrowser("CHROME");
    vi.mocked(Path.sanitizeFilename).mockReturnValue(null as any);

    const state = makeState({ path: { finalize: () => null } });
    await Download.renameAndDownload(state);

    // the filename-map update stores "_" for this download's URL
    const fnameUpdate = vi
      .mocked(SessionState.updateSession)
      .mock.calls.find((call: any) => call[2] === "siFinalFilenames");
    expect(fnameUpdate![3]({})).toEqual({ version: 1, names: { [state.info.url]: "_" } });
    const [downloadOptions] = vi.mocked(global.browser.downloads.download).mock.calls[0]!;
    expect(downloadOptions).not.toHaveProperty("filename");
  });

  test("emits downloaded, records lastDownloadState, and saves history", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState();

    await Download.renameAndDownload(state);

    expect(downloaded).toHaveBeenCalledWith(state);
    expect(backgroundRuntime.lastDownloadState).not.toBe(state);
    expect(backgroundRuntime.lastDownloadState).toMatchObject({
      path: state.path,
      scratch: {},
      info: { url: state.info.url },
    });
    expect(SaveHistory.addHistoryEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        url: state.info.url,
        routed: false,
        initiatedAt: state.info.now?.toISOString(),
        info: expect.objectContaining({ sourceUrl: state.info.sourceUrl }),
        variables: expect.objectContaining({
          filename: "file.png",
          initialfilename: "file.png",
        }),
      }),
      { privateContext: false },
    );
  });

  test("bounds page-controlled values in the retained last-download snapshot", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState({
      info: {
        url: `data:image/png;base64,${"a".repeat(16_384)}`,
        sourceUrl: `data:image/png;base64,${"b".repeat(16_384)}`,
        selectionText: "s".repeat(16_384),
        capturedPageText: [["header .author", "example author"]],
        pageText: "example author",
        currentTab: {
          url: `https://page.example/${"u".repeat(16_384)}`,
        },
        headPromise: Promise.resolve({ contentType: "image/png", finalUrl: "data:image/png" }),
        resolvedHead: {
          contentType: "image/png",
          finalUrl: `https://example.com/${"f".repeat(16_384)}`,
          contentDisposition: "c".repeat(16_384),
        },
      },
      scratch: {
        sourceSidecar: {
          sourceUrl: "https://example.com/original.png",
          title: "large live scratch state",
        },
      },
    });

    await Download.renameAndDownload(state);

    expect(backgroundRuntime.lastDownloadState).toMatchObject({
      path: state.path,
      scratch: {},
      info: {
        url: "data:image/png;base64,…",
        sourceUrl: "data:image/png;base64,…",
      },
    });
    // The winning text stays for the route debugger; the page's other answers
    // are evidence for one match and are not retained.
    expect(backgroundRuntime.lastDownloadState?.info.pageText).toBe("example author");
    expect(backgroundRuntime.lastDownloadState?.info).not.toHaveProperty("capturedPageText");
    expect(backgroundRuntime.lastDownloadState?.info.filename?.length).toBeLessThan(
      state.info.filename?.length ?? 0,
    );
    expect(backgroundRuntime.lastDownloadState?.info.selectionText?.length).toBeLessThan(
      state.info.selectionText?.length ?? 0,
    );
    expect(backgroundRuntime.lastDownloadState?.info).not.toHaveProperty("headPromise");
    expect(backgroundRuntime.lastDownloadState?.info.currentTab).not.toBe(state.info.currentTab);
    expect(backgroundRuntime.lastDownloadState?.info.currentTab?.url?.length).toBeLessThan(
      state.info.currentTab?.url?.length ?? 0,
    );
    expect(backgroundRuntime.lastDownloadState?.info.resolvedHead?.finalUrl.length).toBeLessThan(
      state.info.resolvedHead?.finalUrl.length ?? 0,
    );
    expect(backgroundRuntime.lastDownloadState?.info.resolvedHead).not.toBe(
      state.info.resolvedHead,
    );
  });

  test("keeps a source sidecar out of primary state and history", async () => {
    setCurrentBrowser("CHROME");
    const primary = makeState({ path: { finalize: () => "images" } });
    backgroundRuntime.lastDownloadState = primary;
    const sidecar = makeState({
      info: { context: DOWNLOAD_TYPES.SIDECAR },
    });

    await Download.renameAndDownload(sidecar);

    expect(backgroundRuntime.lastDownloadState).toBe(primary);
    expect(downloaded).not.toHaveBeenCalled();
    expect(SaveHistory.addHistoryEntry).not.toHaveBeenCalled();
    expect(downloadState.records.get(101)).toMatchObject({
      adopted: true,
      sourceSidecar: true,
    });
    expect(downloadState.records.get(101)).not.toHaveProperty("historyEntryId");
    expect(Notifier.expectDownload).toHaveBeenCalledWith(
      sidecar.info.url,
      expect.objectContaining({ sourceSidecar: true }),
    );
  });

  test("persists sidecar intent with an unprompted primary download", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState({
      scratch: {
        sourceSidecar: {
          sourceUrl: "https://example.com/source.png",
          pageUrl: "https://example.com/gallery/",
          title: "Gallery",
        },
      },
    });

    await Download.renameAndDownload(state);

    expect(downloadState.records.get(101)?.pendingSourceSidecar).toEqual({
      sourceUrl: "https://example.com/source.png",
      pageUrl: "https://example.com/gallery/",
      title: "Gallery",
    });
    expect(Notifier.expectDownload).toHaveBeenCalledWith(
      state.info.url,
      expect.objectContaining({
        pendingSourceSidecar: expect.objectContaining({
          sourceUrl: "https://example.com/source.png",
        }),
      }),
    );
  });

  test("does not persist sidecar intent when the primary opens Save As", async () => {
    setCurrentBrowser("CHROME");
    options.prompt = true;
    const state = makeState({
      scratch: { sourceSidecar: { sourceUrl: "https://example.com/source.png" } },
    });

    await Download.renameAndDownload(state);

    expect(global.browser.downloads.download).toHaveBeenCalledWith(
      expect.objectContaining({ saveAs: true }),
    );
    expect(downloadState.records.get(101)).toMatchObject({ saveAsPrompted: true });
    expect(downloadState.records.get(101)).not.toHaveProperty("pendingSourceSidecar");
    expect(Notifier.expectDownload).toHaveBeenCalledWith(
      state.info.url,
      expect.objectContaining({ saveAsPrompted: true }),
    );
  });

  test("does not surface a source-sidecar browser rejection", async () => {
    setCurrentBrowser("CHROME");
    options.fallbackFetch = false;
    vi.mocked(global.browser.downloads.download).mockRejectedValue(new Error("disk full"));

    await expect(
      Download.renameAndDownload(makeState({ info: { context: DOWNLOAD_TYPES.SIDECAR } })),
    ).resolves.toEqual({ status: "failed" });

    expect(SaveHistory.addHistoryEntry).not.toHaveBeenCalled();
    expect(Notifier.reportDownloadFailure).not.toHaveBeenCalled();
  });
});

describe("renameAndDownload: notification triggers", () => {
  test("notifies on rule match when a route was found and notifyOnRuleMatch is enabled", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule()];
    vi.mocked(router.matchRules).mockReturnValue("matched/route.txt");
    options.notifyOnRuleMatch = true;

    const state = makeState();
    await Download.renameAndDownload(state);

    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "notificationRuleMatchedTitle",
      "file.png\n⬇\nmatched/route.txt",
      false,
      "route-match",
      { privateContext: false },
    );
  });

  test("does not identify a private item in a rule-match notification", async () => {
    setCurrentBrowser("CHROME");
    options.persistPrivateActivity = true;
    options.filenamePatterns = [routingRule()];
    vi.mocked(router.matchRules).mockReturnValue("private/secret-route.txt");
    options.notifyOnRuleMatch = true;

    await Download.renameAndDownload(
      makeState({
        info: {
          currentTab: { incognito: true },
          url: "https://private.example/secret.png",
          suggestedFilename: "secret.png",
        },
      }),
    );

    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "notificationRuleMatchedTitle",
      "notificationPrivateRuleMatchedMessage",
      false,
      "route-match",
      { privateContext: true },
    );
  });

  test("leaves a rule match to the success notification when that is on", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule()];
    vi.mocked(router.matchRules).mockReturnValue("matched/route.txt");
    Object.assign(options, { notifyOnRuleMatch: true, notifyOnSuccess: true });

    await Download.renameAndDownload(makeState());
    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();

    // A private success notification names no folder, so it cannot stand in.
    await Download.renameAndDownload(makeState({ info: { currentTab: { incognito: true } } }));
    expect(Notifier.createExtensionNotification).toHaveBeenCalledOnce();
  });

  test("does not notify on rule match when notifyOnRuleMatch is disabled", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule()];
    vi.mocked(router.matchRules).mockReturnValue("matched/route.txt");
    options.notifyOnRuleMatch = false;

    await Download.renameAndDownload(makeState());
    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();
  });

  test("does not emit one route notification per automatic source", async () => {
    setCurrentBrowser("CHROME");
    options.notifyOnRuleMatch = true;
    options.routeSkipUnmatched = true;
    const state = makeState({
      info: { context: "AUTO" },
      scratch: { routeTemplateRaw: "automatic/" },
    });

    const launch = Download.renameAndDownload(state);
    await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());
    const suggest = vi.fn();
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "file.png",
      },
      suggest,
    );
    await launch;

    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();
  });

  test("notifies failure when unmatched files are skipped and no route matched", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.notifyOnFailure = true;

    const state = makeState();
    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "skipped" });

    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "notificationRuleMatchFailedExclusiveTitle",
      "notificationRuleMatchFailedExclusiveMessage",
      true,
      "route-miss",
      { privateContext: false },
    );
    expect(global.browser.downloads.download).not.toHaveBeenCalled();
  });

  test("does not identify a private item in an unmatched-route notification", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.notifyOnFailure = true;

    const state = makeState({
      info: {
        currentTab: { incognito: true },
        url: "https://private.example/secret.png",
        suggestedFilename: "secret.png",
      },
    });
    await expect(Download.renameAndDownload(state)).resolves.toEqual({ status: "skipped" });

    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "notificationRuleMatchFailedExclusiveTitle",
      "notificationPrivateRuleMatchFailedMessage",
      true,
      "route-miss",
      { privateContext: true },
    );
  });

  test("truncates a data URL in the unmatched-route notification", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.notifyOnFailure = true;
    const getMessage = vi.fn((key: string) => key);
    (global.browser.i18n as any).getMessage = getMessage;
    const url = `data:image/png;base64,${"A".repeat(4000)}`;

    await Download.renameAndDownload(makeState({ info: { url } }));

    expect(getMessage).toHaveBeenCalledWith("notificationRuleMatchFailedExclusiveMessage", [
      "data:image/png;base64,…",
    ]);
    expect(getMessage.mock.calls.flatMap((call) => call.slice(1)).join(" ")).not.toContain(url);
  });

  test("preserves a long HTTP URL in the unmatched-route notification", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.notifyOnFailure = true;
    const getMessage = vi.fn((key: string) => key);
    (global.browser.i18n as any).getMessage = getMessage;
    const url = `https://cdn.test/${"A".repeat(4000)}.png`;

    await Download.renameAndDownload(makeState({ info: { url } }));

    expect(getMessage).toHaveBeenCalledWith("notificationRuleMatchFailedExclusiveMessage", [url]);
  });

  test("does not notify failure when unmatched files are allowed", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = false;
    options.notifyOnFailure = true;

    await Download.renameAndDownload(makeState());
    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();
  });
});

describe("renameAndDownload: Log integration", () => {
  test("logs 'download requested' when Log is defined", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState();

    await Download.renameAndDownload(state);

    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "download requested",
      expect.objectContaining({ url: expect.any(String), path: expect.any(String), route: null }),
    );
  });

  test("keeps an automatic data payload out of logs and the browser filename", async () => {
    setCurrentBrowser("CHROME");
    const marker = "TOP_SECRET_PAYLOAD";
    const url = `data:image/png;base64,${marker.repeat(300)}`;

    await Download.renameAndDownload(
      makeState({
        info: { url, context: "AUTO", suggestedFilename: "download", mime: "image/png" },
      }),
    );

    expect(JSON.stringify(vi.mocked(Log.addLogEntry).mock.calls)).not.toContain(marker);
    expect(JSON.stringify(vi.mocked(global.browser.downloads.download).mock.calls)).not.toContain(
      marker,
    );
  });

  test("does not throw when the download pipeline runs", async () => {
    setCurrentBrowser("CHROME");

    const state = makeState();
    await expect(Download.renameAndDownload(state)).resolves.toEqual({
      status: "started",
      downloadId: 101,
    });

    expect(global.browser.downloads.download).toHaveBeenCalled();
  });
});

describe("renameAndDownload: backgroundRuntime.debug", () => {
  test("logs debug info when backgroundRuntime.debug is set", async () => {
    setCurrentBrowser("CHROME");
    backgroundRuntime.debug = true;
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await Download.renameAndDownload(makeState());

    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
    backgroundRuntime.debug = false;
  });

  test("redacts automatic data payloads from debug console output", async () => {
    setCurrentBrowser("CHROME");
    backgroundRuntime.debug = true;
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const marker = "TOP_SECRET_DEBUG_PAYLOAD";
    const url = `data:image/png;base64,${marker.repeat(100)}`;

    await Download.renameAndDownload(
      makeState({
        info: { url, sourceUrl: url, context: "AUTO", suggestedFilename: "download" },
      }),
    );

    expect(JSON.stringify(consoleSpy.mock.calls)).not.toContain(marker);
    expect(consoleSpy).toHaveBeenCalledWith({
      context: "AUTO",
      url: "data:image/png;base64,…",
    });
    backgroundRuntime.debug = false;
  });
});

describe("onDeterminingFilename listener: sync path", () => {
  test("suggests the finalized path from the URL-correlated state", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState();

    await Download.renameAndDownload(state);

    const suggest = vi.fn();
    const returned = capturedListener(
      {
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "from-download-item.bin",
      },
      suggest,
    );

    expect(returned).toBe(false);
    expect(suggest).toHaveBeenCalledWith({
      filename: Download.finalizeFullPath(state),
      conflictAction: options.conflictAction,
    });
  });

  test("prefers Chrome's HTTP filename over the initial suggestion", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState({ info: { suggestedFilename: "suggested.txt" } });

    await Download.renameAndDownload(state);

    const suggest = vi.fn();
    capturedListener(
      {
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "from-download-item.bin",
      },
      suggest,
    );

    expect(suggest).toHaveBeenCalledWith({
      filename: "downloads/from-download-item.bin",
      conflictAction: "uniquify",
    });
    expect(SaveHistory.patchHistoryEntry).toHaveBeenCalledWith("h-test", {
      finalFullPath: "downloads/from-download-item.bin",
      routed: false,
      variables: {
        filename: "from-download-item.bin",
        initialfilename: "suggested.txt",
        suggestedfilename: "suggested.txt",
      },
    });
  });

  test("reevaluates filename rules with Chrome's actual filename", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule()];
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.filename === "server-name.pdf" ? "pdf/:filename:" : null,
    );
    const state = makeState({ path: new Path.Path("downloads") });
    await Download.renameAndDownload(state);

    const suggest = vi.fn();
    const returned = capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "server-name.pdf",
      },
      suggest,
    );
    expect(returned).toBe(true);
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(
        expect.objectContaining({ filename: "downloads/pdf/server-name.pdf" }),
      ),
    );
    await vi.waitFor(() =>
      expect(downloadState.records.get(101)?.filename).toBe("downloads/pdf/server-name.pdf"),
    );
  });

  test.each([
    { name: "public", incognito: false },
    { name: "private", incognito: true },
  ])("contains a $name final-filename recovery-record failure", async ({ incognito }) => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule()];
    vi.mocked(router.matchRules).mockReturnValue("pdf/:filename:");
    const state = makeState({
      path: new Path.Path("downloads"),
      info: {
        currentTab: incognito ? { incognito: true } : null,
        url: `https://example.com/${incognito ? "private" : "public"}`,
      },
    });
    const { launch } = await startFilenameResolvedLaunch(state);
    await vi.waitFor(() => expect(downloadState.records.get(101)?.adopted).toBe(true));
    const update = vi.mocked(SessionState.updateSession);
    const realUpdate = update.getMockImplementation()!;
    update.mockImplementation((...args) => {
      if (args[2] !== "siDownloads") return realUpdate(...args);
      if (incognito) return Promise.reject(new Error("session record unavailable"));
      throw new Error("session record unavailable");
    });

    const suggest = vi.fn();
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "server-name.pdf",
      },
      suggest,
    );

    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(
        expect.objectContaining({ filename: "downloads/pdf/server-name.pdf" }),
      ),
    );
    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "final filename record failed",
        "Error: session record unavailable",
        ...(incognito ? [{ privateContext: true }] : []),
      ),
    );
  });

  test("defers an exclusive actual-filename rule until Chrome resolves the filename", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.filenamePatterns = [routingRule("actualfileext")];
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.filename === "server-name.pdf" ? "pdf/:filename:" : null,
    );
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { url: "https://example.com/download" },
    });

    const { launch } = await startFilenameResolvedLaunch(state);
    expect(state.scratch.deferredRouteRequirement).toBe(true);

    const suggest = vi.fn();
    expect(
      capturedListener(
        {
          id: 101,
          byExtensionId: global.browser.runtime.id,
          url: state.info.url,
          filename: "server-name.pdf",
        },
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(
        expect.objectContaining({ filename: "downloads/pdf/server-name.pdf" }),
      ),
    );
    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
  });

  test("defers finalfilename and matches Chrome's browser-resolved name", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.filenamePatterns = [routingRule("finalfilename")];
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.resolvedFilename === "server-name.pdf" ? "pdf/:filename:" : null,
    );
    const state = makeState({
      path: new Path.Path("downloads"),
      info: {
        url: "https://example.com/download",
        suggestedFilename: "suggested-name.txt",
      },
    });

    const { launch } = await startFilenameResolvedLaunch(state);
    expect(state.scratch.deferredRouteRequirement).toBe(true);

    const suggest = vi.fn();
    expect(
      capturedListener(
        {
          id: 101,
          byExtensionId: global.browser.runtime.id,
          url: state.info.url,
          filename: "server-name.pdf",
        },
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(router.matchRules).toHaveBeenCalledWith(
        options.filenamePatterns,
        expect.objectContaining({ resolvedFilename: "server-name.pdf" }),
        expect.anything(),
      ),
    );
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(
        expect.objectContaining({ filename: "downloads/pdf/server-name.pdf" }),
      ),
    );
    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
  });

  test("does not report a started save before its final-filename tab action resolves", async () => {
    setCurrentBrowser("CHROME");
    const [rule] = router.parseRules(
      "finalfilename: ^server-name\\.pdf$\nafter: close-tab\ninto: pdf/:filename:",
    );
    if (!rule) throw new Error("Expected a parsed final-filename action rule");
    options.filenamePatterns = [rule];
    vi.mocked(router.matchRulesDetailed).mockImplementation((_rules, info) =>
      info.resolvedFilename === "server-name.pdf"
        ? {
            outcome: "route",
            rule,
            destination: "pdf/:filename:",
            fetch: null,
            rename: null,
            tabAction: "close",
          }
        : null,
    );
    let resolveDownload: ((id: number) => void) | undefined;
    vi.mocked(hostBrowser.downloads.download).mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    let resolveHistoryPatch: (() => void) | undefined;
    vi.mocked(SaveHistory.patchHistoryEntry).mockImplementation((_id, fields) =>
      Object.hasOwn(fields, "finalFullPath")
        ? new Promise<void>((resolve) => {
            resolveHistoryPatch = resolve;
          })
        : Promise.resolve(),
    );
    const state = makeState({ path: new Path.Path("downloads") });
    let settled = false;
    const launch = Download.renameAndDownload(state).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(resolveDownload).toBeTypeOf("function"));
    resolveDownload?.(101);
    await vi.waitFor(() =>
      expect(SaveHistory.setHistoryDownloadId).toHaveBeenCalledWith("h-test", 101),
    );
    await Promise.resolve();

    expect(settled).toBe(false);

    const suggest = vi.fn();
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "server-name.pdf",
      },
      suggest,
    );
    await vi.waitFor(() => expect(resolveHistoryPatch).toBeTypeOf("function"));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(downloaded).toHaveBeenCalledTimes(1);

    resolveHistoryPatch?.();
    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    expect(state.scratch.routeTabAction).toBe("close");
    expect(backgroundRuntime.lastDownloadState).toMatchObject({
      info: { resolvedFilename: "server-name.pdf" },
      route: expect.objectContaining({ raw: "pdf/:filename:" }),
    });
    expect(SaveHistory.patchHistoryEntry).toHaveBeenCalledWith("h-test", {
      finalFullPath: "downloads/pdf/server-name.pdf",
      routed: true,
      variables: expect.objectContaining({ filename: "server-name.pdf" }),
    });
    expect(downloaded).toHaveBeenCalledTimes(2);
  });

  test("a slower final-filename result does not replace a newer diagnostic snapshot", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule("finalfilename")];
    const older = makeState({ info: { url: "https://example.com/older" } });
    const { launch: olderLaunch } = await startFilenameResolvedLaunch(older);

    options.filenamePatterns = [];
    const newer = makeState({ info: { url: "https://example.com/newer.png" } });
    await Download.renameAndDownload(newer);
    capturedListener(
      {
        id: 102,
        byExtensionId: global.browser.runtime.id,
        url: newer.info.url,
        filename: "newer.png",
      },
      vi.fn(),
    );

    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: older.info.url,
        filename: "older-final.png",
      },
      vi.fn(),
    );
    await olderLaunch;

    expect(backgroundRuntime.lastDownloadState?.info.url).toBe(newer.info.url);
  });

  test("a final-filename History failure does not strand the settled route", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule("finalfilename")];
    const state = makeState({ info: { url: "https://example.com/history-failure" } });
    const { launch } = await startFilenameResolvedLaunch(state);
    vi.mocked(SaveHistory.patchHistoryEntry).mockRejectedValueOnce(
      new Error("history unavailable"),
    );

    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "settled.png",
      },
      vi.fn(),
    );

    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "final filename history update failed",
      expect.stringContaining("history unavailable"),
    );
  });

  test("keeps a late private History failure behind the current privacy gate", async () => {
    setCurrentBrowser("CHROME");
    options.persistPrivateActivity = true;
    options.filenamePatterns = [routingRule("finalfilename")];
    const state = makeState({
      info: {
        currentTab: { incognito: true },
        url: "https://private.example/history-failure",
      },
    });
    const { launch } = await startFilenameResolvedLaunch(state);
    options.persistPrivateActivity = false;
    vi.mocked(SaveHistory.patchHistoryEntry).mockRejectedValueOnce(
      new Error("private history unavailable"),
    );

    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "settled.png",
      },
      vi.fn(),
    );

    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "final filename history update failed",
      expect.stringContaining("private history unavailable"),
      { privateContext: true },
    );
  });

  test("keeps a private final-filename resolution failure out of the default log", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule("finalfilename")];
    vi.mocked(router.matchRules).mockImplementation((_rules, info) => {
      if (info.resolvedFilename) throw new Error("private.example resolution failed");
      return "resolved/:filename:";
    });
    const state = makeState({
      info: {
        currentTab: { incognito: true },
        url: "https://private.example/download",
      },
    });
    const { launch } = await startFilenameResolvedLaunch(state);
    const suggest = vi.fn();

    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "private-final.png",
      },
      suggest,
    );

    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    expect(suggest).toHaveBeenCalledWith();
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "filename resolution failed",
      expect.stringContaining("private.example"),
      { privateContext: true },
    );
  });

  test("rechecks finalfilename even when Chrome keeps the pre-final name", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule("finalfilename"), routingRule("filename")];
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.resolvedFilename === "server-name.pdf" ? "resolved/:filename:" : "fallback/:filename:",
    );
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { url: "https://example.com/server-name.pdf" },
    });

    const { launch } = await startFilenameResolvedLaunch(state);
    expect(state.info.filename).toBe("server-name.pdf");

    const suggest = vi.fn();
    expect(
      capturedListener(
        {
          id: 101,
          byExtensionId: global.browser.runtime.id,
          url: state.info.url,
          filename: "server-name.pdf",
        },
        suggest,
      ),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(
        expect.objectContaining({ filename: "downloads/resolved/server-name.pdf" }),
      ),
    );
    await launch;
  });

  test("cancels and records an exclusion that matches Chrome's final filename", async () => {
    setCurrentBrowser("CHROME");
    const { onDownloadChanged } = await import("../../src/downloads/notification-events.ts");
    vi.spyOn(OffscreenClient, "release").mockResolvedValue(false);
    options.notifyOnRuleMatch = true;
    const exclusionRule = routingRule("finalfilename");
    options.filenamePatterns = [exclusionRule];
    vi.mocked(router.matchRulesDetailed).mockImplementation((_rules, info) =>
      info.resolvedFilename === "blocked-by-final.bin"
        ? {
            outcome: "exclude",
            rule: exclusionRule,
            destination: null,
            fetch: null,
            rename: null,
            tabAction: null,
          }
        : null,
    );
    let terminalEvent: Promise<void> | undefined;
    const cancel = vi.fn((id: number) => {
      terminalEvent = onDownloadChanged({ id, error: { current: "USER_CANCELED" } });
      return Promise.resolve();
    });
    global.browser.downloads.cancel = cancel;
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { url: "https://example.com/download" },
    });

    const { launch } = await startFilenameResolvedLaunch(state);
    await vi.waitFor(() => expect(downloadState.records.has(101)).toBe(true));
    Object.assign(downloadState.records.get(101)!, {
      offscreenRequestId: "late-exclusion-offscreen",
      pendingHistoryMove: {
        historyId: "old-history",
        downloadId: 88,
      },
      pendingSourceSidecar: {
        sourceUrl: "https://example.com/source",
        title: "Source title",
      },
    });

    const suggest = vi.fn();
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "blocked-by-final.bin",
      },
      suggest,
    );

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(101));
    await vi.waitFor(() =>
      expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "RULE_EXCLUDED", 101),
    );
    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    await terminalEvent;
    expect(SaveHistory.setHistoryStatus).not.toHaveBeenCalledWith("h-test", "USER_CANCELED", 101);
    expect(suggest).toHaveBeenCalledWith();
    expect(downloadState.records.get(101)).toEqual(
      expect.objectContaining({
        adopted: false,
        offscreenRequestId: undefined,
        pendingHistoryMove: undefined,
        pendingSourceSidecar: undefined,
      }),
    );
    expect(OffscreenClient.release).toHaveBeenCalledWith("late-exclusion-offscreen");
    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "routeActionExcluded",
      "notificationRuleExcludedMessage",
      false,
      Notifier.EXTENSION_NOTIFICATION_STREAMS.ROUTE_MATCH,
      { privateContext: false },
    );
  });

  test("does not claim a late exclusion when Chrome can no longer cancel it", async () => {
    setCurrentBrowser("CHROME");
    const { onDownloadChanged } = await import("../../src/downloads/notification-events.ts");
    options.notifyOnRuleMatch = true;
    const exclusionRule = routingRule("finalfilename");
    options.filenamePatterns = [exclusionRule];
    vi.mocked(router.matchRulesDetailed).mockImplementation((_rules, info) =>
      info.resolvedFilename === "too-late.bin"
        ? {
            outcome: "exclude",
            rule: exclusionRule,
            destination: null,
            fetch: null,
            rename: null,
            tabAction: null,
          }
        : null,
    );
    let concurrentProgress: Promise<void> | undefined;
    global.browser.downloads.cancel = vi.fn((id: number) => {
      concurrentProgress = onDownloadChanged({
        id,
        state: { current: "in_progress", previous: "in_progress" },
      });
      return Promise.reject(new Error("already complete"));
    });
    const state = makeState({
      info: {
        currentTab: { incognito: true },
        url: "https://example.com/download",
      },
    });

    const { launch } = await startFilenameResolvedLaunch(state);
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "too-late.bin",
      },
      vi.fn(),
    );

    await vi.waitFor(() => expect(global.browser.downloads.cancel).toHaveBeenCalledWith(101));
    await launch;
    await concurrentProgress;
    expect(SaveHistory.setHistoryStatus).not.toHaveBeenCalledWith("h-test", "RULE_EXCLUDED", 101);
    expect(downloadState.records.get(101)?.adopted).toBe(true);
    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "late routing exclusion could not cancel download",
      expect.stringContaining("already complete"),
      { privateContext: true },
    );
  });

  test.each([
    {
      name: "the download already completed",
      result: [{ id: 101, state: "complete" } as browser.downloads.DownloadItem],
      logMessage: "late routing cancellation did not stop download",
      logData: { state: "complete", error: undefined },
    },
    {
      name: "the download already failed",
      result: [
        {
          id: 101,
          state: "interrupted",
          error: "NETWORK_FAILED",
        } as browser.downloads.DownloadItem,
      ],
      logMessage: "late routing cancellation did not stop download",
      logData: { state: "interrupted", error: "NETWORK_FAILED" },
    },
    {
      name: "the browser state cannot be read",
      result: new Error("search unavailable"),
      logMessage: "late routing cancellation could not be verified",
      logData: expect.stringContaining("search unavailable"),
    },
  ])("does not claim a late exclusion when $name", async ({ result, logMessage, logData }) => {
    setCurrentBrowser("CHROME");
    options.notifyOnRuleMatch = true;
    const exclusionRule = routingRule("finalfilename");
    options.filenamePatterns = [exclusionRule];
    vi.mocked(router.matchRulesDetailed).mockImplementation((_rules, info) =>
      info.resolvedFilename === "too-late.bin"
        ? {
            outcome: "exclude",
            rule: exclusionRule,
            destination: null,
            fetch: null,
            rename: null,
            tabAction: null,
          }
        : null,
    );
    const state = makeState({ info: { url: "https://example.com/download" } });

    const { launch } = await startFilenameResolvedLaunch(state);
    vi.mocked(global.browser.downloads.search).mockReset();
    if (result instanceof Error) {
      vi.mocked(global.browser.downloads.search).mockRejectedValue(result);
    } else {
      vi.mocked(global.browser.downloads.search).mockResolvedValue(result);
    }
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "too-late.bin",
      },
      vi.fn(),
    );

    await vi.waitFor(() => expect(global.browser.downloads.cancel).toHaveBeenCalledWith(101));
    await vi.waitFor(() =>
      expect(global.browser.downloads.search).toHaveBeenCalledWith({ id: 101 }),
    );
    await launch;
    expect(SaveHistory.setHistoryStatus).not.toHaveBeenCalledWith("h-test", "RULE_EXCLUDED", 101);
    expect(downloadState.records.get(101)?.adopted).toBe(true);
    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();
    expect(Log.addLogEntry).toHaveBeenCalledWith(logMessage, logData);
  });

  test("contains a session cleanup failure after canceling a late exclusion", async () => {
    setCurrentBrowser("CHROME");
    const exclusionRule = routingRule("finalfilename");
    options.filenamePatterns = [exclusionRule];
    vi.mocked(router.matchRulesDetailed).mockImplementation((_rules, info) =>
      info.resolvedFilename === "excluded.bin"
        ? {
            outcome: "exclude",
            rule: exclusionRule,
            destination: null,
            fetch: null,
            rename: null,
            tabAction: null,
          }
        : null,
    );
    const state = makeState({ info: { url: "https://example.com/download" } });
    const { launch } = await startFilenameResolvedLaunch(state);
    vi.mocked(SessionState.updateSession).mockRejectedValueOnce(new Error("session full"));

    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "excluded.bin",
      },
      vi.fn(),
    );

    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "late routing cancellation cleanup failed",
        expect.stringContaining("session full"),
      ),
    );
    await launch;
    expect(downloadState.records.get(101)?.adopted).toBe(false);
    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "RULE_EXCLUDED", 101);
  });

  test("records a late exclusion when its tracking record is already gone", async () => {
    setCurrentBrowser("CHROME");
    const exclusionRule = routingRule("finalfilename");
    options.filenamePatterns = [exclusionRule];
    vi.mocked(router.matchRulesDetailed).mockImplementation((_rules, info) =>
      info.resolvedFilename === "excluded.bin"
        ? {
            outcome: "exclude",
            rule: exclusionRule,
            destination: null,
            fetch: null,
            rename: null,
            tabAction: null,
          }
        : null,
    );
    const state = makeState({ info: { url: "https://example.com/download" } });
    const { launch } = await startFilenameResolvedLaunch(state);
    await vi.waitFor(() => expect(downloadState.records.has(101)).toBe(true));
    downloadState.records.delete(101);
    sessionStore.siDownloads = {};

    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "excluded.bin",
      },
      vi.fn(),
    );

    await vi.waitFor(() => expect(global.browser.downloads.cancel).toHaveBeenCalledWith(101));
    await launch;
    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "RULE_EXCLUDED", 101);
    expect(downloadState.records.has(101)).toBe(false);
  });

  test("records a late exclusion when its tracking lookup fails", async () => {
    setCurrentBrowser("CHROME");
    const exclusionRule = routingRule("finalfilename");
    options.filenamePatterns = [exclusionRule];
    vi.mocked(router.matchRulesDetailed).mockImplementation((_rules, info) =>
      info.resolvedFilename === "excluded.bin"
        ? {
            outcome: "exclude",
            rule: exclusionRule,
            destination: null,
            fetch: null,
            rename: null,
            tabAction: null,
          }
        : null,
    );
    const state = makeState({ info: { url: "https://example.com/download" } });
    const { launch } = await startFilenameResolvedLaunch(state);
    await vi.waitFor(() => expect(downloadState.records.has(101)).toBe(true));
    downloadState.records.delete(101);
    vi.mocked(SessionState.getSession).mockRejectedValueOnce(new Error("session unavailable"));

    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "excluded.bin",
      },
      vi.fn(),
    );

    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "late routing cancellation lookup failed",
        expect.stringContaining("session unavailable"),
      ),
    );
    await launch;
    expect(global.browser.downloads.cancel).toHaveBeenCalledTimes(1);
    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "RULE_EXCLUDED", 101);
  });

  test("resolves MIME only when Chrome's final filename loses its extension", async () => {
    setCurrentBrowser("CHROME");
    options.appendMimeExtension = true;
    options.routeSkipUnmatched = true;
    options.filenamePatterns = [routingRule("actualfileext")];
    vi.spyOn(Variable, "resolveMime").mockResolvedValue("application/pdf");
    vi.spyOn(Variable, "mimeToExtension").mockReturnValue("pdf");
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.filename?.endsWith(".pdf") || info.mimeExtension === "pdf" ? "pdf/:filename:" : null,
    );
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { url: "https://example.com/file.pdf" },
    });

    const { launch } = await startFilenameResolvedLaunch(state);
    expect(Variable.resolveMime).not.toHaveBeenCalled();

    const suggest = vi.fn();
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "server-name",
      },
      suggest,
    );

    await vi.waitFor(() => expect(Variable.resolveMime).toHaveBeenCalledWith(state.info));
    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(
        expect.objectContaining({ filename: "downloads/pdf/server-name.pdf" }),
      ),
    );
    await launch;
  });

  // Planning order is not launch order: a save whose plan awaits a HEAD can be
  // overtaken by a later save of the same URL. Chrome fires the filename event
  // per downloads.download call, so each event must reach the save that made it.
  test("names same-URL saves by launch order when a later plan launches first", async () => {
    setCurrentBrowser("CHROME");
    options.filenamePatterns = [routingRule("mime"), routingRule("filename")];
    let releaseFirstMime: ((mime: string) => void) | undefined;
    vi.spyOn(Variable, "resolveMime")
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            releaseFirstMime = resolve;
          }),
      )
      .mockResolvedValue("image/png");
    const url = "https://example.com/same.png";
    const suggestions: unknown[] = [];
    let nextId = 300;
    vi.mocked(hostBrowser.downloads.download).mockImplementation(async () => {
      const id = nextId++;
      capturedListener(
        { id, byExtensionId: global.browser.runtime.id, url, filename: "same.png" },
        (suggestion?: unknown) => suggestions.push(suggestion),
      );
      return id;
    });
    const first = makeState({ path: new Path.Path("first"), info: { url } });
    const second = makeState({ path: new Path.Path("second"), info: { url } });

    const firstLaunch = Download.renameAndDownload(first);
    await vi.waitFor(() => expect(releaseFirstMime).toBeTypeOf("function"));
    const secondLaunch = Download.renameAndDownload(second);
    await expect(secondLaunch).resolves.toEqual({ status: "started", downloadId: 300 });
    expect(suggestions).toEqual([expect.objectContaining({ filename: "second/same.png" })]);

    releaseFirstMime?.("image/png");
    await expect(firstLaunch).resolves.toEqual({ status: "started", downloadId: 301 });
    expect(suggestions).toEqual([
      expect.objectContaining({ filename: "second/same.png" }),
      expect.objectContaining({ filename: "first/same.png" }),
    ]);
    expect(Download.downloadRuntime.pendingStates.has(url)).toBe(false);
  });

  // A failed direct launch falls back to fetching the file. While that fetch
  // runs, the failed attempt has no filename event coming, so a same-URL save
  // launched meanwhile must not queue behind it and take its name.
  test("names a same-URL save launched while an earlier save falls back to fetch", async () => {
    setCurrentBrowser("CHROME");
    const url = "https://example.com/same.png";
    let releaseFetch: ((response: Response) => void) | undefined;
    vi.mocked(global.fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          releaseFetch = resolve;
        }),
    );
    const suggestions: unknown[] = [];
    let nextId = 400;
    vi.mocked(hostBrowser.downloads.download)
      .mockImplementationOnce(() => Promise.reject(new Error("denied")))
      .mockImplementation(async (downloadOptions) => {
        const id = nextId++;
        capturedListener(
          {
            id,
            byExtensionId: global.browser.runtime.id,
            url: downloadOptions.url,
            filename: "same.png",
          },
          (suggestion?: unknown) => suggestions.push(suggestion),
        );
        return id;
      });
    // Separate History rows, so the second save's transfer cannot cancel the first.
    vi.mocked(SaveHistory.addHistoryEntry)
      .mockReturnValueOnce("h-first")
      .mockReturnValueOnce("h-second");
    const first = makeState({ path: new Path.Path("first"), info: { url } });
    const second = makeState({ path: new Path.Path("second"), info: { url } });

    const firstLaunch = Download.renameAndDownload(first);
    await vi.waitFor(() => expect(releaseFetch).toBeTypeOf("function"));
    await expect(Download.renameAndDownload(second)).resolves.toEqual({
      status: "started",
      downloadId: 400,
    });
    expect(suggestions).toEqual([expect.objectContaining({ filename: "second/same.png" })]);

    releaseFetch?.(new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }));
    await expect(firstLaunch).resolves.toEqual({ status: "started", downloadId: 401 });
    expect(suggestions).toEqual([
      expect.objectContaining({ filename: "second/same.png" }),
      expect.objectContaining({ filename: "first/same.png" }),
    ]);
    expect(Download.downloadRuntime.pendingStates.has(url)).toBe(false);
  });

  // The persisted state carries an optional filename, so a record written by an
  // older version can come back without one. Recovering it against a download
  // Chrome also resolved namelessly leaves the MIME type as the only thing to
  // route on, rather than a name to test for an extension.
  test("resolves MIME when a recovered route and Chrome both have no filename", async () => {
    setCurrentBrowser("CHROME");
    options.appendMimeExtension = true;
    options.routeSkipUnmatched = true;
    options.filenamePatterns = [routingRule("actualfileext")];
    vi.spyOn(Variable, "mimeToExtension").mockReturnValue("pdf");
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.mimeExtension === "pdf" ? "pdf/" : null,
    );
    let resolveDownload!: (downloadId: number) => void;
    global.browser.downloads.download = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { url: "https://example.com/download" },
    });

    const launch = Download.renameAndDownload(state);
    await vi.waitFor(() => expect(sessionStore.siDeferredRoutes).toBeDefined());
    await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());
    discardRoutingResolution(state);
    // An older record simply never stored the field.
    for (const entry of Object.values<any>(sessionStore.siDeferredRoutes))
      for (const record of [entry].flat()) delete record.state.info.filename;
    Download.downloadRuntime.pendingStates.clear();

    const suggest = vi.fn();
    capturedListener(
      { id: 101, byExtensionId: global.browser.runtime.id, url: state.info.url, filename: "" },
      suggest,
    );

    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(expect.objectContaining({ filename: "downloads/pdf" })),
    );
    resolveDownload(101);
    await launch;
  });

  test("re-evaluates an automatic destination with Chrome's server filename", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState({
      path: new Path.Path("."),
      scratch: { routeTemplateRaw: "automatic/:filename:" },
      info: {
        context: "AUTO",
        pageUrl: "https://gallery.example/",
        url: "https://cdn.example/file.pdf",
      },
    });

    const launch = Download.renameAndDownload(state);
    await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());
    const suggest = vi.fn();
    expect(
      capturedListener(
        {
          id: 101,
          byExtensionId: global.browser.runtime.id,
          url: state.info.url,
          filename: "server-name.pdf",
        },
        suggest,
      ),
    ).toBe(true);

    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(
        expect.objectContaining({ filename: "automatic/server-name.pdf" }),
      ),
    );
    await launch;
    expect(router.matchRules).not.toHaveBeenCalled();
  });

  test("preserves deferred exclusive rejection across a service-worker restart", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.filenamePatterns = [routingRule("actualfileext")];
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.filename === "file.pdf" ? "pdf/:filename:" : null,
    );
    const cancel = vi.fn(() => Promise.resolve());
    global.browser.downloads.cancel = cancel;
    let resolveDownload!: (downloadId: number) => void;
    global.browser.downloads.download = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { url: "https://example.com/file.pdf" },
    });

    const launch = Download.renameAndDownload(state);
    await vi.waitFor(() => expect(sessionStore.siDeferredRoutes).toBeDefined());
    await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());
    discardRoutingResolution(state);
    Download.downloadRuntime.pendingStates.clear();

    const suggest = vi.fn();
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "server-name.exe",
      },
      suggest,
    );

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(101));
    expect(suggest).toHaveBeenCalledWith();
    resolveDownload(101);
    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    await vi.waitFor(() => expect(sessionStore.siDeferredRoutes).toEqual({}));
  });

  test("recovers a private legacy deferred exclusion without canceling it twice", async () => {
    setCurrentBrowser("CHROME");
    options.notifyOnRuleMatch = true;
    options.routeSkipUnmatched = true;
    const exclusionRule = routingRule("finalfilename");
    options.filenamePatterns = [exclusionRule];
    vi.mocked(router.matchRulesDetailed).mockImplementation((_rules, info) =>
      info.resolvedFilename === "excluded.bin"
        ? {
            outcome: "exclude",
            rule: exclusionRule,
            destination: null,
            fetch: null,
            rename: null,
            tabAction: null,
          }
        : null,
    );
    const cancel = vi.fn(() => Promise.resolve());
    global.browser.downloads.cancel = cancel;
    let resolveDownload!: (downloadId: number) => void;
    global.browser.downloads.download = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const state = makeState({ info: { url: "https://example.com/legacy" } });

    const launch = Download.renameAndDownload(state);
    await vi.waitFor(() => expect(sessionStore.siDeferredRoutes).toBeDefined());
    await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());
    discardRoutingResolution(state);
    for (const entry of Object.values<any>(sessionStore.siDeferredRoutes)) {
      for (const record of [entry].flat()) delete record.state.info.url;
    }
    Download.downloadRuntime.pendingStates.clear();

    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "excluded.bin",
        incognito: true,
      },
      vi.fn(),
    );

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(101));
    await vi.waitFor(() =>
      expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
        "routeActionExcluded",
        "notificationPrivateRuleExcludedMessage",
        false,
        Notifier.EXTENSION_NOTIFICATION_STREAMS.ROUTE_MATCH,
        { privateContext: true },
      ),
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    resolveDownload(101);
    await launch;
    await vi.waitFor(() => expect(sessionStore.siDeferredRoutes).toEqual({}));
  });

  test("recovers an automatic destination after a service-worker restart", async () => {
    setCurrentBrowser("CHROME");
    let resolveDownload!: (downloadId: number) => void;
    global.browser.downloads.download = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const state = makeState({
      path: new Path.Path("."),
      scratch: { routeTemplateRaw: "automatic/:filename:" },
      info: {
        context: "AUTO",
        pageUrl: "https://gallery.example/",
        url: "https://cdn.example/file.pdf",
      },
    });

    const launch = Download.renameAndDownload(state);
    await vi.waitFor(() => expect(sessionStore.siDeferredRoutes).toBeDefined());
    Download.downloadRuntime.pendingStates.clear();
    discardRoutingResolution(state);

    const suggest = vi.fn();
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "server-name.pdf",
      },
      suggest,
    );

    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith(
        expect.objectContaining({ filename: "automatic/server-name.pdf" }),
      ),
    );
    resolveDownload(101);
    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    await vi.waitFor(() => expect(sessionStore.siDeferredRoutes).toEqual({}));
  });

  test("fails closed when exclusive routing has nothing to prove the route held", async () => {
    // An isolated private download persists nothing, so a restart leaves no name and no
    // deferred recovery: the mandatory route cannot be shown to have matched,
    // and guessing a destination is what routeSkipUnmatched exists to refuse.
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    const url = "https://example.com/unrecoverable-download";
    const cancel = vi.fn(() => Promise.resolve());
    global.browser.downloads.cancel = cancel;

    const suggest = vi.fn();
    expect(
      capturedListener(
        {
          id: 101,
          byExtensionId: global.browser.runtime.id,
          url,
          filename: "server-name.exe",
          incognito: true,
        },
        suggest,
      ),
    ).toBe(true);

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(101));
    expect(suggest).toHaveBeenCalledWith();
  });

  test("honours a stamped filename when exclusive routing is on", async () => {
    // The mirror of the case above. resolveDownloadPlan never starts a download
    // that needs a route and lacks one, and safeFilenameMap only returns names
    // this version stamped — so a name recovered here is proof the route already
    // matched. Cancelling it discarded a correctly-routed save and reported it
    // to the user as a rule miss.
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    const url = "https://example.com/recoverable-download";
    sessionStore.siFinalFilenames = {
      version: 1,
      names: { [url]: "downloads/server-name.exe" },
    };
    const cancel = vi.fn(() => Promise.resolve());
    global.browser.downloads.cancel = cancel;

    const suggest = vi.fn();
    capturedListener(
      { id: 102, byExtensionId: global.browser.runtime.id, url, filename: "server-name.exe" },
      suggest,
    );

    await vi.waitFor(() =>
      expect(suggest).toHaveBeenCalledWith({
        filename: "downloads/server-name.exe",
        conflictAction: "uniquify",
      }),
    );
    expect(cancel).not.toHaveBeenCalled();
  });

  test("does not report a route miss when Chrome refuses its late cancellation", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.notifyOnFailure = true;
    options.filenamePatterns = [routingRule("actualfileext")];
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.filename === "file.pdf" ? "pdf/:filename:" : null,
    );
    const cancel = vi.fn(() => Promise.reject(new Error("already stopped")));
    global.browser.downloads.cancel = cancel;
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { url: "https://example.com/file.pdf" },
    });

    const { launch } = await startFilenameResolvedLaunch(state);

    const suggest = vi.fn();
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "server-name.exe",
      },
      suggest,
    );

    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(101));
    await expect(launch).resolves.toEqual({ status: "started", downloadId: 101 });
    expect(suggest).toHaveBeenCalledWith();
    expect(SaveHistory.setHistoryStatus).not.toHaveBeenCalledWith("h-test", "RULE_NO_MATCH", 101);
    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();
    expect(downloadState.records.get(101)?.adopted).toBe(true);
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "late routing rejection could not cancel download",
      expect.stringContaining("already stopped"),
    );
  });

  test("contains a History failure after canceling a late route miss", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.notifyOnFailure = true;
    options.filenamePatterns = [routingRule("actualfileext")];
    vi.mocked(router.matchRules).mockImplementation((_rules, info) =>
      info.filename === "file.pdf" ? "pdf/:filename:" : null,
    );
    vi.mocked(SaveHistory.setHistoryStatus).mockRejectedValue(new Error("history unavailable"));
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { url: "https://example.com/file.pdf" },
    });

    const { launch } = await startFilenameResolvedLaunch(state);
    capturedListener(
      {
        id: 101,
        byExtensionId: global.browser.runtime.id,
        url: state.info.url,
        filename: "server-name.exe",
      },
      vi.fn(),
    );

    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "route-miss history update failed",
        expect.stringContaining("history unavailable"),
      ),
    );
    await launch;
    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "notificationRuleMatchFailedExclusiveTitle",
      "notificationRuleMatchFailedExclusiveMessage",
      true,
      "route-miss",
      { privateContext: false },
    );
  });

  test("truncates a data URL in a deferred route-miss notification", async () => {
    setCurrentBrowser("CHROME");
    options.routeSkipUnmatched = true;
    options.notifyOnFailure = true;
    options.filenamePatterns = [routingRule("actualfileext")];
    vi.mocked(router.matchRules).mockReturnValue(null);
    const getMessage = vi.fn((key: string) => key);
    (global.browser.i18n as any).getMessage = getMessage;
    const url = `data:image/png;base64,${"B".repeat(4000)}`;
    const state = makeState({ path: new Path.Path("downloads"), info: { url } });

    await Download.renameAndDownload(state);
    capturedListener(
      {
        id: 102,
        byExtensionId: global.browser.runtime.id,
        url,
        filename: "server-name.exe",
      },
      vi.fn(),
    );

    await vi.waitFor(() =>
      expect(getMessage).toHaveBeenCalledWith("notificationRuleMatchFailedExclusiveMessage", [
        "data:image/png;base64,…",
      ]),
    );
    expect(getMessage.mock.calls.flatMap((call) => call.slice(1)).join(" ")).not.toContain(url);
  });

  test("does not identify a private item in a deferred route-miss notification", async () => {
    setCurrentBrowser("CHROME");
    options.persistPrivateActivity = true;
    options.routeSkipUnmatched = true;
    options.notifyOnFailure = true;
    options.filenamePatterns = [routingRule("actualfileext")];
    vi.mocked(router.matchRules).mockReturnValue(null);
    const url = "https://private.example/secret.png";
    const state = makeState({
      path: new Path.Path("downloads"),
      info: { currentTab: { incognito: true }, url },
    });
    let resolveDownload!: (downloadId: number) => void;
    global.browser.downloads.download = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          resolveDownload = resolve;
        }),
    );

    const launch = Download.renameAndDownload(state);
    await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());
    capturedListener(
      {
        id: 102,
        byExtensionId: global.browser.runtime.id,
        url,
        filename: "server-name.exe",
      },
      vi.fn(),
    );

    await vi.waitFor(() =>
      expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
        "notificationRuleMatchFailedExclusiveTitle",
        "notificationPrivateRuleMatchFailedMessage",
        true,
        "route-miss",
        { privateContext: true },
      ),
    );
    resolveDownload(102);
    await launch;
  });

  test("keeps the state's filename when the download item has none", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState();

    await Download.renameAndDownload(state);

    const suggest = vi.fn();
    capturedListener(
      { byExtensionId: global.browser.runtime.id, url: state.info.url, filename: undefined },
      suggest,
    );

    expect(suggest).toHaveBeenCalledWith({
      filename: "downloads/file.png",
      conflictAction: "uniquify",
    });
  });

  test("recreates missing state info from the download item", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState();

    await Download.renameAndDownload(state);

    const url = state.info.url;
    // Clearing info simulates a queued state that lost its metadata before the event.
    delete state.info;

    const suggest = vi.fn();
    const returned = capturedListener(
      { byExtensionId: global.browser.runtime.id, url, filename: "item.bin" },
      suggest,
    );

    expect(returned).toBe(false);
    expect(state.info).toEqual({ filename: "item.bin", resolvedFilename: "item.bin" });
    expect(suggest).toHaveBeenCalledWith({
      filename: "downloads/item.bin",
      conflictAction: "uniquify",
    });
  });

  test("remembers a numeric download id on the synchronous filename path", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState();
    await Download.renameAndDownload(state);
    const suggest = vi.fn();

    expect(
      capturedListener(
        {
          id: 202,
          byExtensionId: global.browser.runtime.id,
          url: state.info.url,
          filename: "file.png",
        },
        suggest,
      ),
    ).toBe(false);

    expect(Download.downloadRuntime.finalFilenamesByDownloadId.get(202)).toBe("downloads/file.png");
  });
});

describe("concurrent downloads (pendingStates)", () => {
  let concurrentDownload: any;
  let listener: any;

  beforeEach(async () => {
    vi.resetModules();
    setCurrentBrowser("CHROME");
    global.chrome = {
      downloads: { onDeterminingFilename: { addListener: vi.fn() } },
    } as any;
    Object.assign(hostBrowser, {
      runtime: { id: "self-extension-id" },
      downloads: { download: vi.fn(() => Promise.resolve(1)) },
      // The file-level beforeEach of earlier describes touches these
      i18n: { getMessage: vi.fn((k: string) => k) },
      // No storage.session: SessionState.available() is false, so the real
      // session wrapper no-ops (these tests don't assert persistence)
      storage: { local: {} },
    } as any);
    global.browser = hostBrowser;

    // A fresh module graph (real deps at their defaults): filenamePatterns "" so
    // nothing routes, conflictAction "uniquify", and the identity-ish real Path.
    // Register onDeterminingFilename from this fresh instance before capture.
    const dl = await import("../../src/downloads/download.ts");
    const dlExecution = await import("../../src/downloads/download-execution.ts");
    const dlRuntimeInstance = await import("../../src/downloads/download-runtime-instance.ts");
    const { configureDownloadPorts: configureFreshDownloadPorts } =
      await import("../../src/downloads/ports.ts");
    const { backgroundRuntime: freshRuntime } = await import("../../src/background/runtime.ts");
    const freshHistory = await import("../../src/background/history.ts");
    const freshLog = await import("../../src/background/log.ts");
    configureFreshDownloadPorts({
      runtime: freshRuntime,
      history: {
        add: (...a: Parameters<typeof freshHistory.addHistoryEntry>) =>
          freshHistory.addHistoryEntry(...a),
        patch: (...a: Parameters<typeof freshHistory.patchHistoryEntry>) =>
          freshHistory.patchHistoryEntry(...a),
        patchStrict: (...a: Parameters<typeof freshHistory.patchHistoryEntryStrict>) =>
          freshHistory.patchHistoryEntryStrict(...a),
        setDownloadId: (...a: Parameters<typeof freshHistory.setHistoryDownloadId>) =>
          freshHistory.setHistoryDownloadId(...a),
        setStatus: (...a: Parameters<typeof freshHistory.setHistoryStatus>) =>
          freshHistory.setHistoryStatus(...a),
        setStatusStrict: (...a: Parameters<typeof freshHistory.setHistoryStatusStrict>) =>
          freshHistory.setHistoryStatusStrict(...a),
        entries: () => freshHistory.getHistoryEntries(),
        hasCompletedUrl: (...a: Parameters<typeof freshHistory.hasCompletedHistoryUrl>) =>
          freshHistory.hasCompletedHistoryUrl(...a),
        anchorStartTime: (...a: Parameters<typeof freshHistory.anchorHistoryDownloadStartTime>) =>
          freshHistory.anchorHistoryDownloadStartTime(...a),
      },
      log: {
        add: (...args: Parameters<typeof freshLog.addLogEntry>) => freshLog.addLogEntry(...args),
      },
      retry: dl.retryViaFetch,
      sourceSidecar: () => Promise.resolve(),
    });
    concurrentDownload = { ...dlExecution, ...dlRuntimeInstance, ...dl };
    dl.registerDownloadListener();
    [[listener]] = vi.mocked(
      (global.chrome as any).downloads.onDeterminingFilename.addListener,
    ).mock.calls;
  });

  const makeConcurrentState = (url: string, dir: string, name: string) => ({
    path: { finalize: () => dir },
    scratch: {},
    info: { url, suggestedFilename: name, pageUrl: `https://page/${dir}`, modifiers: [] },
  });

  test("overlapping downloads each resolve to their own filename", () => {
    // B starts before A's onDeterminingFilename fires: with a single global
    // slot, A would be suggested B's path
    concurrentDownload.renameAndDownload(makeConcurrentState("https://x/a.png", "dirA", "a.png"));
    concurrentDownload.renameAndDownload(makeConcurrentState("https://x/b.png", "dirB", "b.png"));

    const suggestA = vi.fn();
    listener({ byExtensionId: "self-extension-id", url: "https://x/a.png" }, suggestA);
    expect(suggestA).toHaveBeenCalledWith(expect.objectContaining({ filename: "dirA/a.png" }));

    const suggestB = vi.fn();
    listener({ byExtensionId: "self-extension-id", url: "https://x/b.png" }, suggestB);
    expect(suggestB).toHaveBeenCalledWith(expect.objectContaining({ filename: "dirB/b.png" }));
  });

  test("same-URL downloads are consumed in request order", () => {
    concurrentDownload.downloadRuntime.rememberPendingState(
      makeConcurrentState("https://x/same.png", "dirA", "a.png"),
    );
    concurrentDownload.downloadRuntime.rememberPendingState(
      makeConcurrentState("https://x/same.png", "dirB", "b.png"),
    );

    const suggestA = vi.fn();
    listener(
      { byExtensionId: "self-extension-id", url: "https://x/same.png", filename: "a.png" },
      suggestA,
    );
    expect(suggestA).toHaveBeenCalledWith(expect.objectContaining({ filename: "dirA/a.png" }));

    const suggestB = vi.fn();
    listener(
      { byExtensionId: "self-extension-id", url: "https://x/same.png", filename: "b.png" },
      suggestB,
    );
    expect(suggestB).toHaveBeenCalledWith(expect.objectContaining({ filename: "dirB/b.png" }));
  });

  test("consumed entries are removed and the map stays bounded", () => {
    concurrentDownload.renameAndDownload(makeConcurrentState("https://x/a.png", "dirA", "a.png"));
    listener({ byExtensionId: "self-extension-id", url: "https://x/a.png" }, vi.fn());
    expect(concurrentDownload.downloadRuntime.pendingStates.has("https://x/a.png")).toBe(false);

    for (let i = 0; i < 60; i += 1) {
      concurrentDownload.downloadRuntime.rememberPendingState(
        makeConcurrentState(`https://x/${i}.png`, "d", `${i}.png`),
      );
    }
    expect(concurrentDownload.downloadRuntime.pendingStates.size).toBe(60);
  });

  test("bounds queued attempts even when every request uses the same URL", () => {
    for (let i = 0; i < 60; i += 1) {
      concurrentDownload.downloadRuntime.rememberPendingState(
        makeConcurrentState("https://x/same.png", "d", `${i}.png`),
      );
    }
    expect(concurrentDownload.downloadRuntime.pendingStates.get("https://x/same.png")?.length).toBe(
      60,
    );
  });
});

// A state without a URL makes the real renameAndDownload reject in planning
// (requireDownloadUrl); launchDownload's containment is exercised without
// stubbing same-module pipeline internals.
describe("launchDownload (fire-and-forget with a user-facing failure)", () => {
  test("swallows a pipeline rejection, logging and reporting it to the user", async () => {
    await expect(
      Download.launchDownload(makeState({ info: { suggestedFilename: "x.png", url: undefined } })),
    ).resolves.toEqual({ status: "failed" });

    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "renameAndDownload failed",
      expect.stringContaining("Download URL is required"),
    );
    expect(Notifier.reportDownloadFailure).toHaveBeenCalledWith(
      "x.png",
      expect.stringContaining("Download URL is required"),
    );
  });

  test("keeps a rejected source-sidecar launch quiet", async () => {
    await expect(
      Download.launchDownload(
        makeState({ info: { context: DOWNLOAD_TYPES.SIDECAR, url: undefined } }),
      ),
    ).resolves.toEqual({ status: "failed" });

    expect(Notifier.reportDownloadFailure).not.toHaveBeenCalled();
  });

  test("reports nothing on a successful pipeline run", async () => {
    const result = await Download.launchDownload(makeState());

    expect(result.status).toBe("started");
    expect(Notifier.reportDownloadFailure).not.toHaveBeenCalled();
  });

  test("keeps a private launch failure out of the shared log", async () => {
    await Download.launchDownload(
      makeState({
        info: { currentTab: { incognito: true }, suggestedFilename: undefined, url: undefined },
      }),
    );

    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "renameAndDownload failed",
      expect.stringContaining("Download URL is required"),
      { privateContext: true },
    );
    expect(Notifier.reportDownloadFailure).toHaveBeenCalledWith(
      "",
      expect.stringContaining("Download URL is required"),
      { privateContext: true },
    );
  });
});

describe("terminal browserDownload failure surfaces to the user", () => {
  test("keeps the armed routing wait across the fetch fallback", async () => {
    setCurrentBrowser("CHROME");
    let resolveFallbackDownload!: (downloadId: number) => void;
    const download = vi
      .fn()
      .mockImplementationOnce(() => Promise.reject(new Error("denied")))
      .mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolveFallbackDownload = resolve;
          }),
      );
    (global.browser.downloads as any).download = download;
    const state = makeState({
      path: new Path.Path("."),
      scratch: { routeTemplateRaw: "automatic/:filename:" },
      info: { url: "https://cdn.example/file.pdf" },
    });

    let settled = false;
    const launch = Download.renameAndDownload(state).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
    resolveFallbackDownload(202);
    await vi.waitFor(() =>
      expect(SaveHistory.setHistoryDownloadId).toHaveBeenCalledWith("h-test", 202),
    );
    await Promise.resolve();
    await Promise.resolve();
    // The fallback's own filename event has not fired yet, so the persisted
    // template is still undecided and the save must not report post-start
    // effects — the first attempt's discarded wait must have been re-armed.
    expect(settled).toBe(false);

    const [fallbackOptions] = download.mock.calls[1]!;
    const suggest = vi.fn();
    capturedListener(
      {
        id: 202,
        byExtensionId: global.browser.runtime.id,
        url: (fallbackOptions as { url: string }).url,
        filename: "file.pdf",
      },
      suggest,
    );
    await expect(launch).resolves.toEqual({ status: "started", downloadId: 202 });
  });

  test("reports a failure when downloads.download rejects and the fallback is off", async () => {
    setCurrentBrowser("CHROME");
    options.fallbackFetch = false;
    (global.browser.downloads as any).download = vi.fn(() =>
      Promise.reject(new Error("disk full")),
    );

    await Download.renameAndDownload(makeState());

    expect(Notifier.reportDownloadFailure).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining("disk full"),
    );
    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "DOWNLOAD_API_FAILED");
  });

  test("does not report a rule match after a terminal browser rejection", async () => {
    setCurrentBrowser("CHROME");
    options.fallbackFetch = false;
    options.notifyOnRuleMatch = true;
    options.filenamePatterns = [routingRule()];
    vi.mocked(router.matchRules).mockReturnValue("matched/file.png");
    (global.browser.downloads as any).download = vi.fn(() => Promise.reject(new Error("denied")));

    await Download.renameAndDownload(makeState());

    expect(Notifier.createExtensionNotification).not.toHaveBeenCalled();
  });

  test("marks a private browser rejection for generic notification copy", async () => {
    setCurrentBrowser("CHROME");
    options.fallbackFetch = false;
    vi.mocked(global.browser.downloads.download).mockRejectedValue(new Error("private disk path"));
    const state = makeState({ info: { currentTab: { incognito: true } } });

    await Download.renameAndDownload(state);

    expect(Notifier.reportDownloadFailure).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining("private disk path"),
      { privateContext: true },
    );
  });
});

describe("owned object URL lifecycle", () => {
  test("drops a late filename result when its browser download terminates", () => {
    Download.downloadRuntime.finalFilenamesByDownloadId.set(403, "late/file.png");

    capturedDownloadChangedListener({ id: 403, error: { current: "NETWORK_FAILED" } });

    expect(Download.downloadRuntime.finalFilenamesByDownloadId.has(403)).toBe(false);
  });

  test("revokes an owned object URL when its browser download terminates", () => {
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    Download.downloadRuntime.ownedObjectUrls.set(404, "blob:owned-download");

    capturedDownloadChangedListener({ id: 404, state: { current: "complete" } });

    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:owned-download");
    expect(Download.downloadRuntime.ownedObjectUrls.has(404)).toBe(false);
  });

  test("ignores nonterminal changes and terminal changes without an object URL", () => {
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    capturedDownloadChangedListener({ id: 1, state: { current: "in_progress" } });
    capturedDownloadChangedListener({ id: 2, error: { current: "NETWORK_FAILED" } });

    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });
});

describe("private browsing persistence", () => {
  test("keeps private save metadata out of storage behind an anonymous Chrome guard", async () => {
    setCurrentBrowser("CHROME");
    vi.mocked(SaveHistory.addHistoryEntry).mockReturnValue(null);
    const state = makeState({ info: { currentTab: { incognito: true } } });

    await Download.renameAndDownload(state);

    expect(SaveHistory.addHistoryEntry).toHaveBeenCalledWith(expect.any(Object), {
      privateContext: true,
    });
    expect(sessionStore.siPendingDownloads).toBeUndefined();
    expect(sessionStore.siPrivatePendingDownloads).toBe(0);
    expect(sessionStore.siFinalFilenames).toBeUndefined();
    expect(sessionStore.siDownloads?.[101]).toBeUndefined();
    expect(downloadState.records.get(101)).toMatchObject({
      privateContext: true,
      adopted: true,
    });
    expect(SaveHistory.setHistoryDownloadId).not.toHaveBeenCalled();
    expect(Log.addLogEntry).not.toHaveBeenCalledWith("download requested", expect.anything());
    expect(downloaded).not.toHaveBeenCalled();
    expect(backgroundRuntime.lastDownloadState).toBeUndefined();
  });

  test("uses normal local activity and recovery paths after opt-in", async () => {
    setCurrentBrowser("CHROME");
    options.persistPrivateActivity = true;
    const state = makeState({
      info: {
        currentTab: { incognito: true, title: "Private gallery" },
        pageUrl: "https://private.example/gallery/",
        // Remembering private activity never turns webhooks on for it.
        webhookEligible: true,
      },
    });

    await Download.renameAndDownload(state);

    expect(SaveHistory.addHistoryEntry).toHaveBeenCalledWith(
      expect.objectContaining({ private: true }),
      { privateContext: true },
    );
    expect(sessionStore.siPendingDownloads).toBe(0);
    expect(sessionStore.siFinalFilenames).toEqual({ version: 1, names: {} });
    expect(sessionStore.siDownloads[101]).toMatchObject({
      privateContext: true,
      adopted: true,
      webhookEligible: false,
    });
    expect(SaveHistory.setHistoryDownloadId).toHaveBeenCalledWith("h-test", 101);
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "download requested",
      expect.objectContaining({ path: "downloads/file.png" }),
    );
    expect(downloaded).toHaveBeenCalled();
    expect(backgroundRuntime.lastDownloadState?.info.currentTab?.incognito).toBe(true);
  });

  test("keeps recovery enabled when the option is disabled after History admission", async () => {
    setCurrentBrowser("CHROME");
    options.persistPrivateActivity = true;
    const state = makeState({ info: { currentTab: { incognito: true } } });
    const plan = Download.createDownloadPlan(state);
    options.persistPrivateActivity = false;

    await Download.executeBrowserDownload(plan, { url: state.info.url, source: "direct" });

    expect(sessionStore.siPendingDownloads).toBe(0);
    expect(sessionStore.siFinalFilenames).toEqual({ version: 1, names: {} });
    expect(sessionStore.siPrivatePendingDownloads).toBeUndefined();
    expect(sessionStore.siDownloads[101]).toMatchObject({
      historyEntryId: "h-test",
      privateContext: true,
      adopted: true,
    });
  });
});
