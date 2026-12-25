// Focused retry coverage extracted from the pipeline suite.
import {
  ActiveTransfers,
  Download,
  downloadState,
  Log,
  makeState,
  Notifier,
  options,
  OffscreenClient,
  SessionState,
  sessionStore,
  setCurrentBrowser,
} from "./download-flow.fixture.ts";
import * as RefererRules from "../../src/downloads/referer-rules.ts";

describe("automatic fetch fallback (retryViaFetch)", () => {
  const seedStartedDownload = async () => {
    const state = makeState({
      info: { url: "https://example.com/dir/file.png", pageUrl: "https://example.com/page" },
    });
    await Download.renameAndDownload(state);
  };

  beforeEach(() => {
    downloadState.records.clear();
    Download.downloadRuntime.pendingRetryFilenames.clear();
    options.fallbackFetch = true;
  });

  test("started downloads are recorded with what a retry needs", async () => {
    await seedStartedDownload();

    expect(downloadState.records.get(101)).toMatchObject({
      url: "https://example.com/dir/file.png",
      pageUrl: "https://example.com/page",
      filename: "downloads/file.png",
      conflictAction: "uniquify",
      viaFetch: false,
      retried: false,
    });
  });

  test("does not fetch-retry an original URL whose protection cannot be preserved", async () => {
    await seedStartedDownload();
    await Download.rememberStartedDownload(101, { allowOriginalUrlFallback: false });
    vi.mocked(global.fetch).mockClear();

    await expect(Download.retryViaFetch(101)).resolves.toBe(false);

    expect(global.fetch).not.toHaveBeenCalled();
  });

  test("retries a failed download once via a background fetch", async () => {
    await seedStartedDownload();
    options.includeFetchCredentials = true;

    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(202));

    const retried = await Download.retryViaFetch(101);

    expect(retried).toBe(true);
    expect(global.fetch).toHaveBeenCalledWith(
      "https://example.com/dir/file.png",
      expect.objectContaining({ credentials: "include", redirect: "follow" }),
    );
    expect(global.browser.downloads.download).toHaveBeenCalledWith({
      url: expect.stringMatching(/^blob:/),
      filename: "downloads/file.png",
      conflictAction: "uniquify",
    });
    // The retry is adopted as its own download and marks itself so a second
    // failure cannot loop
    expect(downloadState.records.get(202)).toMatchObject({ viaFetch: true, adopted: true });
    // The name is queued for onDeterminingFilename to consume, but Firefox has
    // no such listener, so the retry must clear its own entry — nothing else
    // ever would, and the dead blob URL would key it for the whole session.
    // The Chrome case below covers the queueing this must not defeat.
    expect(sessionStore.siFinalFilenames).toEqual({ version: 1, names: {} });

    // Only one retry per download
    await expect(Download.retryViaFetch(101)).resolves.toBe(false);
  });

  // The planned filename is not where a Save As save was headed: the user
  // chose the folder in the dialog, and only the dialog can ask again.
  test.each([
    [true, { saveAs: true }],
    [false, {}],
  ])("retries a save whose dialog was shown (%s) through the dialog", async (prompted, extra) => {
    await seedStartedDownload();
    await Download.rememberStartedDownload(101, { saveAsPrompted: prompted });
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(204));

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(global.browser.downloads.download).toHaveBeenCalledWith({
      url: expect.stringMatching(/^blob:/),
      filename: "downloads/file.png",
      conflictAction: "uniquify",
      ...extra,
    });
    expect(downloadState.records.get(204)).toMatchObject({ saveAsPrompted: prompted });
  });

  // Firefox seeds its picker with the name the conflict action resolves; the
  // Ask dialog used overwrite so it proposes the existing file's own name, and
  // its retry must ask the same way rather than propose name(1).ext.
  test.each([
    [true, true, "overwrite"],
    [false, true, "uniquify"],
    [true, false, "uniquify"],
  ])(
    "retries an Ask-about-existing-file save (%s, prompted %s) with %s",
    async (askAboutExistingFile, prompted, conflictAction) => {
      await seedStartedDownload();
      await Download.rememberStartedDownload(101, {
        saveAsPrompted: prompted,
        askAboutExistingFile,
      });
      global.fetch = vi.fn(() =>
        Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
      ) as any;
      (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(205));

      await expect(Download.retryViaFetch(101)).resolves.toBe(true);

      expect(global.browser.downloads.download).toHaveBeenCalledWith(
        expect.objectContaining({ conflictAction }),
      );
    },
  );

  test("takes a dismissed retry dialog as the user's cancel, not a failure", async () => {
    const SaveHistory = await import("../../src/background/history.ts");
    await seedStartedDownload();
    await Download.rememberStartedDownload(101, { saveAsPrompted: true });
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() =>
      Promise.reject(new Error("Download canceled by the user")),
    );

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(SaveHistory.setHistoryStatus).toHaveBeenCalledWith("h-test", "USER_CANCELED");
    expect(Log.addLogEntry).not.toHaveBeenCalledWith("fallback fetch failed", expect.anything());
    expect(sessionStore.siPendingDownloads).toBe(0);
  });

  test("contains a History failure while recording a dismissed retry", async () => {
    const SaveHistory = await import("../../src/background/history.ts");
    vi.mocked(SaveHistory.setHistoryStatus).mockRejectedValueOnce(new Error("history gone"));
    await seedStartedDownload();
    await Download.rememberStartedDownload(101, { saveAsPrompted: true });
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() =>
      Promise.reject(new Error("Download canceled by the user")),
    );

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "retry cancellation history failed",
      "Error: history gone",
    );
  });

  test("leaves a retry's queued filename for Chrome's listener to consume", async () => {
    setCurrentBrowser("CHROME");
    await seedStartedDownload();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chrome-retry");
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(203));

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    // downloads.download can resolve before Chrome dispatches
    // onDeterminingFilename; clearing here would race it.
    expect(Object.values(sessionStore.siFinalFilenames?.names || {}).flat()).toContain(
      "downloads/file.png",
    );
  });

  test("rebinds the history entry to the replacement download with its startTime", async () => {
    const SaveHistory = await import("../../src/background/history.ts");
    await seedStartedDownload();
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);
    (global.browser.downloads as any).search = vi.fn(() =>
      Promise.resolve([{ id: 202, startTime: "2026-07-17T04:05:06.000Z" }]),
    );

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    // Without the rebind the entry would keep the dead original's identity
    // and the startTime-decides undo check would refuse the retried save.
    // The replacement id binds immediately (clearing the stale anchor) and
    // the startTime backfills off the await chain, so a fast completion is
    // never blocked behind the search round-trip.
    expect(SaveHistory.setHistoryDownloadId).toHaveBeenCalledWith("h-test", 202);
    await vi.waitFor(() =>
      expect(SaveHistory.anchorHistoryDownloadStartTime).toHaveBeenCalledWith(
        "h-test",
        202,
        "2026-07-17T04:05:06.000Z",
      ),
    );
  });

  test("the expected record carries the entry so the event path can rebind", async () => {
    await seedStartedDownload();
    const { mergeTrackedDownload } = await import("../../src/downloads/expected-downloads.ts");
    await mergeTrackedDownload(101, { conversionFailed: true });
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    // onDownloadCreated's matched branch binds id and startTime from the
    // event payload when it wins the race against cancelExpectedDownload.
    expect(Notifier.expectDownload).toHaveBeenCalledWith(
      expect.stringMatching(/^blob:/),
      expect.objectContaining({ historyEntryId: "h-test", conversionFailed: true }),
    );
  });

  test("a rejected direct rebind never fails the retry", async () => {
    const SaveHistory = await import("../../src/background/history.ts");
    await seedStartedDownload();
    vi.spyOn(SaveHistory, "setHistoryDownloadId").mockRejectedValue(new Error("write refused"));
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);

    // The direct bind is containment-wrapped off the await chain: a refused
    // history write must not turn a successful replacement into a failure.
    await expect(Download.retryViaFetch(101)).resolves.toBe(true);
    await vi.waitFor(() =>
      expect(Log.addLogEntry).toHaveBeenCalledWith(
        "retry history binding failed",
        "Error: write refused",
      ),
    );
  });

  test("does not report failure after the browser accepts a retry whose recovery write fails", async () => {
    await seedStartedDownload();
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);
    const update = vi.mocked(SessionState.updateSession);
    const realUpdate = update.getMockImplementation()!;
    let downloadRecordWrites = 0;
    update.mockImplementation((...args) => {
      if (args[2] === "siDownloads" && ++downloadRecordWrites === 2) {
        return Promise.reject(new Error("session record unavailable"));
      }
      return realUpdate(...args);
    });

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(2);
    expect(downloadState.records.get(202)).toMatchObject({ viaFetch: true, adopted: true });
    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "accepted retry recovery record failed",
      "Error: session record unavailable",
    );
  });

  test("cancels an accepted retry when cancellation races its failed recovery write", async () => {
    await seedStartedDownload();
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);
    vi.mocked(global.browser.downloads.cancel).mockRejectedValueOnce(new Error("already stopped"));
    const update = vi.mocked(SessionState.updateSession);
    const realUpdate = update.getMockImplementation()!;
    let downloadRecordWrites = 0;
    update.mockImplementation((...args) => {
      if (args[2] === "siDownloads" && ++downloadRecordWrites === 2) {
        expect(ActiveTransfers.cancelActiveTransfer("h-test")).toBe(true);
        return Promise.reject(new Error("session record unavailable"));
      }
      return realUpdate(...args);
    });

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(global.browser.downloads.cancel).toHaveBeenCalledWith(202);
  });

  test("contains retry cleanup failure after browser acceptance", async () => {
    await seedStartedDownload();
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);
    const update = vi.mocked(SessionState.updateSession);
    const realUpdate = update.getMockImplementation()!;
    let pendingWrites = 0;
    update.mockImplementation((...args) => {
      if (args[2] === "siPendingDownloads" && ++pendingWrites === 2) {
        return Promise.reject(new Error("cleanup unavailable"));
      }
      return realUpdate(...args);
    });

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(Log.addLogEntry).toHaveBeenCalledWith(
      "retry session cleanup failed",
      "Error: cleanup unavailable",
    );
  });

  test("re-derives Referer protection for the retry fetch", async () => {
    await seedStartedDownload();
    options.setRefererHeader = true;
    options.setRefererHeaderFilter = "*://example.com/*";
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);
    const withReferer = vi.spyOn(RefererRules, "withRequestReferer");

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(withReferer).toHaveBeenCalledWith(
      "https://example.com/dir/file.png",
      "https://example.com/page",
      expect.any(Function),
    );
  });

  // Firefox sets the Referer natively on the direct download, so the record
  // bars the bare original-URL fallback that promptOnFailure would use. This
  // retry is not bare — it re-derives the Referer — so it must still run. It is
  // the only automatic fallback a protected Firefox download has, and the
  // default filter is exactly pixiv and mangadex.
  test("still fetch-retries a Firefox download whose Referer can be re-derived", async () => {
    setCurrentBrowser("FIREFOX");
    options.setRefererHeader = true;
    options.setRefererHeaderFilter = "*://example.com/*";
    await seedStartedDownload();
    expect(downloadState.records.get(101)).toMatchObject({ allowOriginalUrlFallback: false });

    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);
    const withReferer = vi.spyOn(RefererRules, "withRequestReferer");

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(withReferer).toHaveBeenCalledWith(
      "https://example.com/dir/file.png",
      "https://example.com/page",
      expect.any(Function),
    );
  });

  test("retries without Referer protection when the feature is off", async () => {
    await seedStartedDownload();
    options.setRefererHeader = false;
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);
    const withReferer = vi.spyOn(RefererRules, "withRequestReferer");

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(withReferer).not.toHaveBeenCalled();
  });

  test("keeps a source-sidecar retry quiet from its first browser event", async () => {
    await seedStartedDownload();
    await Download.rememberStartedDownload(101, { sourceSidecar: true });
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(Notifier.expectDownload).toHaveBeenCalledWith(expect.stringMatching(/^blob:/), {
      privateContext: false,
      sourceSidecar: true,
      historyEntryId: "h-test",
      webhookEligible: false,
      webhookDownloadId: 101,
    });
    expect(downloadState.records.get(202)).toMatchObject({
      adopted: true,
      sourceSidecar: true,
      viaFetch: true,
      webhookDownloadId: 101,
    });
  });

  test("carries a pending source sidecar so a retried completion still writes it", async () => {
    await seedStartedDownload();
    await Download.rememberStartedDownload(101, {
      pendingSourceSidecar: { sourceUrl: "https://x/source.png" },
    });
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    // The completion may merge from the provisional expected record before
    // rememberStartedDownload persists the full one; losing the pending
    // sidecar here would silently skip the source shortcut for retried saves.
    expect(Notifier.expectDownload).toHaveBeenCalledWith(expect.stringMatching(/^blob:/), {
      privateContext: false,
      pendingSourceSidecar: { sourceUrl: "https://x/source.png" },
      historyEntryId: "h-test",
      webhookEligible: false,
      webhookDownloadId: 101,
    });
  });

  test("carries a pending history move to a fetch retry", async () => {
    await seedStartedDownload();
    const pendingHistoryMove = {
      historyId: "old-history",
      downloadId: 100,
      filename: "old/file.png",
    };
    await Download.rememberStartedDownload(101, { pendingHistoryMove });
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(Notifier.expectDownload).toHaveBeenCalledWith(expect.stringMatching(/^blob:/), {
      privateContext: false,
      historyEntryId: "h-test",
      pendingHistoryMove,
      webhookEligible: false,
      webhookDownloadId: 101,
    });
  });

  test("carries webhookEligible to the provisional record for a public retry", async () => {
    const state = makeState({
      info: {
        url: "https://example.com/dir/file.png",
        pageUrl: "https://example.com/page",
        selectedUrl: "https://example.com/picked.png",
        webhookEligible: true,
      },
    });
    await Download.renameAndDownload(state);
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(202);

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    // A completion landing before rememberStartedDownload below persists the
    // full record must still see webhookEligible on this provisional one, or
    // an otherwise-eligible public retry's completion webhook silently drops.
    expect(Notifier.expectDownload).toHaveBeenCalledWith(
      expect.stringMatching(/^blob:/),
      expect.objectContaining({
        webhookEligible: true,
        webhookReportedUrl: "https://example.com/picked.png",
      }),
    );
  });

  test("re-gates a private retry's provisional record even if the stored record was marked eligible", async () => {
    setCurrentBrowser("FIREFOX");
    const state = makeState({
      info: {
        url: "https://example.com/private/file.png",
        pageUrl: "https://example.com/private",
        currentTab: { incognito: true },
      },
    });
    await Download.renameAndDownload(state);
    // Defensive: even if a stored record somehow carried webhookEligible from
    // an inconsistent write, this retry's own privateContext must still
    // refuse it — the private gate must never be weakened by this carry-over.
    await Download.rememberStartedDownload(101, { webhookEligible: true });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:private-webhook-retry");
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(202));

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(Notifier.expectDownload).toHaveBeenCalledWith(
      "blob:private-webhook-retry",
      expect.objectContaining({ webhookEligible: false }),
    );
  });

  test("keeps a Firefox private retry private and clears its transient filename", async () => {
    setCurrentBrowser("FIREFOX");
    const state = makeState({
      info: {
        url: "https://example.com/private/file.png",
        pageUrl: "https://example.com/private",
        currentTab: { incognito: true },
      },
    });
    await Download.renameAndDownload(state);
    options.includeFetchCredentials = true;
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:private-retry");
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(202));

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(global.fetch).toHaveBeenCalledWith(
      "https://example.com/private/file.png",
      expect.objectContaining({ credentials: "omit", redirect: "follow" }),
    );
    expect(global.browser.downloads.download).toHaveBeenCalledWith({
      url: "blob:private-retry",
      filename: "downloads/file.png",
      conflictAction: "uniquify",
      incognito: true,
    });
    expect(Download.downloadRuntime.pendingRetryFilenames.has("blob:private-retry")).toBe(false);
    expect(sessionStore.siDownloads?.[202]).toBeUndefined();
  });

  test("guards an isolated Chrome private retry without persisting its metadata", async () => {
    setCurrentBrowser("CHROME");
    const state = makeState({
      info: {
        url: "https://example.com/private/file.png",
        pageUrl: "https://example.com/private",
        currentTab: { incognito: true },
      },
    });
    await Download.renameAndDownload(state);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:private-chrome-retry");
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(202));

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(sessionStore.siPrivatePendingDownloads).toBe(0);
    expect(sessionStore.siPendingDownloads).toBeUndefined();
    expect(sessionStore.siDownloads?.[202]).toBeUndefined();
  });

  test("keeps an admitted private retry recoverable after the option is disabled", async () => {
    setCurrentBrowser("FIREFOX");
    options.persistPrivateActivity = true;
    const state = makeState({
      info: {
        url: "https://example.com/private/file.png",
        pageUrl: "https://example.com/private",
        currentTab: { incognito: true },
      },
    });
    await Download.renameAndDownload(state);
    options.persistPrivateActivity = false;
    vi.mocked(SessionState.updateSession).mockClear();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:private-persisted-retry");
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(202));

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(SessionState.updateSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "siPendingDownloads",
      expect.any(Function),
    );
    expect(SessionState.updateSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "siFinalFilenames",
      expect.any(Function),
    );
    expect(sessionStore.siPendingDownloads).toBe(0);
    expect(sessionStore.siFinalFilenames).toEqual({ version: 1, names: {} });
    expect(sessionStore.siDownloads[202]).toMatchObject({
      privateContext: true,
      viaFetch: true,
      adopted: true,
      historyEntryId: "h-test",
    });
  });

  test("omits credentials from fallback fetching unless enabled", async () => {
    await seedStartedDownload();
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(203));

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(global.fetch).toHaveBeenCalledWith(
      "https://example.com/dir/file.png",
      expect.objectContaining({ credentials: "omit", redirect: "follow" }),
    );
  });

  test("cleans pending retry state when the browser rejects the retry", async () => {
    await seedStartedDownload();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:retry-rejected");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.reject(new Error("denied")));

    await expect(Download.retryViaFetch(101)).resolves.toBe(false);

    expect(sessionStore.siPendingDownloads).toBe(0);
    expect(sessionStore.siFinalFilenames).toEqual({ version: 1, names: {} });
    expect(Download.downloadRuntime.pendingRetryFilenames.has("blob:retry-rejected")).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:retry-rejected");
  });

  test("does not save an HTTP error body as fetched content", async () => {
    global.fetch = vi.fn(() => Promise.resolve({ ok: false, status: 503, blob: vi.fn() })) as any;

    await expect(Download.acquireFetchedUrl("https://x/error")).resolves.toEqual({
      url: "https://x/error",
      source: "fetch-fallback-direct",
    });
    expect(Log.addLogEntry).toHaveBeenCalledWith("fetch download failed", "Error: HTTP 503");
  });

  test("survives a service worker restart: retry works from the persisted record", async () => {
    await seedStartedDownload();

    // the record is persisted to storage.session alongside the in-memory map
    expect(sessionStore.siDownloads[101]!).toMatchObject({
      url: "https://example.com/dir/file.png",
      filename: "downloads/file.png",
    });

    // a restart wipes the in-memory map; storage.session survives
    downloadState.records.clear();
    expect(await Download.getStartedDownload(101)).toMatchObject({
      url: "https://example.com/dir/file.png",
    });

    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    (global.browser.downloads as any).download = vi.fn(() => Promise.resolve(303));

    // the fetch-retry still works even though the in-memory record is gone
    await expect(Download.retryViaFetch(101)).resolves.toBe(true);
    expect(global.browser.downloads.download).toHaveBeenCalled();
  });

  test("never retries downloads that already went through a fetch", async () => {
    downloadState.records.set(7, {
      url: "https://x/y.png",
      filename: "y.png",
      viaFetch: true,
      retried: false,
    });
    global.fetch = vi.fn() as any;

    await expect(Download.retryViaFetch(7)).resolves.toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test("does nothing when the option is disabled", async () => {
    await seedStartedDownload();
    options.fallbackFetch = false;
    global.fetch = vi.fn() as any;

    await expect(Download.retryViaFetch(101)).resolves.toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test("an HTTP error response does not start a second download", async () => {
    await seedStartedDownload();
    global.fetch = vi.fn(() => Promise.resolve({ ok: false, status: 403 })) as any;
    (global.browser.downloads as any).download = vi.fn();

    await expect(Download.retryViaFetch(101)).resolves.toBe(false);
    expect(global.browser.downloads.download).not.toHaveBeenCalled();
  });

  test("holds and releases a retry that has no history transfer owner", async () => {
    await seedStartedDownload();
    const record = downloadState.records.get(101)!;
    delete record.historyEntryId;
    const hold = vi.spyOn(ActiveTransfers, "holdTransferKeepalive");
    const release = vi.spyOn(ActiveTransfers, "releaseTransferKeepalive");
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:untracked-retry");
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(212);

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(hold).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith(hold.mock.calls[0]![0]);
    expect(Download.downloadRuntime.ownedObjectUrls.get(212)).toBe("blob:untracked-retry");
  });

  test("cancels a replacement accepted after its transfer was aborted", async () => {
    await seedStartedDownload();
    const historyEntryId = downloadState.records.get(101)!.historyEntryId!;
    const register = vi.spyOn(ActiveTransfers, "registerActiveTransfer");
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:aborted-retry");
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    let acceptDownload!: (id: number) => void;
    vi.mocked(global.browser.downloads.download)
      .mockClear()
      .mockReturnValue(
        new Promise<number>((resolve) => {
          acceptDownload = resolve;
        }),
      );
    global.browser.downloads.cancel = vi.fn(() => Promise.reject(new Error("already gone")));

    const retry = Download.retryViaFetch(101);
    await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalledOnce());
    const controller = register.mock.calls.at(-1)![1];
    controller.abort();
    acceptDownload(213);

    // Handled, exactly as when the abort lands before the download resolves:
    // the caller reports a failure for an unhandled retry, which would overwrite
    // the user's own USER_CANCELED and notify them their cancel failed.
    await expect(retry).resolves.toBe(true);
    expect(global.browser.downloads.cancel).toHaveBeenCalledWith(213);
    expect(ActiveTransfers.getActiveTransfer(historyEntryId)).toBeUndefined();
  });

  test("releases offscreen content when the replacement download is rejected", async () => {
    await seedStartedDownload();
    vi.spyOn(OffscreenClient, "canUse").mockReturnValue(true);
    vi.spyOn(OffscreenClient, "fetchContent").mockResolvedValue({
      downloadUrl: "blob:offscreen-retry",
      offscreenRequestId: "offscreen-request",
    } as any);
    vi.spyOn(OffscreenClient, "release").mockRejectedValue(new Error("worker stopped"));
    vi.mocked(global.browser.downloads.download).mockRejectedValue(new Error("denied"));

    await expect(Download.retryViaFetch(101)).resolves.toBe(false);

    expect(OffscreenClient.release).toHaveBeenCalledWith("offscreen-request");
    expect(Download.downloadRuntime.pendingRetryFilenames.has("blob:offscreen-retry")).toBe(false);
  });

  test("adopts a successful offscreen retry without claiming ownership of its URL", async () => {
    await seedStartedDownload();
    vi.spyOn(OffscreenClient, "canUse").mockReturnValue(true);
    vi.spyOn(OffscreenClient, "fetchContent").mockResolvedValue({
      downloadUrl: "blob:offscreen-success",
      offscreenRequestId: "offscreen-success-request",
    } as any);
    vi.mocked(global.browser.downloads.download).mockResolvedValue(215);

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(Download.downloadRuntime.ownedObjectUrls.has(215)).toBe(false);
    expect(downloadState.records.get(215)).toMatchObject({
      adopted: true,
      viaFetch: true,
      offscreenRequestId: "offscreen-success-request",
    });
  });

  test("treats an aborted in-flight fetch as handled", async () => {
    await seedStartedDownload();
    const register = vi.spyOn(ActiveTransfers, "registerActiveTransfer");
    vi.spyOn(OffscreenClient, "canUse").mockReturnValue(true);
    let rejectFetch!: (error: Error) => void;
    vi.spyOn(OffscreenClient, "fetchContent").mockReturnValue(
      new Promise((_, reject) => {
        rejectFetch = reject;
      }) as ReturnType<typeof OffscreenClient.fetchContent>,
    );

    const retry = Download.retryViaFetch(101);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    register.mock.calls[0]![1].abort();
    rejectFetch(new Error("aborted"));

    await expect(retry).resolves.toBe(true);
    expect(Log.addLogEntry).not.toHaveBeenCalledWith("fallback fetch failed", expect.anything());
  });

  test("records a private fetch failure without exposing it to shared state", async () => {
    setCurrentBrowser("FIREFOX");
    await Download.renameAndDownload(
      makeState({
        info: {
          url: "https://example.com/private/file.png",
          currentTab: { incognito: true },
        },
      }),
    );
    global.fetch = vi.fn(() => Promise.reject(new Error("network denied"))) as any;

    await expect(Download.retryViaFetch(101)).resolves.toBe(false);

    expect(Log.addLogEntry).toHaveBeenCalledWith("fallback fetch failed", "Error: network denied", {
      privateContext: true,
    });
  });

  test("keeps Chrome's transient filename until its synchronous listener consumes it", async () => {
    setCurrentBrowser("CHROME");
    await seedStartedDownload();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chrome-retry");
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;
    vi.mocked(global.browser.downloads.download).mockResolvedValue(214);

    await expect(Download.retryViaFetch(101)).resolves.toBe(true);

    expect(Download.downloadRuntime.pendingRetryFilenames.get("blob:chrome-retry")).toBe(
      "downloads/file.png",
    );
  });

  test("unknown download ids resolve false", async () => {
    await expect(Download.retryViaFetch(999)).resolves.toBe(false);
  });

  test("does not retry an incomplete persisted record", async () => {
    downloadState.records.set(101, { pageUrl: "https://example.com/page" });
    global.fetch = vi.fn() as any;

    await expect(Download.retryViaFetch(101)).resolves.toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test("an immediately rejected downloads.download falls back to fetch once", async () => {
    setCurrentBrowser("CHROME");
    (global.browser.downloads as any).download = vi
      .fn()
      .mockRejectedValueOnce(new Error("data: URLs are not supported"))
      .mockResolvedValue(303);
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, blob: () => Promise.resolve(new Blob(["bytes"])) }),
    ) as any;

    await Download.renameAndDownload(makeState());

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(2);
    expect(vi.mocked(global.browser.downloads.download).mock.calls[1]![0]!.url).toMatch(/^blob:/);
    expect(downloadState.records.get(303)).toMatchObject({ viaFetch: true });
  });

  test("immediate rejection does not fall back when disabled", async () => {
    setCurrentBrowser("CHROME");
    options.fallbackFetch = false;
    (global.browser.downloads as any).download = vi.fn(() => Promise.reject(new Error("nope")));
    global.fetch = vi.fn() as any;

    await Download.renameAndDownload(makeState());

    expect(global.browser.downloads.download).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
