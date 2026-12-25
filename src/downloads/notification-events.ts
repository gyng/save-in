import { webExtensionApi } from "../platform/web-extension-api.ts";
import { getMessage } from "../platform/localization.ts";

// https://developer.mozilla.org/en-US/Add-ons/WebExtensions/API/notifications

import {
  allowUnroutedDownload,
  cancelExpectedDownload,
  expectDownload,
  findExpectedDownload,
  getTrackedDownload,
  mergeTrackedDownload,
  removeTrackedDownload,
  settleUnroutedDownload,
  takeUnroutedDownload,
} from "./expected-downloads.ts";
import { isPrivateDownloadRecord } from "./download-state.ts";
import type { DownloadRecord } from "./download-state.ts";
import type { HistoryEntry } from "../shared/history-types.ts";
import { downloadsState } from "./download-state-instances.ts";
import { historyDisplayUrl } from "../shared/data-url.ts";
import { getSession, normalizeSessionCounter } from "../shared/session-state.ts";
import { claimInheritedPendingDownload } from "./notification-recovery.ts";
import { options, shouldPersistActivity } from "../config/options-data.ts";
import { deliverDownloadOutcomeWebhook } from "./webhook-delivery.ts";
import {
  BROWSER_LAST_USED_NOTICE_SESSION_KEY,
  PRIVATE_PENDING_DOWNLOADS_SESSION_KEY,
} from "../shared/storage-keys.ts";
import {
  BROWSERS,
  CURRENT_BROWSER,
  WEB_EXTENSION_CAPABILITIES,
} from "../platform/chrome-detector.ts";
import {
  browserDownloadHistoryInput,
  BrowserDownloadRouting,
  isOrdinaryBrowserDownload,
  isReroutableBrowserDownload,
  matchesBrowserDownloadFilter,
  proposedFilename,
} from "./browser-downloads.ts";
import { extensionSessionStorage } from "../platform/storage-areas.ts";
import { downloadPorts } from "./ports.ts";
import {
  buildSuccessNotificationTitle,
  downloadFailureReason,
  getDownloadFailure as isDownloadFailure,
  isRetryableDownloadFailure,
} from "./notification-model.ts";
import {
  createNotification,
  ERROR_ICON_URL,
  EXTENSION_NOTIFICATION_STREAMS,
} from "./notification-runtime.ts";
import { GROUP_NOTIFICATION_PREFIX, notifySaveOutcome } from "./notification-groups.ts";
import { openOptionsAt } from "./open-options.ts";
import { OPTIONS_TARGETS } from "../shared/options-target.ts";
import type { OptionsTarget } from "../shared/options-target.ts";
import { knownFailureReason } from "../shared/failure-reason.ts";
import type { ExtensionNotificationStream } from "./notification-runtime.ts";
import { resolveFirefoxDownloadContext } from "./auth-context.ts";
import {
  mayBeAtRoute,
  nameBeforeCollision,
  searchDownloadStartTime,
  undoDownloadAndMark,
  type ExpectedDownloadIdentity,
} from "./undo-download.ts";
import {
  isGeneratedDownload,
  keepsBrowserFile,
  removeReplacedDownload,
  rerouteGeneratedDownload,
} from "./blob-browser-download.ts";
import { abandonPendingHistoryMove, completePendingHistoryMove } from "./history-move.ts";
import {
  deriveDownloadsRoot,
  getDownloadsRoot,
  relativeDirectoryWithinRoot,
  rememberDownloadsRoot,
} from "./browser-last-used.ts";
import { releaseTerminalDownload, waitForLateRouteCancellation } from "./terminal-download.ts";
import { isDiscardedConflictDownload, nativeConflictAction } from "./conflict-resolution.ts";

type HostDownloadItem = Parameters<
  Parameters<typeof webExtensionApi.downloads.onCreated.addListener>[0]
>[0];
type HostDownloadDelta = Parameters<
  Parameters<typeof webExtensionApi.downloads.onChanged.addListener>[0]
>[0];

// Chrome's notifications API can reject SVG iconUrl values with "Unable to
// download all specified images". Use the shipped raster app icon for the
// native notification surface; status remains explicit in the title and the
// SVG variants remain available to HTML UI where vector images are reliable.
const SUCCESS_ICON_URL = "icons/ic_archive_black_128px.png";

const historyPort = downloadPorts.history;
const logPort = downloadPorts.log;
const backgroundRuntime = downloadPorts.runtime;
const notificationUndoTasks = new Map<number, Promise<void>>();
const downloadChangeTasks = new Map<number, Promise<void>>();

const addDownloadLog = (record: DownloadRecord, message: string, data?: unknown): unknown =>
  isPrivateDownloadRecord(record)
    ? logPort.add(message, data, { privateContext: true })
    : logPort.add(message, data);

const bindHistoryDownloadId = (
  historyEntryId: string | null | undefined,
  downloadId: number,
  startTime: string | undefined,
  privateContext: boolean,
): void => {
  void historyPort.setDownloadId(historyEntryId, downloadId, startTime).catch((error) =>
    privateContext
      ? logPort.add("download event history binding failed", String(error), {
          privateContext: true,
        })
      : logPort.add("download event history binding failed", String(error)),
  );
};

// Evaluating rules, or asking the page for a generated file, can take longer than
// a small download, whose only completion event then found no record to update.
const reconcileObservedDownload = async (downloadId: number): Promise<void> => {
  const [item] = await webExtensionApi.downloads.search({ id: downloadId }).catch(() => []);
  const record = await getTrackedDownload(downloadId);
  if (!record || !item || item.state === "in_progress") return;
  await handleObservedBrowserDownload(
    {
      id: downloadId,
      state: { current: item.state },
      // A paused download is also "interrupted", but may still finish.
      canResume: { current: item.canResume },
      ...(item.error ? { error: { current: item.error } } : {}),
    },
    record,
  );
};

// Handlers are registered once at load, by registerNotifier in notification.ts:
// MV3 workers must register listeners synchronously or they miss the very
// event that woke them. Notifier options are read from the shared `options`
// global at event time, after awaiting init.
export const onDownloadCreated = async (item: HostDownloadItem) => {
  if (backgroundRuntime.ready) {
    await backgroundRuntime.ready.catch(() => {});
  }

  // Never adopt a download another extension initiated — a leaked pending
  // count must not track it as ours and fire a spurious notification. Only a
  // KNOWN-different byExtensionId is rejected, because an absent one proves
  // nothing: Chrome omits the key from this event's item entirely, including
  // for downloads we started ourselves (measured on 150 — downloads.search
  // returns our own id for the same download moments later). So an absent id
  // is left to the counters below, and this test only ever fires for a
  // genuinely foreign extension — our own id would pass it either way.
  if (
    item.byExtensionId &&
    webExtensionApi.runtime &&
    item.byExtensionId !== webExtensionApi.runtime.id
  ) {
    return;
  }

  const finalUrlValue: unknown = Reflect.get(item, "finalUrl");
  const finalUrl = typeof finalUrlValue === "string" ? finalUrlValue : undefined;
  const matched = findExpectedDownload(item.url, finalUrl);
  // Private ordinary downloads are tracked only under both explicit opt-ins;
  // they are never experimentally replaced. Save In-owned private downloads
  // use the expected record below, whose storage policy follows the same
  // private-activity setting.
  if (
    item.incognito &&
    !isPrivateDownloadRecord(matched?.record || {}) &&
    !(
      (options.trackBrowserDownloads || options.browserDownloadsUpdateLastUsed) &&
      shouldPersistActivity(true)
    )
  ) {
    return;
  }
  if (matched) {
    cancelExpectedDownload(matched);
    const observedBrowserDownload = matched.record?.observedBrowserDownload === true;
    await mergeTrackedDownload(item.id, {
      ...matched.record,
      adopted: !observedBrowserDownload,
      currentFilename: item.filename,
      url: item.url,
      privateContext: item.incognito === true || isPrivateDownloadRecord(matched.record || {}),
    });
    if (matched.record?.historyEntryId) {
      bindHistoryDownloadId(
        matched.record.historyEntryId,
        item.id,
        item.startTime,
        item.incognito === true || isPrivateDownloadRecord(matched.record),
      );
    }
    return;
  }

  // executeBrowserDownload records its own item as adopted in the same task
  // that drops its expectation, so an event that lost that race is already
  // claimed and must not spend an inherited restart slot or be re-tracked.
  if (downloadsState.records.get(item.id)?.adopted === true) return;
  // Save In's own failure Save As prompt is neither a save to watch nor an
  // ordinary browser download, and Chrome reports it without our ownership.
  if (takeUnroutedDownload("created", item.id, [item.url, finalUrl])) return;

  // Chrome strips both Incognito and extension ownership from our download's
  // onCreated item. If an isolated private request survived a worker restart,
  // every unclaimed item is ambiguous until the short recovery lease expires.
  // Keep the counter untouched so concurrent event ordering cannot swap a
  // public request into the private slot and then adopt the private one.
  if (
    CURRENT_BROWSER === BROWSERS.CHROME &&
    normalizeSessionCounter(
      (await getSession(extensionSessionStorage, PRIVATE_PENDING_DOWNLOADS_SESSION_KEY))[
        PRIVATE_PENDING_DOWNLOADS_SESSION_KEY
      ],
    ) > 0
  ) {
    return;
  }
  // The expectation list is lost if the MV3 service worker restarted between
  // requesting the download and this event. The recovery lease is a COUNTER
  // (not a boolean) so several downloads created after one restart are all
  // recovered — a boolean dropped every one past the first.
  if (await claimInheritedPendingDownload()) {
    await mergeTrackedDownload(item.id, {
      adopted: true,
      currentFilename: item.filename,
      url: item.url,
    });
    return;
  }

  const ordinaryBrowserDownload = isOrdinaryBrowserDownload(item);
  const browserDownloadUrl = finalUrl || item.url;
  if (
    !ordinaryBrowserDownload ||
    !matchesBrowserDownloadFilter(
      browserDownloadUrl,
      options.browserDownloadFilter,
      options.browserDownloadExcludeFilter,
      options.browserDownloadFiltersEnabled,
    )
  ) {
    return;
  }

  if (
    CURRENT_BROWSER === BROWSERS.FIREFOX &&
    !item.incognito &&
    !WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion &&
    options.routeBrowserDownloadsFirefox &&
    isReroutableBrowserDownload(item)
  ) {
    const original = { ...item, filename: await nameBeforeCollision(item) };
    const filename = await BrowserDownloadRouting.route(original);
    if (filename && !keepsBrowserFile(filename, original.filename)) {
      const historyEntryId = historyPort.add(
        {
          timestamp: new Date().toISOString(),
          url: browserDownloadUrl,
          finalFullPath: filename,
          routed: true,
          mechanism: "firefox-replacement",
          ...browserDownloadHistoryInput(original),
        },
        { privateContext: false },
      );
      // A small file can finish first, and then there is nothing to cancel.
      let cancelError: unknown;
      const cancelled = await webExtensionApi.downloads.cancel(item.id).then(
        () => true,
        (error) => {
          cancelError = error;
          return false;
        },
      );
      if (!cancelled) {
        const [current] = await webExtensionApi.downloads.search({ id: item.id }).catch(() => []);
        if (current?.state !== "complete") {
          await historyPort.setStatus(historyEntryId, "FIREFOX_REROUTE_FAILED");
          logPort.add("Firefox browser download reroute failed", String(cancelError));
          return;
        }
        // Asking again may answer with an error page, which "overwrite" would put
        // over the only good copy. A file already in its place needs nothing more.
        if (options.conflictAction === "overwrite" && mayBeAtRoute(current.filename, filename)) {
          bindHistoryDownloadId(historyEntryId, item.id, item.startTime, false);
          await historyPort.patch(historyEntryId, { finalFullPath: current.filename });
          await historyPort.setStatus(historyEntryId, "complete", item.id);
          return;
        }
      }
      const expected = expectDownload(browserDownloadUrl, {
        ...(cancelled
          ? {}
          : {
              replacesDownload: {
                downloadId: item.id,
                url: item.url,
                ...(item.startTime ? { startTime: item.startTime } : {}),
              },
            }),
        observedBrowserDownload: true,
        adopted: false,
        browserDownloadRouted: true,
        filename,
        url: browserDownloadUrl,
        ...(historyEntryId ? { historyEntryId } : {}),
        allowOriginalUrlFallback: false,
      });
      try {
        if (cancelled) await webExtensionApi.downloads.erase({ id: item.id }).catch(() => {});
        const replacementId = await webExtensionApi.downloads.download({
          url: browserDownloadUrl,
          filename,
          conflictAction: nativeConflictAction(),
        });
        setTimeout(() => cancelExpectedDownload(expected), 10000);
        bindHistoryDownloadId(
          historyEntryId,
          replacementId,
          await searchDownloadStartTime(replacementId),
          false,
        );
      } catch (error) {
        cancelExpectedDownload(expected);
        await historyPort.setStatus(historyEntryId, "FIREFOX_REROUTE_FAILED");
        logPort.add("Firefox browser download reroute failed", String(error));
        // The user's own download is gone by now, so fetch the file unrouted.
        if (cancelled) {
          await webExtensionApi.downloads.download({ url: browserDownloadUrl }).catch(() => {});
        }
      }
      return;
    }
  }

  const generated =
    CURRENT_BROWSER === BROWSERS.FIREFOX && !item.incognito && isGeneratedDownload(item.url);
  if (generated && (await rerouteGeneratedDownload(item))) return;

  if (options.trackBrowserDownloads || options.browserDownloadsUpdateLastUsed) {
    const historyEntryId = options.trackBrowserDownloads
      ? historyPort.add(
          {
            timestamp: new Date().toISOString(),
            ...(item.incognito ? { private: true } : {}),
            // A page-built data: download's URL is its whole payload, often a
            // multi-megabyte canvas export. Store the display form, as
            // automatic saves do; undo matches this row by startTime.
            url: historyDisplayUrl(browserDownloadUrl),
            finalFullPath: item.filename,
            routed: false,
            mechanism: "browser-download",
            ...browserDownloadHistoryInput(item),
          },
          { privateContext: item.incognito === true },
        )
      : null;
    await mergeTrackedDownload(item.id, {
      observedBrowserDownload: true,
      adopted: false,
      currentFilename: item.filename,
      url: browserDownloadUrl,
      ...(historyEntryId ? { historyEntryId } : {}),
      allowOriginalUrlFallback: false,
      privateContext: item.incognito === true,
    });
    bindHistoryDownloadId(historyEntryId, item.id, item.startTime, item.incognito === true);
    if (CURRENT_BROWSER === BROWSERS.FIREFOX) await reconcileObservedDownload(item.id);
  }
};

// Undo is the only button the success notification carries (Chrome-only; see
// registerNotifier). The notification ID is the download ID, same contract as
// onNotificationClicked below.
const undoFromNotification = async (notId: string, downloadId: number) => {
  const record = await getTrackedDownload(downloadId);
  // Identity evidence follows the record when one exists: its url and
  // currentFilename track onChanged deltas, and its historyEntryId names the
  // exact entry whose startTime may weigh in. A record WITHOUT an entry id
  // must stay record-only — looking an entry up by a reused download id
  // could inject a foreign startTime that alone refuses a verifiable undo.
  // Only with no record at all does the NEWEST not-yet-undone entry for the
  // id stand in (ids repeat across Firefox sessions and after a Chrome
  // downloads-DB reset, and a failed completion write can leave a pending
  // status that still deserves an undo); that entry is then both the
  // evidence and the mark target.
  let entry: HistoryEntry | undefined;
  try {
    if (record?.historyEntryId) {
      entry = (await historyPort.entries(record.historyEntryId)).find(
        (candidate) => candidate.id === record.historyEntryId,
      );
    } else if (!record) {
      entry = (await historyPort.entries()).findLast(
        (candidate) => candidate.downloadId === downloadId && candidate.status !== "undone",
      );
    }
  } catch {
    // History being unreadable degrades to record-only evidence; the undo
    // still refuses when that leaves nothing to verify.
  }
  const historyEntryId = record?.historyEntryId ?? entry?.id;
  const expected: ExpectedDownloadIdentity = {
    // A failed history rebind can leave the named entry pointing at an older
    // browser download id. Its timestamp must not veto the current record's
    // URL or filename evidence.
    startTime: entry?.downloadId === downloadId ? entry.downloadStartTime : undefined,
    url: record?.url || entry?.url,
    // || not ??: Chrome's onDownloadCreated merges an empty-string filename at
    // creation, which must fall through to the routed record.filename.
    filename: record?.currentFilename || record?.filename || entry?.finalFullPath,
  };
  // A refused undo must not be a silent no-op: the notification stays, so the
  // user needs to hear that clicking it did nothing.
  const reportUndoRefused = () =>
    createNotification(
      `save-in-not-${EXTENSION_NOTIFICATION_STREAMS.DOWNLOAD_FAILURE}`,
      {
        type: "basic",
        title: getMessage("extensionName"),
        iconUrl: ERROR_ICON_URL,
        message: getMessage("historyUndoFailed") || "Could not undo this save.",
      },
      options && options.notifyDuration,
      { privateContext: undoPrivateContext() },
    );
  // These diagnostics describe a record this handler already looked up, so
  // they must honor its private-debug-log gate the same way addDownloadLog
  // does above — the record (or, once it exists, the history entry it
  // fell back to) decides whether the message is eligible to log at all.
  // DownloadRecord and HistoryEntry spell the flag differently, so both are
  // checked explicitly rather than merged into one shape.
  const undoPrivateContext = () => isPrivateDownloadRecord(record || {}) || entry?.private === true;
  if (!expected.startTime && !expected.url && !expected.filename) {
    // Firefox ids are session-scoped; with no record and no entry there is
    // nothing to verify the id against, so undo must refuse outright.
    logPort.add(
      "undo refused: no identity evidence",
      { downloadId },
      {
        privateContext: undoPrivateContext(),
      },
    );
    await reportUndoRefused();
    return;
  }
  const entryToMark = historyEntryId;
  const result = await undoDownloadAndMark(downloadId, expected, async () => {
    if (entryToMark) {
      await historyPort.setStatus(entryToMark, "undone", downloadId);
      return;
    }
    // A record without a history entry (never persisted): the undo itself is
    // identity-verified, only the History mark has nothing to attach to.
    logPort.add(
      "undo could not mark history",
      { downloadId },
      {
        privateContext: undoPrivateContext(),
      },
    );
  });
  if (result.undone) {
    await Promise.resolve(webExtensionApi.notifications.clear(notId)).catch(() => {});
    return;
  }
  logPort.add("undo refused", { downloadId }, { privateContext: undoPrivateContext() });
  await reportUndoRefused();
};

export const onNotificationButtonClicked = (notId: string, buttonIndex: number) => {
  if (buttonIndex !== 0) return;
  if (!/^(0|[1-9]\d*)$/.test(notId)) return;
  const downloadId = Number(notId);
  if (!Number.isSafeInteger(downloadId)) return;

  const pending = notificationUndoTasks.get(downloadId);
  if (pending) return pending;

  const task = undoFromNotification(notId, downloadId).finally(() => {
    notificationUndoTasks.delete(downloadId);
  });
  notificationUndoTasks.set(downloadId, task);
  return task;
};

const STREAM_TARGETS = {
  [EXTENSION_NOTIFICATION_STREAMS.BROWSER_LAST_USED]: OPTIONS_TARGETS.BROWSER_LAST_USED,
  [EXTENSION_NOTIFICATION_STREAMS.CONFLICT_SKIP]: OPTIONS_TARGETS.HISTORY,
  [EXTENSION_NOTIFICATION_STREAMS.DOWNLOAD_FAILURE]: OPTIONS_TARGETS.HISTORY,
  [EXTENSION_NOTIFICATION_STREAMS.EXTERNAL_DOWNLOAD_REJECTION]: OPTIONS_TARGETS.EXTERNAL_REQUESTS,
  [EXTENSION_NOTIFICATION_STREAMS.LINK_PREFERRED]: OPTIONS_TARGETS.PREFER_LINKS,
  [EXTENSION_NOTIFICATION_STREAMS.PREFER_LINKS_PATTERN_ERROR]: OPTIONS_TARGETS.PREFER_LINKS_FILTER,
  [EXTENSION_NOTIFICATION_STREAMS.ROUTE_MATCH]: OPTIONS_TARGETS.RULES,
  [EXTENSION_NOTIFICATION_STREAMS.ROUTE_MISS]: OPTIONS_TARGETS.RULES,
  [EXTENSION_NOTIFICATION_STREAMS.SAVED_SOURCE_SKIP]: OPTIONS_TARGETS.HISTORY,
} satisfies Record<Exclude<ExtensionNotificationStream, "general">, OptionsTarget>;
const NOTIFICATION_TARGETS = new Map<string, OptionsTarget>(
  Object.entries(STREAM_TARGETS).map(([stream, target]) => [`save-in-not-${stream}`, target]),
);

export const onNotificationClicked = async (notId: string): Promise<void> => {
  const target = NOTIFICATION_TARGETS.get(notId);
  if (target) return openOptionsAt(target);
  if (notId.startsWith(GROUP_NOTIFICATION_PREFIX)) {
    // Isolated private saves leave nothing in History to look at.
    const isPrivate = notId.startsWith(`${GROUP_NOTIFICATION_PREFIX}private-`);
    // The click may be what started this background, before the options loaded.
    if (isPrivate) await backgroundRuntime.ready?.catch(() => {});
    if (isPrivate && !shouldPersistActivity(true)) return;
    return openOptionsAt(OPTIONS_TARGETS.HISTORY);
  }

  // notification ID should be set to download ID on download creation
  if (!/^(0|[1-9]\d*)$/.test(notId)) return;
  const downloadId = Number(notId);
  if (!Number.isSafeInteger(downloadId)) return;
  const [item] = await webExtensionApi.downloads.search({ id: downloadId });
  // There is no file to show for a failed save or one deleted since.
  if (item?.state !== "complete" || item.exists === false) {
    return openOptionsAt(OPTIONS_TARGETS.HISTORY);
  }
  await webExtensionApi.downloads.show(downloadId);
};

// How this delta's outcome gets reported, read once when it arrives. The
// handler awaits repeatedly, so reading these live would let an options change
// mid-download report one save two different ways.
const readNotifySettings = () => ({
  onSuccess: options && options.notifyOnSuccess,
  onFailure: options && options.notifyOnFailure,
  duration: options && options.notifyDuration,
  promptOnFailure: options && options.promptOnFailure,
});
type NotifySettings = ReturnType<typeof readNotifySettings>;

// Record the final outcome against the history entry, independent of whether
// success/failure notifications are enabled.
const recordHistoryStatus = async (downloadId: number, status: string): Promise<void> => {
  // Read from memory, or the persisted copy if the worker restarted since
  // the download started (so a mid-restart download still gets its status)
  const started = await getTrackedDownload(downloadId);
  if (!started || !started.historyEntryId) return;
  if (status === "complete") {
    try {
      const items = await webExtensionApi.downloads.search({ id: downloadId });
      const item = items && items[0];
      const size = item ? (item.fileSize > 0 ? item.fileSize : item.totalBytes) : 0;
      await historyPort.setStatus(
        started.historyEntryId,
        status,
        downloadId,
        size > 0 ? size : undefined,
      );
    } catch {
      await historyPort.setStatus(started.historyEntryId, status, downloadId);
    }
    return;
  }
  await historyPort.setStatus(started.historyEntryId, status, downloadId);
};

// A download Save In only watches: the browser owns it, so none of the
// adoption pipeline below applies — just keep its history entry current.
const handleObservedBrowserDownload = async (
  downloadDelta: HostDownloadDelta,
  record: DownloadRecord,
): Promise<void> => {
  const currentFilename = downloadDelta.filename?.current;
  if (currentFilename) {
    await mergeTrackedDownload(downloadDelta.id, { currentFilename });
    if (record.historyEntryId) {
      await historyPort.patch(record.historyEntryId, { finalFullPath: currentFilename });
    }
  }
  const complete = downloadDelta.state?.current === "complete";
  const failed = isDownloadFailure(downloadDelta, WEB_EXTENSION_CAPABILITIES.downloadDeltaFilename);
  if (!complete && !failed) return;
  if (complete && record.replacesDownload) {
    await removeReplacedDownload(downloadDelta.id, record.replacesDownload);
  }

  let fileSize: number | undefined;
  if (complete && record.historyEntryId) {
    try {
      const [item] = await webExtensionApi.downloads.search({ id: downloadDelta.id });
      const bytes = item && (item.fileSize > 0 ? item.fileSize : item.totalBytes);
      fileSize = bytes !== undefined && bytes > 0 ? bytes : undefined;
      // Chrome writes the row in onCreated, before it has chosen a filename,
      // and the delta that names the file can be handled after this one. The
      // finished item is authoritative, so a complete row never lacks its path.
      if (item?.filename && item.filename !== (currentFilename || record.currentFilename)) {
        await historyPort.patch(record.historyEntryId, { finalFullPath: item.filename });
      }
    } catch {
      // Completion remains valid when the lookup is unavailable.
    }
  }
  // onCreated wrote this row before onDeterminingFilename had decided anything,
  // so it could only claim routed:false. Chrome's answer reaches the record
  // instead, and this delta is the first point where it has certainly landed —
  // the Firefox path already knows its answer when it writes the row.
  if (record.browserDownloadRouted === true && record.historyEntryId) {
    const { proposedName } = record;
    await historyPort.patch(record.historyEntryId, (entry) => ({
      routed: true,
      ...(proposedName ? { variables: { ...entry.variables, filename: proposedName } } : {}),
    }));
  }
  if (record.historyEntryId) {
    await historyPort.setStatus(
      record.historyEntryId,
      complete ? "complete" : downloadFailureReason(failed) || "failed",
      downloadDelta.id,
      fileSize,
    );
  }
  if (
    complete &&
    options.browserDownloadsUpdateLastUsed &&
    record.browserDownloadRouted !== true &&
    shouldPersistActivity(isPrivateDownloadRecord(record))
  ) {
    const finalFilename = currentFilename || record.currentFilename;
    const root = await getDownloadsRoot();
    const relative =
      finalFilename && typeof root === "string"
        ? relativeDirectoryWithinRoot(finalFilename, root)
        : null;
    let noticeReason: "needs-save" | "outside" | "unsupported" | null = null;
    if (relative && relative !== ".") {
      const updated = await downloadPorts.updateBrowserLastUsed?.(relative);
      if (updated !== true) noticeReason = "unsupported";
    } else if (relative !== ".") {
      noticeReason = typeof root === "string" ? "outside" : "needs-save";
    }
    if (noticeReason) {
      const notice = await extensionSessionStorage.get(BROWSER_LAST_USED_NOTICE_SESSION_KEY);
      if (Reflect.get(notice, BROWSER_LAST_USED_NOTICE_SESSION_KEY) !== noticeReason) {
        await extensionSessionStorage.set({
          [BROWSER_LAST_USED_NOTICE_SESSION_KEY]: noticeReason,
        });
        createNotification(
          `save-in-not-${EXTENSION_NOTIFICATION_STREAMS.BROWSER_LAST_USED}`,
          {
            type: "basic",
            title: getMessage("browserLastUsedNoticeTitle"),
            iconUrl: ERROR_ICON_URL,
            message:
              noticeReason === "needs-save"
                ? getMessage("browserLastUsedNeedsSave")
                : noticeReason === "outside"
                  ? getMessage("browserLastUsedOutsideDownloads")
                  : getMessage("browserLastUsedUnsupportedPath"),
          },
          undefined,
          { privateContext: isPrivateDownloadRecord(record) },
        );
      }
    }
  }
  await removeTrackedDownload(downloadDelta.id);
};

// CHROME
// Chrome does not have the filename in the initial DownloadItem,
// so extract it from the DownloadDelta
const syncChromeDeltaFilename = async (
  downloadDelta: HostDownloadDelta,
  record: DownloadRecord,
): Promise<void> => {
  if (!WEB_EXTENSION_CAPABILITIES.downloadDeltaFilename) return;
  if (!downloadDelta || !downloadDelta.filename || !downloadDelta.filename.current) return;
  record.currentFilename = downloadDelta.filename.current;
  await mergeTrackedDownload(downloadDelta.id, {
    currentFilename: downloadDelta.filename.current,
  });
};

// Deliberately written only after the media download completes: the shortcut is
// named from the resolved on-disk filename (which does not exist until
// completion), and a shortcut beside media that never saved would be an orphan.
// A failed save intentionally writes no sidecar.
const writeSourceSidecar = async (
  downloadDelta: HostDownloadDelta,
  record: DownloadRecord,
  pendingSourceSidecar: NonNullable<DownloadRecord["pendingSourceSidecar"]>,
): Promise<void> => {
  try {
    await downloadPorts.sourceSidecar(
      pendingSourceSidecar,
      record.filename || "",
      record.currentFilename,
    );
  } catch (error) {
    addDownloadLog(record, "source sidecar failed", String(error));
  } finally {
    await mergeTrackedDownload(downloadDelta.id, { pendingSourceSidecar: undefined });
  }
};

// What the user sees when a save fails, plus the optional Save As prompt that
// lets them retry it themselves against the original URL.
const notifyDownloadFailure = async (
  downloadDelta: HostDownloadDelta,
  record: DownloadRecord,
  filename: string,
  failed: ReturnType<typeof isDownloadFailure>,
  notify: NotifySettings,
): Promise<void> => {
  if (notify.onFailure && record.sourceSidecar !== true) {
    const privateContext = isPrivateDownloadRecord(record);
    const reason = downloadFailureReason(failed) || "";
    notifySaveOutcome(
      "failed",
      String(downloadDelta.id),
      {
        type: "basic",
        title: privateContext
          ? getMessage("notificationPrivateFailureTitle")
          : getMessage("notificationFailureTitle", [filename]),
        iconUrl: ERROR_ICON_URL,
        message:
          knownFailureReason(reason, getMessage) || reason || getMessage("genericUnknownError"),
      },
      { duration: notify.duration, privateContext },
    );
  }

  if (
    record.sourceSidecar !== true &&
    notify.promptOnFailure &&
    record.url &&
    record.allowOriginalUrlFallback !== false
  ) {
    const downloadOptions: Parameters<typeof webExtensionApi.downloads.download>[0] = {
      url: record.url,
      saveAs: true,
    };
    Object.assign(
      downloadOptions,
      await resolveFirefoxDownloadContext({
        incognito: isPrivateDownloadRecord(record),
      }),
    );
    const unrouted = WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion
      ? allowUnroutedDownload(record.url)
      : undefined;
    let promptId: number | undefined;
    try {
      promptId = await webExtensionApi.downloads.download(downloadOptions);
    } catch (error) {
      addDownloadLog(record, "failure Save As download failed", String(error));
    }
    if (unrouted) settleUnroutedDownload(unrouted, promptId);
  }

  if (backgroundRuntime.debug && !isPrivateDownloadRecord(record)) {
    /* eslint-disable no-console */
    console.log(
      "notification: created failure",
      String(downloadDelta.id),
      notify.duration,
      downloadDelta.id,
    );
    /* eslint-enable no-console */
  }
};

// Automatic fallback chain: network/server failures get one retry through the
// background fetch before the user sees a failure. A retry keeps the record's
// history entry and hands the download back to the pipeline, so nothing is
// reported yet — not even to a webhook, whose receiver would otherwise see a
// failure followed by the replacement's completion; anything else is final.
const handleFailedDownload = async (
  downloadDelta: HostDownloadDelta,
  record: DownloadRecord,
  filename: string,
  failed: ReturnType<typeof isDownloadFailure>,
  notify: NotifySettings,
): Promise<void> => {
  addDownloadLog(record, "download failed", {
    id: downloadDelta.id,
    error: downloadFailureReason(failed) || failed,
  });

  const errorName = downloadFailureReason(failed) || "";
  if (isRetryableDownloadFailure(failed)) {
    const retried = await downloadPorts.retry(downloadDelta.id);
    if (retried) {
      addDownloadLog(record, "retrying failed download via fetch", { id: downloadDelta.id });
      await mergeTrackedDownload(downloadDelta.id, {
        adopted: false,
        pendingHistoryMove: undefined,
      });
      return;
    }
    // Retryable failures always have a concrete browser error name.
    await recordHistoryStatus(downloadDelta.id, errorName);
  } else {
    await recordHistoryStatus(downloadDelta.id, errorName || "failed");
  }
  void deliverDownloadOutcomeWebhook(
    options,
    record,
    downloadDelta.id,
    { status: "failed", reason: errorName || "failed" },
    { add: (message, data) => addDownloadLog(record, message, data) },
  );
  await notifyDownloadFailure(downloadDelta, record, filename, failed, notify);
  await abandonPendingHistoryMove(downloadDelta.id);
};

// Only the in_progress -> complete transition is a save finishing; any other
// delta that mentions "complete" is describing a download already done.
const isSuccessNotificationDelta = (
  downloadDelta: HostDownloadDelta,
  record: DownloadRecord,
  isFromSelf: boolean,
  notify: NotifySettings,
): boolean =>
  Boolean(
    notify.onSuccess &&
    record.sourceSidecar !== true &&
    isFromSelf &&
    downloadDelta &&
    downloadDelta.state &&
    downloadDelta.state.current === "complete" &&
    downloadDelta.state.previous === "in_progress",
  );

// The folder tells a routed save's user which rule applied, so the notice needs
// no second "rule matched" one beside it.
const savedFolder = async (record: DownloadRecord, fullFilename: string): Promise<string> => {
  const root =
    (record.saveAsPrompted ? null : deriveDownloadsRoot(fullFilename, record.filename || "")) ??
    (await getDownloadsRoot().catch(() => null));
  const folder = root === null ? null : relativeDirectoryWithinRoot(fullFilename, root);
  return folder && folder !== "." ? `${folder}/` : "";
};

const notifyDownloadSuccess = async (
  downloadDelta: HostDownloadDelta,
  record: DownloadRecord,
  fullFilename: string,
  filename: string,
  notify: NotifySettings,
): Promise<void> => {
  addDownloadLog(record, "download complete", { id: downloadDelta.id, filename });
  const successfulLabel = getMessage("notificationSuccessTitle");
  const privateContext = isPrivateDownloadRecord(record);
  let title = successfulLabel;
  if (!privateContext) {
    const res = await webExtensionApi.downloads.search({ id: downloadDelta.id });
    const completedItem = res[0];
    title = buildSuccessNotificationTitle(
      successfulLabel,
      completedItem?.fileSize,
      completedItem?.mime,
    );
  }

  const folder = privateContext ? "" : await savedFolder(record, fullFilename);
  const message = privateContext
    ? getMessage("notificationPrivateSuccessMessage")
    : `${folder}${filename}`;
  // Only an image can be converted, so a private save must not mention it.
  const keptOriginal = !privateContext && record.conversionFailed === true;
  const successDetails: SaveInNotificationOptions = {
    type: "basic",
    title,
    iconUrl: SUCCESS_ICON_URL,
    message: keptOriginal ? `${message}\n${getMessage("notificationKeptOriginal")}` : message,
  };
  // Undo needs a History row to mark. Isolated private saves have no row;
  // opted-in private saves carry one and can use the normal Chrome action.
  if (
    WEB_EXTENSION_CAPABILITIES.notificationButtons &&
    (!privateContext || Boolean(record.historyEntryId))
  ) {
    Object.assign(successDetails, {
      buttons: [{ title: getMessage("notificationUndoSave") || "Undo save" }],
    });
  }
  notifySaveOutcome("saved", String(downloadDelta.id), successDetails, {
    duration: notify.duration,
    privateContext,
    keptOriginal,
    folder,
  });

  if (backgroundRuntime.debug && !isPrivateDownloadRecord(record)) {
    /* eslint-disable no-console */
    console.log(
      "notification: created success",
      String(downloadDelta.id),
      notify.duration,
      downloadDelta.id,
    );
    /* eslint-enable no-console */
  }
};

const handleDownloadChanged = async (downloadDelta: HostDownloadDelta): Promise<void> => {
  // Capture this before initialization yields: the filename listener may
  // finish its cancellation while this wake-up is still waiting for ready.
  const lateRouteCancellation = waitForLateRouteCancellation(downloadDelta.id);
  if (backgroundRuntime.ready) {
    await backgroundRuntime.ready.catch(() => {});
  }
  const notify = readNotifySettings();
  if (lateRouteCancellation && (await lateRouteCancellation)) return;

  // The record IS the membership check: no record (or one whose adoption was
  // cleared at a prior terminal delta) means this download is not ours. After
  // a worker restart the in-memory mirror is gone, so this falls back to the
  // persisted copy — that is how a mid-restart download keeps its notification.
  const record = await getTrackedDownload(downloadDelta.id);
  if (!record) return;
  // A save canceled because the file already exists is not a failure, a
  // cancellation or a completion: conflict-resolution.ts reports it itself.
  if (
    record.conflictCheck &&
    (await isDiscardedConflictDownload(downloadDelta.id, record.conflictCheck))
  ) {
    return;
  }

  if (record.observedBrowserDownload) {
    await handleObservedBrowserDownload(downloadDelta, record);
    return;
  }
  if (!record.adopted) return;

  await syncChromeDeltaFilename(downloadDelta, record);

  // Filename can be missing on entries restored after a service worker
  // restart until a filename delta arrives; fall back to the intended path
  const fullFilename = record.currentFilename || record.filename || "";
  // The browser reports an absolute on-disk path, backslash-separated on
  // Windows; proposedFilename takes the last segment whatever the separator.
  const filename = proposedFilename(fullFilename);

  const failed = isDownloadFailure(downloadDelta, WEB_EXTENSION_CAPABILITIES.downloadDeltaFilename);
  const isFromSelf = record.adopted === true;
  const isUserCancelled = downloadDelta.error && downloadDelta.error.current === "USER_CANCELED";
  const completed = isFromSelf && downloadDelta.state?.current === "complete" && !isUserCancelled;

  if (isFromSelf && isUserCancelled) {
    await recordHistoryStatus(downloadDelta.id, "USER_CANCELED");
  }

  if (completed) {
    const root = record.saveAsPrompted
      ? null
      : deriveDownloadsRoot(fullFilename, record.filename || "");
    if (root && shouldPersistActivity(isPrivateDownloadRecord(record))) {
      await rememberDownloadsRoot(root);
    }
    await recordHistoryStatus(downloadDelta.id, "complete");
    await completePendingHistoryMove(downloadDelta.id);
  }

  // The outcome events, reported once the download has actually ended. Like the
  // save event they are a side effect and never gate the download: fullFilename
  // is the resolved on-disk path, which is the whole reason a receiver waits for
  // this rather than acting on the save event.
  // A failure is reported from handleFailedDownload, once no retry took it over.
  if (completed) {
    void deliverDownloadOutcomeWebhook(
      options,
      record,
      downloadDelta.id,
      { status: "complete", path: fullFilename },
      { add: (message, data) => addDownloadLog(record, message, data) },
    );
  }

  if (completed && record.pendingSourceSidecar) {
    await writeSourceSidecar(downloadDelta, record, record.pendingSourceSidecar);
  }

  if (backgroundRuntime.debug && !isPrivateDownloadRecord(record)) {
    /* eslint-disable no-console */
    console.log("notification", failed, isFromSelf, record, downloadDelta, notify.onSuccess);
    /* eslint-enable no-console */
  }

  if (isFromSelf && failed && !isUserCancelled) {
    await handleFailedDownload(downloadDelta, record, filename, failed, notify);
  } else if (isSuccessNotificationDelta(downloadDelta, record, isFromSelf, notify)) {
    await notifyDownloadSuccess(downloadDelta, record, fullFilename, filename, notify);
  }

  const isComplete = downloadDelta.state && downloadDelta.state.current === "complete";
  if (failed || isComplete) {
    await releaseTerminalDownload(downloadDelta.id, record, (message, data) =>
      addDownloadLog(record, message, data),
    );
  }
};

// Browsers may emit separate terminal error/state deltas back-to-back. Keep
// one ordered task per download so both listeners cannot capture the same
// adopted record and publish duplicate or contradictory terminal outcomes.
export const onDownloadChanged = (downloadDelta: HostDownloadDelta): Promise<void> => {
  const run = () => handleDownloadChanged(downloadDelta);
  const prior = downloadChangeTasks.get(downloadDelta.id);
  const task = prior ? prior.then(run, run) : run();
  downloadChangeTasks.set(downloadDelta.id, task);
  const retire = () => {
    if (downloadChangeTasks.get(downloadDelta.id) === task) {
      downloadChangeTasks.delete(downloadDelta.id);
    }
  };
  void task.then(retire, retire);
  return task;
};
