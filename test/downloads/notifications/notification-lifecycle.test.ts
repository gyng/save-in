import {
  downloadState,
  browserState,
  retryHolder,
  browserLastUsedHolder,
  Notifier,
  options,
  Log,
  SaveHistory,
  Runtime,
  loadNotification,
  adoptedIds,
  seedInheritedPending,
  setupGlobals,
} from "./session.fixture.ts";

describe("download lifecycle notifications", () => {
  let sessionStore: Record<string, any>;
  let onCreated: any;
  let onChanged: any;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    sessionStore = {};
    setupGlobals(sessionStore, () => [{ id: 7, fileSize: 2048, mime: "image/png" }]);

    // loadNotification() registers the download listeners via registerNotifier
    await loadNotification();
    Object.assign(options, {
      notifyOnSuccess: true,
      notifyOnFailure: true,
      notifyDuration: 1000,
      promptOnFailure: false,
      browserDownloadFiltersEnabled: true,
      browserDownloadFilter: "",
      browserDownloadExcludeFilter: "",
    });

    const [createdHandler] = vi.mocked(global.browser.downloads.onCreated.addListener).mock
      .calls[0]!;
    const [changedHandler] = vi.mocked(global.browser.downloads.onChanged.addListener).mock
      .calls[0]!;
    onCreated = createdHandler;
    onChanged = changedHandler;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("tracks a download recorded via the persisted pending flag", async () => {
    // The in-memory expectDownload counter was lost with the old worker;
    // the session flag written before downloads.download() takes over
    seedInheritedPending(sessionStore, 1);

    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "C:\\dl\\pic.png",
      url: "https://x/p.png",
    });

    expect(sessionStore.siPendingDownloads).toBe(0);
    expect(adoptedIds(sessionStore)).toEqual([7]);
  });

  test("does not adopt an unrelated download while this worker's own save is in flight", async () => {
    // No restart happened: the counter is raised only by a save this worker is
    // still handing to downloads.download (on Firefox, through its Save As
    // dialog). A download the user starts meanwhile is not Save In's.
    options.trackBrowserDownloads = true;
    sessionStore.siPendingDownloads = 1;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-browser");

    await onCreated({ id: 70, filename: "C:\\dl\\theirs.png", url: "https://y/theirs.png" });

    expect(adoptedIds(sessionStore)).toEqual([]);
    expect(sessionStore.siDownloads[70]).toMatchObject({ observedBrowserDownload: true });
    expect(history.addHistoryEntry).toHaveBeenCalledWith(
      expect.objectContaining({ mechanism: "browser-download" }),
      { privateContext: false },
    );
    expect(sessionStore.siPendingDownloads).toBe(1);
  });

  test("an event that lost the race to its own start record spends no inherited slot", async () => {
    seedInheritedPending(sessionStore, 1);
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    // executeBrowserDownload dropped its expectation and recorded the item in
    // the same task, before this worker's onCreated handler ran.
    await mergeTrackedDownload(71, { adopted: true, filename: "own.png" });

    await onCreated({ id: 71, filename: "C:\\dl\\own.png", url: "https://x/own.png" });

    expect(sessionStore.siPendingDownloads).toBe(1);
    expect(sessionStore.siNotificationRecovery).toMatchObject({ pendingDownloads: 1 });
    expect(sessionStore.siDownloads[71]).toMatchObject({ filename: "own.png" });
    expect(sessionStore.siDownloads[71]).not.toHaveProperty("currentFilename");
  });

  test("an inherited lease adopts no more items than it inherited", async () => {
    // The lease inherited one request; the second count is this worker's own.
    seedInheritedPending(sessionStore, 1);
    sessionStore.siPendingDownloads = 2;

    await onCreated({ id: 72, filename: "C:\\dl\\a.png", url: "https://x/a.png" });
    await onCreated({ id: 73, filename: "C:\\dl\\b.png", url: "https://x/b.png" });

    expect(adoptedIds(sessionStore)).toEqual([72]);
    expect(sessionStore.siPendingDownloads).toBe(1);
    expect(sessionStore.siNotificationRecovery).toMatchObject({ pendingDownloads: 0 });
  });

  test("an inherited lease adopts nothing once the counter is already settled", async () => {
    seedInheritedPending(sessionStore, 1);
    sessionStore.siPendingDownloads = 0;

    await onCreated({ id: 74, filename: "C:\\dl\\a.png", url: "https://x/a.png" });

    expect(adoptedIds(sessionStore)).toEqual([]);
  });

  test("puts a webhook diagnostic from a completed save in the download log", async () => {
    // The outcome webhook reports through the log the rest of this download
    // already writes to, so a receiver that never heard about the save is
    // explained in the same place as everything else that happened to it.
    Object.assign(options, {
      webhookEnabled: true,
      webhookUrl: "https://hooks.example/save",
      webhookOnComplete: true,
      webhookOnFailed: true,
    });
    vi.mocked(global.browser.permissions.getAll).mockResolvedValue({
      permissions: [],
      origins: [],
      data_collection: [],
    } as any);
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    seedInheritedPending(sessionStore, 1);
    await onCreated({ id: 61, filename: "C:\\dl\\a.png", url: "https://x/a.png" });
    await mergeTrackedDownload(61, { webhookEligible: true });

    await onChanged({ id: 61, state: { current: "complete", previous: "in_progress" } });

    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "webhook skipped: data permission not granted",
        undefined,
      ),
    );

    // The failure outcome reports through the same log: a receiver waiting on a
    // save it never heard fail is explained where the failure itself is.
    vi.mocked(Log.addLogEntry).mockClear();
    await mergeTrackedDownload(61, { adopted: true });
    await onChanged({ id: 61, error: { current: "NETWORK_FAILED" } });

    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "webhook skipped: data permission not granted",
        undefined,
      ),
    );
  });

  test("tracks an isolated Save In private download without a session record", async () => {
    Notifier.expectDownload("https://private.example/p.png", { privateContext: true });

    await onCreated({
      id: 8,
      incognito: true,
      filename: "C:\\Downloads\\private.png",
      url: "https://private.example/p.png",
    });

    expect(sessionStore.siDownloads?.[8]).toBeUndefined();
  });

  test("quarantines an unclaimed Chrome download while an isolated private save is pending", async () => {
    options.trackBrowserDownloads = true;
    sessionStore.siPrivatePendingDownloads = 1;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry");

    // Chrome reports an extension-started Incognito save as a regular item and
    // omits byExtensionId. After a worker restart there is no URL expectation
    // left, so the anonymous guard is the only safe ownership evidence.
    await onCreated({
      id: 9,
      filename: "C:\\Downloads\\private.png",
      url: "https://private.example/p.png",
    });

    expect(history.addHistoryEntry).not.toHaveBeenCalled();
    expect(sessionStore.siDownloads?.[9]).toBeUndefined();
    // Keep the barrier for the whole recovery lease: event ordering is not
    // enough to correlate concurrent public and private requests safely.
    expect(sessionStore.siPrivatePendingDownloads).toBe(1);
  });

  test("fails closed when public and isolated private requests overlap across restart", async () => {
    options.trackBrowserDownloads = true;
    seedInheritedPending(sessionStore, 1);
    sessionStore.siPrivatePendingDownloads = 1;

    await onCreated({
      id: 10,
      filename: "C:\\Downloads\\first.png",
      url: "https://example.test/first.png",
    });
    await onCreated({
      id: 11,
      filename: "C:\\Downloads\\second.png",
      url: "https://example.test/second.png",
    });

    // onCreated order is not proof of which concurrent downloads.download call
    // produced an item. Dropping both ownership recoveries is safer than
    // adopting the private item into normal History or notifications.
    expect(adoptedIds(sessionStore)).toEqual([]);
    expect(sessionStore.siDownloads).toBeUndefined();
    expect(sessionStore.siPendingDownloads).toBe(1);
    expect(sessionStore.siPrivatePendingDownloads).toBe(1);
  });

  test("records an ordinary browser download without adopting or retrying it", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-browser");
    vi.spyOn(history, "setHistoryDownloadId").mockResolvedValue(undefined);
    vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);

    await onCreated({
      id: 44,
      filename: "C:\\Downloads\\browser.zip",
      url: "https://example.com/browser.zip",
    });

    expect(sessionStore.siDownloads[44]!).toMatchObject({
      observedBrowserDownload: true,
      adopted: false,
      historyEntryId: "h-browser",
      allowOriginalUrlFallback: false,
    });
    expect(SaveHistory.addHistoryEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://example.com/browser.zip",
        finalFullPath: "C:\\Downloads\\browser.zip",
        info: { context: "browser" },
      }),
      { privateContext: false },
    );

    await onChanged({ id: 44, state: { current: "complete", previous: "in_progress" } });

    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-browser", "complete", 44, 2048);
    expect(sessionStore.siDownloads?.[44]).toBeUndefined();
    expect(retryHolder.retry).not.toHaveBeenCalled();
    expect(global.browser.notifications.create).not.toHaveBeenCalled();
  });

  test("contains an ordinary-download History binding failure", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-browser");
    vi.spyOn(history, "setHistoryDownloadId").mockRejectedValue(new Error("history unavailable"));

    await onCreated({
      id: 45,
      filename: "C:\\Downloads\\browser.zip",
      url: "https://example.com/browser.zip",
    });

    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "download event history binding failed",
        "Error: history unavailable",
      ),
    );
  });

  test("keeps a private expected-download History binding failure out of the shared log", async () => {
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "setHistoryDownloadId").mockRejectedValue(new Error("history unavailable"));
    Notifier.expectDownload("https://private.example/bound.png", {
      historyEntryId: "h-private",
      privateContext: true,
    });

    await onCreated({
      id: 46,
      incognito: true,
      filename: "C:\\Downloads\\bound.png",
      url: "https://private.example/bound.png",
    });

    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "download event history binding failed",
        "Error: history unavailable",
        { privateContext: true },
      ),
    );
  });

  test("keeps a rejected private terminal event behind the private log gate", async () => {
    Notifier.expectDownload("https://private.example/terminal.png", {
      historyEntryId: "h-private-terminal",
      privateContext: true,
    });
    await onCreated({
      id: 47,
      incognito: true,
      filename: "C:\\Downloads\\terminal.png",
      url: "https://private.example/terminal.png",
    });
    vi.mocked(Log.addLogEntry).mockClear();
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "setHistoryStatus").mockRejectedValue(
      new Error("private terminal history unavailable"),
    );

    await expect(
      onChanged({ id: 47, state: { current: "complete", previous: "in_progress" } }),
    ).resolves.toBeUndefined();

    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "download changed event failed",
      expect.stringContaining("private terminal history unavailable"),
      { privateContext: true },
    );
  });

  test("updates Last used from a browser download without enabling History", async () => {
    options.browserDownloadsUpdateLastUsed = true;
    sessionStore.siDownloadsRoot = "C:\\Downloads\\";

    await onCreated({
      id: 144,
      filename: "C:\\Downloads\\Work\\browser.zip",
      url: "https://example.com/browser.zip",
    });

    expect(sessionStore.siDownloads[144]).toMatchObject({
      observedBrowserDownload: true,
      adopted: false,
    });
    expect(sessionStore.siDownloads[144]).not.toHaveProperty("historyEntryId");

    await onChanged({
      id: 144,
      filename: { current: "C:\\Downloads\\Work\\browser.zip" },
      state: { current: "complete", previous: "in_progress" },
    });

    expect(browserLastUsedHolder.update).toHaveBeenCalledWith("Work");
    expect(await SaveHistory.getHistoryEntries()).toEqual([]);
    expect(global.browser.downloads.search).not.toHaveBeenCalled();
    expect(sessionStore.siDownloads?.[144]).toBeUndefined();
  });

  test("does not accumulate completed Last-used observer records", async () => {
    options.browserDownloadsUpdateLastUsed = true;
    sessionStore.siDownloadsRoot = "C:\\Downloads\\";

    for (let id = 200; id < 300; id += 1) {
      await onCreated({
        id,
        filename: `C:\\Downloads\\Work\\browser-${id}.zip`,
        url: `https://example.com/browser-${id}.zip`,
      });
      await onChanged({ id, state: { current: "complete", previous: "in_progress" } });
    }

    expect(downloadState.records.size).toBe(0);
    expect(Object.keys(sessionStore.siDownloads ?? {})).toEqual([]);
  });

  test("ignores an inactive non-observer download record", async () => {
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    await mergeTrackedDownload(301, { adopted: false, observedBrowserDownload: false });
    vi.mocked(global.browser.downloads.search).mockClear();

    await onChanged({ id: 301, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.downloads.search).not.toHaveBeenCalled();
  });

  test("does not replace Last used for an automatic download in the Downloads root", async () => {
    options.browserDownloadsUpdateLastUsed = true;
    sessionStore.siDownloadsRoot = "C:\\Downloads\\";

    await onCreated({
      id: 152,
      filename: "C:\\Downloads\\browser.zip",
      url: "https://example.com/browser.zip",
    });
    await onChanged({ id: 152, state: { current: "complete", previous: "in_progress" } });

    expect(browserLastUsedHolder.update).not.toHaveBeenCalled();
    expect(global.browser.notifications.create).not.toHaveBeenCalled();
  });

  test("does not replace Last used with a folder chosen by browser-download routing", async () => {
    options.browserDownloadsUpdateLastUsed = true;
    sessionStore.siDownloadsRoot = "C:\\Downloads\\";
    await onCreated({
      id: 153,
      filename: "C:\\Downloads\\Routed\\browser.zip",
      url: "https://example.com/browser.zip",
    });
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    await mergeTrackedDownload(153, { browserDownloadRouted: true });

    await onChanged({ id: 153, state: { current: "complete", previous: "in_progress" } });

    expect(browserLastUsedHolder.update).not.toHaveBeenCalled();
  });

  test("explains once when the Downloads root is not known yet", async () => {
    options.browserDownloadsUpdateLastUsed = true;
    await onCreated({
      id: 146,
      filename: "C:\\Downloads\\Work\\browser.zip",
      url: "https://example.com/browser.zip",
    });

    await onChanged({ id: 146, state: { current: "complete", previous: "in_progress" } });

    expect(sessionStore.siBrowserLastUsedNotice).toBe("needs-save");
    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "save-in-not-browser-last-used",
      expect.objectContaining({ message: expect.any(String) }),
    );
  });

  test("explains an outside-Downloads folder without repeating the notice", async () => {
    options.browserDownloadsUpdateLastUsed = true;
    sessionStore.siDownloadsRoot = "C:\\Downloads\\";
    await onCreated({
      id: 147,
      filename: "D:\\Elsewhere\\browser.zip",
      url: "https://example.com/browser.zip",
    });
    await onChanged({ id: 147, state: { current: "complete", previous: "in_progress" } });
    expect(global.browser.notifications.create).toHaveBeenCalledOnce();

    await onCreated({
      id: 148,
      filename: "D:\\Elsewhere\\again.zip",
      url: "https://example.com/again.zip",
    });
    await onChanged({ id: 148, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.notifications.create).toHaveBeenCalledOnce();
  });

  test("explains a folder inside Downloads that Save In cannot safely reuse", async () => {
    options.browserDownloadsUpdateLastUsed = true;
    sessionStore.siDownloadsRoot = "C:\\Downloads\\";
    browserLastUsedHolder.update.mockResolvedValueOnce(false);
    await onCreated({
      id: 151,
      filename: "C:\\Downloads\\.hidden\\browser.zip",
      url: "https://example.com/browser.zip",
    });

    await onChanged({ id: 151, state: { current: "complete", previous: "in_progress" } });

    expect(browserLastUsedHolder.update).toHaveBeenCalledWith(".hidden");
    expect(sessionStore.siBrowserLastUsedNotice).toBe("unsupported");
    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "save-in-not-browser-last-used",
      expect.objectContaining({ message: expect.any(String) }),
    );
  });

  test("records a changed Downloads root after a successful Save In download", async () => {
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    await mergeTrackedDownload(145, {
      adopted: true,
      filename: "Pictures/photo.jpg",
      currentFilename: "D:\\New Downloads\\Pictures\\photo (1).jpg",
    });

    await onChanged({ id: 145, state: { current: "complete", previous: "in_progress" } });

    expect(sessionStore.siDownloadsRoot).toBe("D:\\New Downloads\\");
  });

  test("does not rewrite an unchanged Downloads root", async () => {
    sessionStore.siDownloadsRoot = "D:\\Downloads\\";
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    await mergeTrackedDownload(146, {
      adopted: true,
      filename: "Pictures/photo.jpg",
      currentFilename: "D:\\Downloads\\Pictures\\photo (1).jpg",
    });
    vi.mocked(global.browser.storage.session.set).mockClear();

    await onChanged({ id: 146, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.storage.session.set).not.toHaveBeenCalledWith({
      siDownloadsRoot: "D:\\Downloads\\",
    });
  });

  test("does not infer the Downloads root from a prompted Save In download", async () => {
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    await mergeTrackedDownload(150, {
      adopted: true,
      filename: "photo.jpg",
      currentFilename: "D:\\Outside Downloads\\photo.jpg",
      saveAsPrompted: true,
    });

    await onChanged({ id: 150, state: { current: "complete", previous: "in_progress" } });

    expect(sessionStore.siDownloadsRoot).toBeUndefined();
  });

  test("admits private browser folders only under the private persistence opt-in", async () => {
    options.browserDownloadsUpdateLastUsed = true;
    options.persistPrivateActivity = true;
    sessionStore.siDownloadsRoot = "C:\\Downloads\\";

    await onCreated({
      id: 149,
      incognito: true,
      filename: "C:\\Downloads\\Private\\browser.zip",
      url: "https://example.com/browser.zip",
    });
    await onChanged({ id: 149, state: { current: "complete", previous: "in_progress" } });

    expect(browserLastUsedHolder.update).toHaveBeenCalledWith("Private");
  });

  test("stores a tracked data: browser download's URL in its display form", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-data");
    vi.spyOn(history, "setHistoryDownloadId").mockResolvedValue(undefined);
    const payload = `data:image/png;base64,${"A".repeat(200_000)}`;

    await onCreated({ id: 63, filename: "C:\\Downloads\\canvas.png", url: payload });

    const [entry] = vi.mocked(history.addHistoryEntry).mock.calls.at(-1)!;
    expect(entry.url).toMatch(/^data:image\/png/);
    expect(entry.url!.length).toBeLessThan(1_000);
  });

  test("marks an ordinary browser download that Chrome routed as routed", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-routed");
    vi.spyOn(history, "setHistoryDownloadId").mockResolvedValue(undefined);
    vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);
    const patch = vi.spyOn(history, "patchHistoryEntry").mockResolvedValue(undefined);

    await onCreated({
      id: 45,
      filename: "C:\\Downloads\\cat.jpg",
      url: "https://cdn.example/cat.jpg",
    });
    // onDeterminingFilename decides the route only after onCreated has written
    // the row, so the outcome reaches the record rather than the row itself.
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    await mergeTrackedDownload(45, { browserDownloadRouted: true, proposedName: "original.jpg" });

    await onChanged({ id: 45, state: { current: "complete", previous: "in_progress" } });

    const patched = () => {
      const [id, fields] = patch.mock.lastCall!;
      expect(id).toBe("h-routed");
      return typeof fields === "function" ? fields({ variables: { mime: "image/jpeg" } }) : fields;
    };
    expect(patched()).toEqual({
      routed: true,
      variables: { mime: "image/jpeg", filename: "original.jpg" },
    });

    // Records written by an older version carry no proposed name.
    await onCreated({
      id: 46,
      filename: "C:\\Downloads\\cat.jpg",
      url: "https://cdn.example/cat.jpg",
    });
    await mergeTrackedDownload(46, { browserDownloadRouted: true });
    await onChanged({ id: 46, state: { current: "complete", previous: "in_progress" } });
    expect(patched()).toEqual({ routed: true });
  });

  test("records a browser download's final path from the finished item", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-unnamed");
    vi.spyOn(history, "setHistoryDownloadId").mockResolvedValue(undefined);
    vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);
    const patch = vi.spyOn(history, "patchHistoryEntry").mockResolvedValue(undefined);

    // Chrome creates the item before choosing its filename, and the delta that
    // names it has not been handled when the completion arrives.
    await onCreated({ id: 46, filename: "", url: "https://cdn.example/named.bin" });
    vi.mocked(global.browser.downloads.search).mockResolvedValueOnce([
      { id: 46, fileSize: 10, filename: "C:\\Downloads\\sorted\\named.bin" } as any,
    ]);
    await onChanged({ id: 46, state: { current: "complete", previous: "in_progress" } });

    expect(patch).toHaveBeenCalledWith("h-unnamed", {
      finalFullPath: "C:\\Downloads\\sorted\\named.bin",
    });
    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-unnamed", "complete", 46, 10);

    // A path the row already holds is not written again.
    patch.mockClear();
    await onCreated({ id: 47, filename: "C:\\Downloads\\known.bin", url: "https://cdn.example/k" });
    vi.mocked(global.browser.downloads.search).mockResolvedValueOnce([
      { id: 47, fileSize: 10, filename: "C:\\Downloads\\known.bin" } as any,
    ]);
    await onChanged({ id: 47, state: { current: "complete", previous: "in_progress" } });
    expect(patch).not.toHaveBeenCalled();
  });

  test("does not retain ordinary downloads from private browsing by default", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry");

    await onCreated({
      id: 48,
      incognito: true,
      filename: "C:\\Downloads\\private.zip",
      url: "https://private.example/private.zip",
    });

    expect(history.addHistoryEntry).not.toHaveBeenCalled();
    expect(sessionStore.siDownloads?.[48]).toBeUndefined();
  });

  test("records private ordinary downloads only under both storage opt-ins", async () => {
    options.trackBrowserDownloads = true;
    options.persistPrivateActivity = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-private-browser");
    vi.spyOn(history, "setHistoryDownloadId").mockResolvedValue(undefined);

    await onCreated({
      id: 48,
      incognito: true,
      filename: "C:\\Downloads\\private.zip",
      url: "https://private.example/private.zip",
    });

    expect(SaveHistory.addHistoryEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        private: true,
        url: "https://private.example/private.zip",
        mechanism: "browser-download",
      }),
      { privateContext: true },
    );
    expect(sessionStore.siDownloads[48]).toMatchObject({
      observedBrowserDownload: true,
      privateContext: true,
      historyEntryId: "h-private-browser",
    });
  });

  test("does not reroute Firefox downloads from private browsing", async () => {
    browserState.current = "FIREFOX";
    options.trackBrowserDownloads = true;
    options.persistPrivateActivity = true;
    options.routeBrowserDownloadsFirefox = true;
    options.browserDownloadFilter = "*://private.example/*";
    const { BrowserDownloadRouting } = await import("../../../src/downloads/browser-downloads.ts");
    vi.spyOn(BrowserDownloadRouting, "route");

    await onCreated({
      id: 49,
      incognito: true,
      filename: "C:\\Downloads\\private.bin",
      url: "https://private.example/private.bin",
    });

    expect(BrowserDownloadRouting.route).not.toHaveBeenCalled();
    expect(global.browser.downloads.cancel).not.toHaveBeenCalled();
    expect(global.browser.downloads.download).not.toHaveBeenCalled();
  });

  test("does not track downloads initiated by another extension", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry");

    await onCreated({
      id: 45,
      byExtensionId: "another-extension",
      filename: "C:\\Downloads\\other.zip",
      url: "https://example.com/other.zip",
    });

    expect(history.addHistoryEntry).not.toHaveBeenCalled();
    expect(sessionStore.siDownloads?.[45]).toBeUndefined();
  });

  test("Firefox experimentally cancels and replaces a matching ordinary download", async () => {
    browserState.current = "FIREFOX";
    options.routeBrowserDownloadsFirefox = true;
    options.browserDownloadFilter = "*://example.com/*";
    const { BrowserDownloadRouting } = await import("../../../src/downloads/browser-downloads.ts");
    vi.spyOn(BrowserDownloadRouting, "route").mockResolvedValue("sorted/native.bin");
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-reroute");
    vi.spyOn(history, "setHistoryDownloadId").mockResolvedValue(undefined);
    vi.mocked(global.browser.downloads.download).mockImplementationOnce(async (downloadOptions) => {
      await onCreated({
        id: 99,
        byExtensionId: "save-in",
        filename: "C:\\Downloads\\sorted\\native.bin",
        url: downloadOptions.url,
      });
      return 99;
    });

    await onCreated({
      id: 46,
      filename: "C:\\Downloads\\native.bin",
      url: "https://example.com/native.bin",
    });

    expect(global.browser.downloads.cancel).toHaveBeenCalledWith(46);
    expect(global.browser.downloads.erase).toHaveBeenCalledWith({ id: 46 });
    expect(global.browser.downloads.download).toHaveBeenCalledWith({
      url: "https://example.com/native.bin",
      filename: "sorted/native.bin",
      conflictAction: options.conflictAction,
    });
    expect(sessionStore.siDownloads[99]!).toMatchObject({
      observedBrowserDownload: true,
      adopted: false,
      browserDownloadRouted: true,
      historyEntryId: "h-reroute",
      allowOriginalUrlFallback: false,
    });
    expect(BrowserDownloadRouting.route).toHaveBeenCalledTimes(1);
  });

  describe("a file generated by a Firefox page", () => {
    const item = { id: 60, filename: "C:\\Downloads\\a.txt", url: "blob:https://site.test/id" };
    const start = async (rerouted: boolean, state: string) => {
      browserState.current = "FIREFOX";
      Object.assign(options, { routeBlobDownloadsFirefox: true, trackBrowserDownloads: true });
      const generated = await import("../../../src/downloads/blob-browser-download.ts");
      vi.spyOn(generated, "rerouteGeneratedDownload").mockResolvedValue(rerouted);
      const history = await import("../../../src/background/history.ts");
      vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-generated");
      vi.spyOn(history, "setHistoryDownloadId").mockResolvedValue(undefined);
      vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);
      vi.mocked(global.browser.downloads.search).mockResolvedValue([{ ...item, state }] as never);
      return history;
    };

    test("is not tracked again once a routed copy replaced it", async () => {
      const history = await start(true, "complete");
      await onCreated(item);
      expect(history.addHistoryEntry).not.toHaveBeenCalled();
    });

    test("is recorded as complete when it ended before the page answered", async () => {
      const history = await start(false, "complete");
      await onCreated(item);
      expect(vi.mocked(history.setHistoryStatus).mock.calls[0]).toEqual(
        expect.arrayContaining(["h-generated", "complete", 60]),
      );
    });

    test("is removed only when its routed copy completes", async () => {
      await start(true, "complete");
      const generated = await import("../../../src/downloads/blob-browser-download.ts");
      const remove = vi.spyOn(generated, "removeReplacedDownload").mockResolvedValue(undefined);
      const replacesDownload = { downloadId: 60, url: item.url };
      sessionStore.siDownloads = {
        70: { observedBrowserDownload: true, replacesDownload },
        71: { observedBrowserDownload: true, replacesDownload },
      };
      await onChanged({
        id: 70,
        state: { current: "interrupted" },
        error: { current: "FILE_FAILED" },
      });
      expect(remove).not.toHaveBeenCalled();
      await onChanged({ id: 71, state: { current: "complete" } });
      expect(remove).toHaveBeenCalledWith(71, replacesDownload);
    });

    test("is recorded as failed when it was interrupted before the page answered", async () => {
      const history = await start(false, "interrupted");
      const search = vi.mocked(global.browser.downloads.search);
      search.mockResolvedValue([{ ...item, state: "interrupted", canResume: true }] as never);
      await onCreated(item);
      expect(history.setHistoryStatus).not.toHaveBeenCalled();

      search.mockResolvedValue([
        { ...item, state: "interrupted", canResume: false, error: "USER_CANCELED" },
      ] as never);
      await onCreated({ ...item, id: 62 });
      expect(vi.mocked(history.setHistoryStatus).mock.calls[0]).toEqual(
        expect.arrayContaining(["h-generated", "USER_CANCELED", 62]),
      );
    });

    test("waits for the ordinary event while it is still in progress", async () => {
      const history = await start(false, "in_progress");
      await onCreated(item);
      expect(history.addHistoryEntry).toHaveBeenCalledOnce();
      vi.mocked(global.browser.downloads.search).mockRejectedValue(new Error("gone"));
      await onCreated({ ...item, id: 61 });
      expect(history.setHistoryStatus).not.toHaveBeenCalled();
    });
  });

  test("Firefox leaves nonmatching ordinary downloads untouched", async () => {
    browserState.current = "FIREFOX";
    options.routeBrowserDownloadsFirefox = true;
    options.browserDownloadFilter = "*://allowed.example/*";
    const { BrowserDownloadRouting } = await import("../../../src/downloads/browser-downloads.ts");
    vi.spyOn(BrowserDownloadRouting, "route");

    await onCreated({
      id: 47,
      filename: "C:\\Downloads\\native.bin",
      url: "https://example.com/native.bin",
    });

    expect(BrowserDownloadRouting.route).not.toHaveBeenCalled();
    expect(global.browser.downloads.cancel).not.toHaveBeenCalled();
    expect(global.browser.downloads.download).not.toHaveBeenCalled();
  });

  test("recovers every download created after one restart (counter, not boolean)", async () => {
    // Two downloads were in flight when the worker died; the old boolean flag
    // tracked only the first, silently dropping the second's notifications
    seedInheritedPending(sessionStore, 2);

    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "C:\\dl\\a.png",
      url: "https://x/a.png",
    });
    await onCreated({
      id: 8,
      byExtensionId: "save-in",
      filename: "C:\\dl\\b.png",
      url: "https://x/b.png",
    });

    expect(sessionStore.siPendingDownloads).toBe(0);
    expect(adoptedIds(sessionStore)).toEqual([7, 8]);
  });

  test("does not adopt a foreign download even with a leaked pending count", async () => {
    // A stale siPendingDownloads (a requested download that never actually
    // created) must not cause an unrelated download — a manual save or another
    // extension's — to be tracked as ours and fire a spurious notification
    seedInheritedPending(sessionStore, 1);

    await onCreated({
      id: 500,
      filename: "C:\\dl\\theirs.png",
      byExtensionId: "some-other-extension",
    });

    expect(adoptedIds(sessionStore)).toEqual([]);
    // the leaked count is left untouched (only our downloads consume it)
    expect(sessionStore.siPendingDownloads).toBe(1);
  });

  test("notifies on completion and untracks", async () => {
    seedInheritedPending(sessionStore, 1);
    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "C:\\dl\\pic.png",
      url: "https://x/p.png",
    });

    await onChanged({
      id: 7,
      state: { current: "complete", previous: "in_progress" },
    });

    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "7",
      expect.objectContaining({ type: "basic" }),
    );
    expect(adoptedIds(sessionStore)).toEqual([]);
  });

  test("launches a persisted sidecar only after completion with the resolved filename", async () => {
    const { downloadPorts } = await import("../../../src/downloads/ports.ts");
    const sourceSidecar = vi.spyOn(downloadPorts, "sourceSidecar").mockResolvedValue(undefined);
    sessionStore.siDownloads = {
      7: {
        adopted: true,
        filename: "gallery/source-name.png",
        pendingSourceSidecar: {
          sourceUrl: "https://x/source.png",
          pageUrl: "https://x/gallery/",
        },
      },
    };
    downloadState.records.clear();

    await onChanged({
      id: 7,
      filename: { current: "C:\\Downloads\\gallery\\server-name (1).jpg" },
      state: { current: "complete", previous: "in_progress" },
    });

    expect(sourceSidecar).toHaveBeenCalledWith(
      {
        sourceUrl: "https://x/source.png",
        pageUrl: "https://x/gallery/",
      },
      "gallery/source-name.png",
      "C:\\Downloads\\gallery\\server-name (1).jpg",
    );
    expect(sessionStore.siDownloads[7]).not.toHaveProperty("pendingSourceSidecar");
    expect(sessionStore.siDownloads[7]).toMatchObject({ adopted: false });
  });

  test("drops a live data payload from the record after completion", async () => {
    const url = `data:image/png;base64,${"A".repeat(4000)}`;
    const { BackgroundState } = await import("../../../src/background/application-state.ts");
    const activeDownloadState = BackgroundState.downloads;
    activeDownloadState.records.set(7, {
      adopted: true,
      url,
      filename: "automatic/download.png",
    });

    await onChanged({
      id: 7,
      filename: { current: "C:\\Downloads\\automatic\\download.png" },
      state: { current: "complete", previous: "in_progress" },
    });

    expect(activeDownloadState.records.get(7)).toMatchObject({ adopted: false });
    expect(activeDownloadState.records.get(7)?.url).toBeUndefined();
  });

  test("drops pending sidecar intent when the primary is canceled", async () => {
    const { downloadPorts } = await import("../../../src/downloads/ports.ts");
    const sourceSidecar = vi.spyOn(downloadPorts, "sourceSidecar").mockResolvedValue(undefined);
    sessionStore.siDownloads = {
      7: {
        adopted: true,
        pendingSourceSidecar: { sourceUrl: "https://x/source.png" },
      },
    };
    downloadState.records.clear();

    await onChanged({ id: 7, error: { current: "USER_CANCELED" } });

    expect(sourceSidecar).not.toHaveBeenCalled();
    expect(sessionStore.siDownloads[7]).not.toHaveProperty("pendingSourceSidecar");
    expect(sessionStore.siDownloads[7]).toMatchObject({ adopted: false });
  });

  test("contains and records a deferred sidecar launch failure", async () => {
    const { downloadPorts } = await import("../../../src/downloads/ports.ts");
    vi.spyOn(downloadPorts, "sourceSidecar").mockRejectedValue(new Error("sidecar denied"));
    sessionStore.siDownloads = {
      7: {
        adopted: true,
        pendingSourceSidecar: { sourceUrl: "https://x/source.png" },
      },
    };
    downloadState.records.clear();

    await onChanged({ id: 7, state: { current: "complete", previous: "in_progress" } });

    expect(downloadPorts.sourceSidecar).toHaveBeenCalledWith(
      { sourceUrl: "https://x/source.png" },
      "",
      undefined,
    );
    expect(Log.addLogEntry).toHaveBeenCalledWith("source sidecar failed", "Error: sidecar denied");
    expect(sessionStore.siDownloads[7]).not.toHaveProperty("pendingSourceSidecar");
  });

  test("keeps a source sidecar silent across a worker restart", async () => {
    Notifier.expectDownload("data:text/plain,source", { sourceSidecar: true });
    await onCreated({
      id: 8,
      byExtensionId: "save-in",
      filename: "C:\\dl\\pic.url",
      url: "data:text/plain,source",
    });
    expect(sessionStore.siDownloads[8]).toMatchObject({
      adopted: true,
      sourceSidecar: true,
    });

    downloadState.records.clear();
    await onChanged({
      id: 8,
      state: { current: "complete", previous: "in_progress" },
    });

    expect(global.browser.notifications.create).not.toHaveBeenCalled();
    expect(sessionStore.siDownloads[8]).toMatchObject({ adopted: false, sourceSidecar: true });
  });

  test("membership survives a worker restart via the persisted record", async () => {
    // Adoption is a field on the DownloadState record, persisted to siDownloads,
    // so a completion that arrives after the worker restarted (the in-memory
    // mirror wiped) still recognises the download as ours and notifies
    seedInheritedPending(sessionStore, 1);
    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "/dl/pic.png",
      url: "https://x/p.png",
    });

    // the record — and its adoption — was persisted
    expect(sessionStore.siDownloads[7]!).toMatchObject({ adopted: true });

    // a restart wipes the in-memory mirror; the persisted record survives
    downloadState.records.clear();

    await onChanged({ id: 7, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "7",
      expect.objectContaining({ type: "basic" }),
    );
    // adoption is cleared at the terminal delta, but the record is retained
    expect(sessionStore.siDownloads[7]!).toMatchObject({ adopted: false });
  });

  test("ignores downloads it did not initiate", async () => {
    await onCreated({ id: 99, filename: "C:\\dl\\other.png" });

    await onChanged({
      id: 99,
      state: { current: "complete", previous: "in_progress" },
    });

    expect(global.browser.notifications.create).not.toHaveBeenCalled();
    expect(adoptedIds(sessionStore)).toEqual([]);
  });

  test("does not crash on failure deltas for entries missing a filename", async () => {
    seedInheritedPending(sessionStore, 1);
    await onCreated({ id: 7, byExtensionId: "save-in", url: "https://x/p.png" }); // no filename yet

    await expect(
      onChanged({ id: 7, error: { current: "NETWORK_FAILED" } }),
    ).resolves.toBeUndefined();

    expect(global.browser.notifications.create).toHaveBeenCalled();
    expect(adoptedIds(sessionStore)).toEqual([]);
  });

  test("clicking a download notification opens its file", async () => {
    vi.mocked(global.browser.downloads.search).mockResolvedValue([
      { id: 42, state: "complete", exists: true } as any,
    ]);
    const [onClicked] = vi.mocked(global.browser.notifications.onClicked.addListener).mock
      .calls[0]!;

    onClicked("save-in-not-123"); // extension notifications are not downloads
    expect(global.browser.downloads.show).not.toHaveBeenCalled();

    onClicked("42");
    await vi.waitFor(() => expect(global.browser.downloads.show).toHaveBeenCalledWith(42));
  });

  test("picks the filename up from Chrome's delta", async () => {
    seedInheritedPending(sessionStore, 1);
    await onCreated({ id: 7, byExtensionId: "save-in", url: "https://x/p.png" }); // Chrome: no filename yet

    await onChanged({ id: 7, filename: {} }); // delta without a current filename
    await onChanged({ id: 7, filename: { current: "/dl/renamed.png" } });
    await onChanged({ id: 7, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "7",
      expect.objectContaining({ message: "renamed.png" }),
    );
  });

  // The browser reports an absolute on-disk path, which is backslash-separated
  // on Windows; the notification names the file, not where it landed.
  test("names the file from a Windows path the browser reports", async () => {
    seedInheritedPending(sessionStore, 1);
    await onCreated({ id: 8, byExtensionId: "save-in", url: "https://x/cat.png" });

    await onChanged({ id: 8, filename: { current: "C:\\Users\\me\\Downloads\\pics\\cat.png" } });
    await onChanged({ id: 8, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.notifications.create).toHaveBeenCalledWith(
      "8",
      expect.objectContaining({ message: "cat.png" }),
    );
  });

  test("clears the success notification after notifyDuration", async () => {
    seedInheritedPending(sessionStore, 1);
    await onCreated({
      id: 7,
      byExtensionId: "save-in",
      filename: "/dl/pic.png",
      url: "https://x/p.png",
    });

    await onChanged({ id: 7, state: { current: "complete", previous: "in_progress" } });

    expect(global.browser.notifications.clear).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(global.browser.notifications.clear).toHaveBeenCalledWith("7");
  });

  describe("a Firefox download being replaced", () => {
    const item = {
      id: 46,
      filename: "C:\\Downloads\\native.bin",
      url: "https://example.com/native.bin",
      startTime: "2026-01-01T00:00:00.000Z",
    };
    const start = async () => {
      browserState.current = "FIREFOX";
      options.routeBrowserDownloadsFirefox = true;
      const { BrowserDownloadRouting } =
        await import("../../../src/downloads/browser-downloads.ts");
      vi.spyOn(BrowserDownloadRouting, "route").mockResolvedValue("sorted/native.bin");
      const history = await import("../../../src/background/history.ts");
      vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-reroute");
      vi.spyOn(history, "setHistoryDownloadId").mockResolvedValue(undefined);
      return vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);
    };
    const announceCopy = async ({ url }: { url: string }) => {
      await onCreated({
        id: 99,
        byExtensionId: "save-in",
        filename: "C:\\sorted\\native.bin",
        url,
      });
      return 99;
    };

    test.each([item.startTime, undefined])(
      "is removed after its copy completes if it finished before the cancel (%s)",
      async (startTime) => {
        const status = await start();
        vi.mocked(global.browser.downloads.cancel).mockRejectedValueOnce(new Error("complete"));
        vi.mocked(global.browser.downloads.search).mockResolvedValue([
          { ...item, state: "complete" },
        ] as never);
        vi.mocked(global.browser.downloads.download).mockImplementationOnce(announceCopy as never);
        await onCreated({ ...item, startTime });
        expect(sessionStore.siDownloads[99].replacesDownload).toEqual({
          downloadId: 46,
          url: item.url,
          ...(startTime ? { startTime } : {}),
        });
        expect(global.browser.downloads.erase).not.toHaveBeenCalled();
        expect(status).not.toHaveBeenCalled();
      },
    );

    test("is left alone when its rule keeps it in place", async () => {
      const status = await start();
      const { BrowserDownloadRouting } =
        await import("../../../src/downloads/browser-downloads.ts");
      options.trackBrowserDownloads = true;
      // It ends while the rules are evaluated, before any record exists.
      vi.mocked(BrowserDownloadRouting.route).mockImplementation(async () => {
        await onChanged({ id: 46, state: { current: "complete" } });
        return "native.bin";
      });
      vi.mocked(global.browser.downloads.search).mockResolvedValue([
        { ...item, state: "complete" },
      ] as never);
      await onCreated(item);
      expect(global.browser.downloads.cancel).not.toHaveBeenCalled();
      expect(global.browser.downloads.download).not.toHaveBeenCalled();
      expect(status.mock.lastCall).toEqual(expect.arrayContaining(["h-reroute", "complete", 46]));
    });

    test.each([
      ["native.bin", 0],
      ["sorted/native.bin", 1],
    ])("is not overwritten by a second request for %s", async (route, requests) => {
      const status = await start();
      const { BrowserDownloadRouting } =
        await import("../../../src/downloads/browser-downloads.ts");
      vi.mocked(BrowserDownloadRouting.route).mockResolvedValue(route);
      const history = await import("../../../src/background/history.ts");
      const patch = vi.spyOn(history, "patchHistoryEntry").mockResolvedValue(undefined);
      options.conflictAction = "overwrite";
      vi.mocked(global.browser.downloads.cancel).mockRejectedValueOnce(new Error("complete"));
      vi.mocked(global.browser.downloads.search).mockResolvedValue([
        { ...item, state: "complete" },
      ] as never);
      vi.mocked(global.browser.downloads.download).mockResolvedValueOnce(99);
      await onCreated(item);
      expect(global.browser.downloads.download).toHaveBeenCalledTimes(requests);
      expect(status.mock.calls).toEqual(requests ? [] : [["h-reroute", "complete", 46]]);
      expect(patch.mock.calls).toEqual(
        requests ? [] : [["h-reroute", { finalFullPath: item.filename }]],
      );
    });

    test("is fetched unrouted when Firefox refuses the replacement", async () => {
      const status = await start();
      vi.mocked(global.browser.downloads.download)
        .mockRejectedValueOnce(new Error("refused"))
        .mockRejectedValueOnce(new Error("offline"));
      await onCreated(item);
      expect(global.browser.downloads.download).toHaveBeenLastCalledWith({ url: item.url });
      expect(status).toHaveBeenCalledWith("h-reroute", "FIREFOX_REROUTE_FAILED");
    });

    test("is kept when it finished first and the replacement is refused", async () => {
      await start();
      vi.mocked(global.browser.downloads.cancel).mockRejectedValueOnce(new Error("complete"));
      vi.mocked(global.browser.downloads.search).mockResolvedValue([
        { ...item, state: "complete" },
      ] as never);
      vi.mocked(global.browser.downloads.download).mockRejectedValueOnce(new Error("refused"));
      await onCreated(item);
      expect(global.browser.downloads.download).toHaveBeenCalledOnce();
      expect(global.browser.downloads.erase).not.toHaveBeenCalled();
    });

    test("is not restarted when it can be neither cancelled nor found", async () => {
      const status = await start();
      vi.mocked(global.browser.downloads.cancel).mockRejectedValueOnce(new Error("gone"));
      vi.mocked(global.browser.downloads.search).mockRejectedValue(new Error("gone"));
      await onCreated(item);
      expect(global.browser.downloads.download).not.toHaveBeenCalled();
      expect(status).toHaveBeenCalledWith("h-reroute", "FIREFOX_REROUTE_FAILED");
    });
  });

  test("contains Firefox replacement cleanup and terminal failures", async () => {
    browserState.current = "FIREFOX";
    options.routeBrowserDownloadsFirefox = true;
    options.browserDownloadFilter = "*://example.com/*";
    const { BrowserDownloadRouting } = await import("../../../src/downloads/browser-downloads.ts");
    vi.spyOn(BrowserDownloadRouting, "route").mockResolvedValue("sorted/native.bin");
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-reroute");
    vi.spyOn(history, "setHistoryDownloadId").mockRejectedValue(new Error("history unavailable"));
    vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);
    vi.mocked(global.browser.downloads.erase).mockRejectedValueOnce(new Error("erase failed"));
    vi.mocked(global.browser.downloads.download).mockResolvedValueOnce(99);

    await onCreated({
      id: 46,
      filename: "C:\\Downloads\\native.bin",
      url: "https://example.com/native.bin",
    });
    expect(global.browser.downloads.download).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "download event history binding failed",
        "Error: history unavailable",
      ),
    );
    vi.advanceTimersByTime(10000);

    vi.mocked(global.browser.downloads.cancel).mockRejectedValueOnce(new Error("cancel failed"));
    await onCreated({
      id: 47,
      filename: "C:\\Downloads\\other.bin",
      url: "https://example.com/other.bin",
    });
    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-reroute", "FIREFOX_REROUTE_FAILED");
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "Firefox browser download reroute failed",
      expect.stringContaining("cancel failed"),
    );
  });

  test("tracks an ordinary browser download without a history id", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue(null);

    await onCreated({
      id: 43,
      filename: "C:\\Downloads\\browser.zip",
      url: "https://example.com/browser.zip",
    });

    expect(sessionStore.siDownloads[43]).not.toHaveProperty("historyEntryId");
  });

  test("records tracked completion size and tolerates a failed size lookup", async () => {
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);
    Notifier.expectDownload("https://x/sized.png", { historyEntryId: "h-sized" });
    await onCreated({
      id: 70,
      byExtensionId: "save-in",
      filename: "/dl/sized.png",
      url: "https://x/sized.png",
    });
    await onChanged({ id: 70, state: { current: "complete", previous: "in_progress" } });
    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-sized", "complete", 70, 2048);

    Notifier.expectDownload("https://x/unknown.png", { historyEntryId: "h-unknown" });
    await onCreated({
      id: 71,
      byExtensionId: "save-in",
      filename: "/dl/unknown.png",
      url: "https://x/unknown.png",
    });
    vi.mocked(global.browser.downloads.search).mockRejectedValueOnce(new Error("search failed"));
    await onChanged({ id: 71, state: { current: "complete", previous: "in_progress" } });
    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-unknown", "complete", 71);

    Notifier.expectDownload("https://x/fallback.png", { historyEntryId: "h-fallback" });
    await onCreated({
      id: 73,
      byExtensionId: "save-in",
      filename: "/dl/fallback.png",
      url: "https://x/fallback.png",
    });
    vi.mocked(global.browser.downloads.search).mockResolvedValueOnce([
      { id: 73, fileSize: 0, totalBytes: 512 } as any,
    ]);
    await onChanged({ id: 73, state: { current: "complete", previous: "in_progress" } });
    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-fallback", "complete", 73, 512);

    Notifier.expectDownload("https://x/empty.png", { historyEntryId: "h-empty" });
    await onCreated({
      id: 74,
      byExtensionId: "save-in",
      filename: "/dl/empty.png",
      url: "https://x/empty.png",
    });
    vi.mocked(global.browser.downloads.search).mockResolvedValueOnce([]);
    await onChanged({ id: 74, state: { current: "complete", previous: "in_progress" } });
    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-empty", "complete", 74, undefined);
  });

  test("updates and fails an observed browser-download history row", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-observed");
    vi.spyOn(history, "patchHistoryEntry").mockResolvedValue(undefined);
    vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);
    await onCreated({
      id: 72,
      filename: "/dl/original.zip",
      url: "https://x/observed.zip",
    });

    await onChanged({ id: 72, filename: { current: "/dl/renamed.zip" } });
    expect(history.patchHistoryEntry).toHaveBeenCalledWith("h-observed", {
      finalFullPath: "/dl/renamed.zip",
    });
    await onChanged({ id: 72, error: { current: "NETWORK_FAILED" } });
    expect(history.setHistoryStatus).toHaveBeenCalledWith(
      "h-observed",
      "NETWORK_FAILED",
      72,
      undefined,
    );
    await onChanged({ id: 72, filename: { current: "/dl/ignored.zip" } });
    expect(history.patchHistoryEntry).not.toHaveBeenCalledWith("h-observed", {
      finalFullPath: "/dl/ignored.zip",
    });
  });

  test("waits through rejected startup readiness for both download events", async () => {
    Runtime.ready = Promise.reject(new Error("startup failed"));
    await onCreated({ id: 80, byExtensionId: "other", filename: "other" });
    Runtime.ready = Promise.reject(new Error("startup failed again"));
    await onChanged({ id: 80, state: { current: "complete" } });
    Runtime.ready = undefined;
  });

  test("contains rejected registered event tasks", async () => {
    // The registered listeners call the real handlers directly, so drive a real
    // rejection from each: malformed download events throw inside the async
    // handlers, and a rejecting downloads.search rejects the click handler.
    // runEventTask must contain and log all three instead of letting them escape.
    vi.mocked(global.browser.downloads.search).mockRejectedValueOnce(new Error("click failed"));
    const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
    await mergeTrackedDownload(90, { adopted: true });
    const [created] = vi.mocked(global.browser.downloads.onCreated.addListener).mock.calls[0]!;
    const [changed] = vi.mocked(global.browser.downloads.onChanged.addListener).mock.calls[0]!;
    const [clicked] = vi.mocked(global.browser.notifications.onClicked.addListener).mock.calls[0]!;

    created(undefined as any);
    changed(undefined as any);
    clicked("90");
    await vi.waitFor(() => expect(Log.addLogEntry).toHaveBeenCalledTimes(3));
  });

  test("does not log an unclassified notification after its private record is gone", async () => {
    vi.mocked(global.browser.downloads.search).mockRejectedValueOnce(new Error("click failed"));
    const [clicked] = vi.mocked(global.browser.notifications.onClicked.addListener).mock.calls[0]!;
    vi.mocked(Log.addLogEntry).mockClear();

    await expect(clicked("91")).resolves.toBeUndefined();

    expect(Log.addLogEntry).not.toHaveBeenCalledWith(
      "notification click event failed",
      expect.anything(),
    );
  });

  test("Firefox skips a replacement when routing returns no filename", async () => {
    browserState.current = "FIREFOX";
    options.routeBrowserDownloadsFirefox = true;
    options.browserDownloadFilter = "*://example.com/*";
    const { BrowserDownloadRouting } = await import("../../../src/downloads/browser-downloads.ts");
    vi.spyOn(BrowserDownloadRouting, "route").mockResolvedValue(null);

    await onCreated({
      id: 91,
      filename: "/dl/native.bin",
      url: "https://example.com/native.bin",
    });

    expect(global.browser.downloads.cancel).not.toHaveBeenCalled();
  });

  test("Firefox replacement tolerates history being disabled", async () => {
    browserState.current = "FIREFOX";
    options.routeBrowserDownloadsFirefox = true;
    options.browserDownloadFilter = "*://example.com/*";
    const { BrowserDownloadRouting } = await import("../../../src/downloads/browser-downloads.ts");
    vi.spyOn(BrowserDownloadRouting, "route").mockResolvedValue("sorted/native.bin");
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue(null);
    vi.mocked(global.browser.downloads.download).mockResolvedValueOnce(99);

    await onCreated({
      id: 92,
      filename: "/dl/native.bin",
      url: "https://example.com/native.bin",
    });

    expect(global.browser.downloads.download).toHaveBeenCalledOnce();
  });

  test("records observed downloads with missing and fallback byte sizes", async () => {
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-bytes");
    vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);

    await onCreated({ id: 93, filename: "/dl/a", url: "https://x/a" });
    vi.mocked(global.browser.downloads.search).mockResolvedValueOnce([
      { id: 93, fileSize: 0, totalBytes: 512 } as any,
    ]);
    await onChanged({ id: 93, state: { current: "complete" } });
    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-bytes", "complete", 93, 512);

    await onCreated({ id: 94, filename: "/dl/b", url: "https://x/b" });
    vi.mocked(global.browser.downloads.search).mockResolvedValueOnce([]);
    await onChanged({ id: 94, state: { current: "complete" } });
    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-bytes", "complete", 94, undefined);
  });

  test("records a generic observed Firefox interruption", async () => {
    browserState.current = "FIREFOX";
    options.trackBrowserDownloads = true;
    const history = await import("../../../src/background/history.ts");
    vi.spyOn(history, "addHistoryEntry").mockReturnValue("h-firefox");
    vi.spyOn(history, "setHistoryStatus").mockResolvedValue(undefined);
    await onCreated({ id: 95, filename: "/dl/a", url: "https://x/a" });

    await onChanged({ id: 95, state: { current: "interrupted" } });

    expect(history.setHistoryStatus).toHaveBeenCalledWith("h-firefox", "failed", 95, undefined);
  });
});

describe("listener registration", () => {
  test("registers bounded download and notification listeners synchronously", async () => {
    vi.resetModules();
    setupGlobals({}, () => []);
    await loadNotification();

    expect(global.browser.downloads.onCreated.addListener).toHaveBeenCalledWith(
      expect.any(Function),
    );
    expect(global.browser.downloads.onChanged.addListener).toHaveBeenCalledWith(
      expect.any(Function),
    );
    expect(global.browser.notifications.onClicked.addListener).toHaveBeenCalledWith(
      expect.any(Function),
    );

    // A malformed event makes the real onDownloadCreated reject; the registered
    // listener wraps it in runEventTask, which resolves after logging the error.
    const [onCreated] = vi.mocked(global.browser.downloads.onCreated.addListener).mock.calls[0]!;
    await expect(
      onCreated(undefined as unknown as browser.downloads.DownloadItem),
    ).resolves.toBeUndefined();
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "download created event failed",
      expect.stringContaining("byExtensionId"),
    );
  });

  test("tolerates hosts without download or notification events", async () => {
    vi.resetModules();
    setupGlobals({}, () => []);
    await loadNotification();
    const { registerNotifier } = await import("../../../src/downloads/notification.ts");
    (global.browser.downloads as any).onCreated = undefined;
    (global.browser.notifications as any).onClicked = undefined;

    expect(() => registerNotifier()).not.toThrow();

    // Firefox has no notifications.onButtonClicked, and some embedders omit
    // the notifications namespace entirely; the button probe must stay quiet.
    (global.browser as any).notifications = undefined;
    expect(() => registerNotifier()).not.toThrow();
  });
});
