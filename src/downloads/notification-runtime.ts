// Low-level notification primitives shared by notification.ts (the
// createExtensionNotification/reportExternalDownloadRejection/reportDownloadFailure
// public API) and notification-events.ts (the onDownloadChanged handler, which
// raises per-download success/failure notifications directly, and
// onNotificationClicked, which recognizes the external-download-rejection
// stream). Kept dependency-free of those two files so neither has to import
// the other to reach this file (the import graph must stay acyclic) — the
// same shape as downloads/download-pipeline-state.ts.
import { webExtensionApi } from "../platform/web-extension-api.ts";
import { extensionSessionStorage } from "../platform/storage-areas.ts";
import { options, shouldPersistActivity } from "../config/options-data.ts";
import { getSession, updateSession } from "../shared/session-state.ts";
import { NOTIFICATION_DEADLINES_SESSION_KEY } from "../shared/storage-keys.ts";
import { isStringKeyedRecord } from "../shared/util.ts";
import { sessionWriteState } from "./download-state-instances.ts";
import type { PrivateWriteOptions } from "../shared/persistence-context.ts";
import { downloadPorts } from "./ports.ts";

const logPort = downloadPorts.log;

// Chrome's notifications API can reject SVG iconUrl values with "Unable to
// download all specified images". Use the shipped raster app icon for the
// native notification surface; status remains explicit in the title and the
// SVG variants remain available to HTML UI where vector images are reliable.
export const ERROR_ICON_URL = "icons/ic_archive_black_128px.png";

const EXTENSION_NOTIFICATION_DEBOUNCE_MS = 250;

export const EXTENSION_NOTIFICATION_STREAMS = Object.freeze({
  CONFLICT_SKIP: "conflict-skip",
  DOWNLOAD_FAILURE: "download-failure",
  EXTERNAL_DOWNLOAD_REJECTION: "external-download-rejection",
  BROWSER_LAST_USED: "browser-last-used",
  LINK_PREFERRED: "link-preferred",
  PREFER_LINKS_PATTERN_ERROR: "prefer-links-pattern-error",
  ROUTE_MATCH: "route-match",
  ROUTE_MISS: "route-miss",
  SAVED_SOURCE_SKIP: "saved-source-skip",
});

export type ExtensionNotificationStream =
  | (typeof EXTENSION_NOTIFICATION_STREAMS)[keyof typeof EXTENSION_NOTIFICATION_STREAMS]
  | "general";

type TimerHandle = ReturnType<typeof globalThis.setTimeout>;

const notificationClearTimers = new Map<string, TimerHandle>();
const extensionNotificationDebounceTimers = new Map<string, TimerHandle>();

const addNotificationLog = (
  message: string,
  error: unknown,
  writeOptions: PrivateWriteOptions,
): unknown =>
  writeOptions.privateContext === true
    ? logPort.add(message, String(error), { privateContext: true })
    : logPort.add(message, String(error));

// The browser may stop an idle background after 30 seconds, taking its timers
// with it. A notification due later than this also records its deadline, so the
// next wake can close it. The margin covers a burst summary, which appears up to
// 5 seconds after the last browser event.
const LONGEST_RELIABLE_TIMER_MS = 20_000;

// IDs this background raised or cleared itself: a stored deadline for one of
// them describes an earlier notification.
const handledIds = new Set<string>();
const storedDeadlineIds = new Set<string>();

const readDeadlines = (value: unknown): Record<string, number> =>
  isStringKeyedRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, number] =>
            typeof entry[1] === "number" && Number.isFinite(entry[1]),
        ),
      )
    : {};

const storeDeadline = (id: string, deadline?: number): void => {
  if (deadline === undefined && !storedDeadlineIds.delete(id)) return;
  if (deadline !== undefined) storedDeadlineIds.add(id);
  void updateSession<unknown>(
    sessionWriteState,
    extensionSessionStorage,
    NOTIFICATION_DEADLINES_SESSION_KEY,
    (stored) => {
      const deadlines = readDeadlines(stored);
      if (deadline === undefined) delete deadlines[id];
      else deadlines[id] = deadline;
      return deadlines;
    },
  );
};

const cancelTimer = (timers: Map<string, TimerHandle>, id: string): void => {
  globalThis.clearTimeout(timers.get(id));
  timers.delete(id);
};

export const clearNotification = (id: string, writeOptions: PrivateWriteOptions = {}): void => {
  handledIds.add(id);
  cancelTimer(notificationClearTimers, id);
  storeDeadline(id);
  void Promise.resolve(webExtensionApi.notifications.clear(id)).catch((error) =>
    addNotificationLog("notification clear failed", error, writeOptions),
  );
};

const scheduleClear = (id: string, delay: number, writeOptions: PrivateWriteOptions): void => {
  notificationClearTimers.set(
    id,
    globalThis.setTimeout(() => clearNotification(id, writeOptions), delay),
  );
};

export const createNotification = (
  id: string,
  details: SaveInNotificationOptions,
  duration = options.notifyDuration,
  writeOptions: PrivateWriteOptions = {},
) => {
  handledIds.add(id);
  cancelTimer(notificationClearTimers, id);

  const created = Promise.resolve(webExtensionApi.notifications.create(id, details)).then(
    () => undefined,
    (error) => {
      addNotificationLog("notification create failed", error, writeOptions);
    },
  );
  if (duration > 0) scheduleClear(id, duration, writeOptions);
  storeDeadline(
    id,
    duration > LONGEST_RELIABLE_TIMER_MS &&
      shouldPersistActivity(writeOptions.privateContext === true)
      ? Date.now() + duration
      : undefined,
  );
  return created;
};

export const restoreNotificationDeadlines = async (): Promise<void> => {
  const stored = await getSession(extensionSessionStorage, NOTIFICATION_DEADLINES_SESSION_KEY);
  Object.entries(readDeadlines(stored[NOTIFICATION_DEADLINES_SESSION_KEY])).forEach(
    ([id, deadline]) => {
      if (handledIds.has(id)) return;
      storedDeadlineIds.add(id);
      const remaining = deadline - Date.now();
      if (remaining > 0) scheduleClear(id, remaining, {});
      else clearNotification(id);
    },
  );
};

export const queueExtensionNotification = (
  id: string,
  details: SaveInNotificationOptions,
  duration = options.notifyDuration,
  writeOptions: PrivateWriteOptions = {},
) => {
  cancelTimer(notificationClearTimers, id);
  cancelTimer(extensionNotificationDebounceTimers, id);
  const debounceTimer = globalThis.setTimeout(() => {
    extensionNotificationDebounceTimers.delete(id);
    createNotification(id, details, duration, writeOptions);
  }, EXTENSION_NOTIFICATION_DEBOUNCE_MS);
  extensionNotificationDebounceTimers.set(id, debounceTimer);
};

export const resetNotificationTimers = (): void => {
  for (const timer of notificationClearTimers.values()) globalThis.clearTimeout(timer);
  for (const timer of extensionNotificationDebounceTimers.values()) globalThis.clearTimeout(timer);
  notificationClearTimers.clear();
  extensionNotificationDebounceTimers.clear();
  handledIds.clear();
  storedDeadlineIds.clear();
};
