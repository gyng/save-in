import {
  browserState,
  Notifier,
  options,
  Log,
  SaveHistory,
  Runtime,
  retryHolder,
  loadNotification,
  adoptedIds,
  seedInheritedPending,
  setupGlobals,
} from "./session.fixture.ts";

describe("notification variants", () => {
  let sessionStore: Record<string, any>;
  let onCreated: any;
  let onChanged: any;

  const install = async (
    opts: Record<string, any>,
    searchResults: (query: any) => any = () => [],
  ) => {
    vi.resetModules();
    vi.useFakeTimers();
    sessionStore = {};
    setupGlobals(sessionStore, searchResults);
    await loadNotification();
    Object.assign(options, opts);
    const [createdHandler] = vi.mocked(global.browser.downloads.onCreated.addListener).mock
      .calls[0]!;
    const [changedHandler] = vi.mocked(global.browser.downloads.onChanged.addListener).mock
      .calls[0]!;
    onCreated = createdHandler;
    onChanged = changedHandler;
  };

  const startTracked = async (item: Record<string, any>) => {
    seedInheritedPending(sessionStore, 1);
    await onCreated(Object.assign({ byExtensionId: "save-in" }, item));
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  test("promptOnFailure re-prompts with saveAs", async () => {
    await install({ notifyOnFailure: false, promptOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

    expect(global.browser.downloads.download).toHaveBeenCalledWith({
      url: "https://x/p.png",
      saveAs: true,
    });
    expect(global.browser.notifications.create).not.toHaveBeenCalled();
  });

  test("lets Chrome's filename listener pass the failure Save As prompt through", async () => {
    await install({ notifyOnFailure: false, promptOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });
    vi.mocked(global.browser.downloads.download).mockResolvedValueOnce(99);
    const { takeUnroutedDownload } = await import("../../../src/downloads/expected-downloads.ts");

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

    // Once the id is known, only that download is passed through.
    expect(takeUnroutedDownload("filename", 98, ["https://x/p.png"])).toBe(false);
    expect(takeUnroutedDownload("filename", 99, [])).toBe(true);
    expect(takeUnroutedDownload("filename", 99, [])).toBe(false);
  });

  test("does not record Chrome's failure Save As prompt as an ordinary browser download", async () => {
    await install({
      notifyOnFailure: false,
      promptOnFailure: true,
      notifyDuration: 1000,
      trackBrowserDownloads: true,
      browserDownloadFiltersEnabled: true,
      browserDownloadFilter: "",
      browserDownloadExcludeFilter: "",
    });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });
    vi.mocked(global.browser.downloads.download).mockResolvedValueOnce(99);
    const addHistoryEntry = vi.spyOn(SaveHistory, "addHistoryEntry");
    const { takeUnroutedDownload } = await import("../../../src/downloads/expected-downloads.ts");

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });
    // Chrome's onCreated omits byExtensionId for the extension's own download.
    await onCreated({ id: 99, filename: "/dl/pic.png", url: "https://x/p.png" });

    expect(addHistoryEntry).not.toHaveBeenCalled();
    expect(sessionStore.siDownloads[99]).toBeUndefined();
    // Each event consumes the mark once; the filename event still has its turn.
    expect(takeUnroutedDownload("created", 99, [])).toBe(false);
    expect(takeUnroutedDownload("filename", 99, [])).toBe(true);
    expect(takeUnroutedDownload("filename", 99, [])).toBe(false);
  });

  test("passes the failure prompt through when its filename event precedes the id", async () => {
    await install({ notifyOnFailure: false, promptOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });
    const { takeUnroutedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    const passedThrough: boolean[] = [];
    vi.mocked(global.browser.downloads.download).mockImplementationOnce(async () => {
      passedThrough.push(
        takeUnroutedDownload("filename", 99, ["https://x/other.png", "https://x/p.png"]),
      );
      return 99;
    });

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

    expect(passedThrough).toEqual([true]);
    expect(takeUnroutedDownload("filename", 99, ["https://x/p.png"])).toBe(false);
  });

  test("leaves no pass-through behind for a rejected or Firefox failure prompt", async () => {
    await install({ notifyOnFailure: false, promptOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });
    vi.mocked(global.browser.downloads.download).mockRejectedValueOnce(new Error("prompt failed"));
    const { takeUnroutedDownload } = await import("../../../src/downloads/expected-downloads.ts");

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });
    expect(takeUnroutedDownload("filename", undefined, ["https://x/p.png"])).toBe(false);

    // Firefox has no filename listener to pass through.
    browserState.current = "FIREFOX";
    await startTracked({ id: 8, filename: "/dl/pic.png", url: "https://x/p.png" });
    await onChanged({ id: 8, error: { current: "NETWORK_FAILED" } });
    expect(global.browser.downloads.download).toHaveBeenCalledTimes(2);
    expect(takeUnroutedDownload("filename", undefined, ["https://x/p.png"])).toBe(false);
  });

  test("promptOnFailure skips partial records without an original URL", async () => {
    await install({ notifyOnFailure: false, promptOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png" });

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

    expect(global.browser.downloads.download).not.toHaveBeenCalled();
  });

  test("contains a rejected failure Save As prompt", async () => {
    await install({ notifyOnFailure: false, promptOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });
    vi.mocked(global.browser.downloads.download).mockRejectedValueOnce(new Error("prompt failed"));

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "failure Save As download failed",
      expect.stringContaining("prompt failed"),
    );
  });

  test("contains offscreen blob release failures", async () => {
    await install({ notifyOnSuccess: false, notifyOnFailure: false });
    const { OffscreenClient } = await import("../../../src/platform/offscreen-client.ts");
    vi.spyOn(OffscreenClient, "release").mockRejectedValue(new Error("release failed"));
    Notifier.expectDownload("https://x/p.png", { offscreenRequestId: "offscreen-1" });
    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "/dl/pic.png",
      url: "https://x/p.png",
    });

    await onChanged({ id: 7, state: { current: "complete", previous: "in_progress" } });

    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "offscreen blob release failed",
      expect.stringContaining("release failed"),
    );
  });

  test("releases one offscreen blob once across concurrent terminal deltas", async () => {
    await install({ notifyOnSuccess: false, notifyOnFailure: false });
    const { OffscreenClient } = await import("../../../src/platform/offscreen-client.ts");
    vi.spyOn(OffscreenClient, "release").mockResolvedValue(false);
    Notifier.expectDownload("https://x/p.png", { offscreenRequestId: "offscreen-once" });
    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "/dl/pic.png",
      url: "https://x/p.png",
    });

    await Promise.all([
      onChanged({ id: 7, state: { current: "complete", previous: "in_progress" } }),
      onChanged({ id: 7, error: { current: "USER_CANCELED" } }),
    ]);

    expect(OffscreenClient.release).toHaveBeenCalledTimes(1);
    expect(OffscreenClient.release).toHaveBeenCalledWith("offscreen-once");
  });

  test("processes concurrent terminal deltas for one download only once", async () => {
    await install({ notifyOnSuccess: false, notifyOnFailure: false });
    browserState.current = "FIREFOX";
    vi.spyOn(SaveHistory, "setHistoryStatus").mockResolvedValue(undefined);
    Notifier.expectDownload("https://x/p.png", { historyEntryId: "h7" });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });
    let resolveRetry!: (started: boolean) => void;
    retryHolder.retry = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRetry = resolve;
        }),
    );

    const terminalEvents = Promise.all([
      onChanged({ id: 7, error: { current: "NETWORK_FAILED" } }),
      onChanged({ id: 7, state: { current: "interrupted", previous: "in_progress" } }),
    ]);
    await vi.waitFor(() => expect(retryHolder.retry).toHaveBeenCalled());
    await Promise.resolve();
    resolveRetry(false);
    await terminalEvents;

    expect(retryHolder.retry).toHaveBeenCalledTimes(1);
    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledTimes(1);
  });

  test("promptOnFailure keeps a Firefox private download off the record", async () => {
    await install({ notifyOnFailure: false, promptOnFailure: true, notifyDuration: 1000 });
    browserState.current = "FIREFOX";
    Notifier.expectDownload("https://private.example/p.png", { privateContext: true });
    await onCreated({
      id: 8,
      incognito: true,
      filename: "/dl/private.png",
      url: "https://private.example/p.png",
    });

    await onChanged({ id: 8, error: { current: "NETWORK_FAILED" } });

    expect(global.browser.downloads.download).toHaveBeenCalledWith({
      url: "https://private.example/p.png",
      saveAs: true,
      incognito: true,
    });
  });

  test("promptOnFailure does not bypass a protected original URL", async () => {
    await install({ notifyOnFailure: false, promptOnFailure: true, notifyDuration: 1000 });
    Notifier.expectDownload("https://x/p.png", {
      url: "https://x/p.png",
      allowOriginalUrlFallback: false,
    });
    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "/dl/pic.png",
      url: "https://x/p.png",
    });

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

    expect(global.browser.downloads.download).not.toHaveBeenCalled();
  });

  test("user-cancelled downloads are untracked without a notification", async () => {
    await install({ notifyOnSuccess: true, notifyOnFailure: true, notifyDuration: 1000 });
    vi.spyOn(SaveHistory, "setHistoryStatus").mockResolvedValue(undefined);
    Notifier.expectDownload("https://x/p.png", { historyEntryId: "h-test" });
    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "/dl/pic.png",
      url: "https://x/p.png",
    });

    await onChanged({ id: 7, error: { current: "USER_CANCELED" } });

    expect(global.browser.notifications.create).not.toHaveBeenCalled();
    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "USER_CANCELED", 7);
    expect(adoptedIds(sessionStore)).toEqual([]);
  });

  test("failures are logged when a Log global is present", async () => {
    await install({ notifyOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

    expect(Log.addLogEntry).toHaveBeenCalledWith("download failed", {
      id: 7,
      error: "NETWORK_FAILED",
    });
  });

  test("Firefox interruptions fall back to a generic error message", async () => {
    await install({ notifyOnFailure: true, notifyDuration: 1000 });
    browserState.current = "FIREFOX";
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });

    await onChanged({ id: 7, state: { current: "interrupted", previous: "in_progress" } });

    expect(Log.addLogEntry).toHaveBeenCalledWith("download failed", { id: 7, error: true });
    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "7",
      expect.objectContaining({ message: "Translated<genericUnknownError>" }),
    );
  });

  test("clears the failure notification after notifyDuration", async () => {
    await install({ notifyOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });

    await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

    expect(global.browser.notifications.clear).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(global.browser.notifications.clear).toHaveBeenCalledWith("7");
  });

  test("download id 0 uses the same clear timer as other notifications", async () => {
    await install({ notifyOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 0, filename: "/dl/pic.png", url: "https://x/p.png" });

    await onChanged({ id: 0, error: { current: "NETWORK_FAILED" } });

    expect(global.browser.notifications.create).toHaveBeenCalledWith("0", expect.anything());
    vi.runAllTimers();
    expect(global.browser.notifications.clear).toHaveBeenCalledWith("0");
  });

  test("successes are logged and pass browser metadata to the notification model", async () => {
    await install({ notifyOnSuccess: true, notifyDuration: 1000 }, () => [
      { id: 7, fileSize: 2500000, mime: "image/png" },
    ]);
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });

    await onChanged({ id: 7, state: { current: "complete", previous: "in_progress" } });

    expect(Log.addLogEntry).toHaveBeenCalledWith("download complete", {
      id: 7,
      filename: "pic.png",
    });
    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "7",
      expect.objectContaining({
        title: "Translated<notificationSuccessTitle> · 2.5 MB · image/png",
        iconUrl: "icons/ic_archive_black_128px.png",
      }),
    );
  });

  test("private success notifications omit identifying file metadata", async () => {
    await install({ notifyOnSuccess: true, notifyDuration: 1000 }, () => [
      { id: 8, fileSize: 2500000, mime: "image/png" },
    ]);
    Notifier.expectDownload("https://private.example/secret.png", { privateContext: true });
    await onCreated({
      id: 8,
      incognito: true,
      filename: "/dl/secret.png",
      url: "https://private.example/secret.png",
    });

    await onChanged({ id: 8, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.downloads.search).not.toHaveBeenCalled();
    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "8",
      expect.objectContaining({
        title: "Translated<notificationSuccessTitle>",
        message: "Translated<notificationPrivateSuccessMessage>",
      }),
    );
    expect(JSON.stringify(vi.mocked(global.browser.notifications.create).mock.calls)).not.toMatch(
      /secret\.png|image\/png|2\.5 MB/,
    );
  });

  test("private failure notifications omit the filename", async () => {
    await install({ notifyOnFailure: true, notifyDuration: 1000 });
    Notifier.expectDownload("https://private.example/secret.png", { privateContext: true });
    await onCreated({
      id: 8,
      incognito: true,
      filename: "/dl/secret.png",
      url: "https://private.example/secret.png",
    });

    await onChanged({ id: 8, error: { current: "FILE_FAILED" } });

    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "8",
      expect.objectContaining({
        title: "Translated<notificationPrivateFailureTitle>",
        message: "Translated<failureFileNotWritten>",
      }),
    );
    expect(JSON.stringify(vi.mocked(global.browser.notifications.create).mock.calls)).not.toContain(
      "secret.png",
    );
  });

  test("notifyOnSuccess false suppresses the success notification", async () => {
    await install({ notifyOnSuccess: false, notifyOnFailure: true, notifyDuration: 1000 });
    await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });

    await onChanged({ id: 7, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.notifications.create).not.toHaveBeenCalled();
    expect(adoptedIds(sessionStore)).toEqual([]);
  });

  test("debug mode logs listener decisions", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      // The "Bad notify duration" preamble died with addNotifications;
      // per-event debug logging remains
      await install({ notifyOnSuccess: true, notifyOnFailure: true });
      Runtime.debug = true;

      await startTracked({ id: 7, filename: "/dl/pic.png", url: "https://x/p.png" });
      await onChanged({ id: 7, error: { current: "NETWORK_FAILED" } });

      await startTracked({ id: 8, filename: "/dl/pic2.png", url: "https://x/p2.png" });
      await onChanged({ id: 8, state: { current: "complete", previous: "in_progress" } });

      const logged = logSpy.mock.calls.map((c) => c[0]!);
      expect(logged).toContain("notification");
      expect(logged).toContain("notification: created failure");
      expect(logged).toContain("notification: created success");
    } finally {
      Runtime.debug = false;
      logSpy.mockRestore();
    }
  });
});
