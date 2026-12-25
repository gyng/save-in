import { getMessage } from "../platform/localization.ts";
import { clearNotification, createNotification } from "./notification-runtime.ts";

// Saves that end within this long of each other are one burst.
const BURST_WINDOW_MS = 5000;
// The first few stay individual, with their own Undo and click-to-show.
const INDIVIDUAL_LIMIT = 3;
// Waits until the burst is over. Any shorter and files arriving just inside the
// window would each raise the summary again.
const SUMMARY_DEBOUNCE_MS = BURST_WINDOW_MS;
// A burst that never pauses still reports this often.
const SUMMARY_MAX_WAIT_MS = 10_000;

const FOLDERS_NAMED = 3;

export type SaveOutcome = "saved" | "failed";
type Burst = {
  count: number;
  individualIds: string[];
  keptOriginal: boolean;
  folders: Set<string>;
  lastAt: number;
  summary?: { timer: ReturnType<typeof setTimeout>; dueBy: number } | undefined;
};

// Memory only: a burst's own events keep the background awake through it.
const bursts = new Map<string, Burst>();

export const resetNotificationGroups = (): void => {
  for (const { summary } of bursts.values()) clearTimeout(summary?.timer);
  bursts.clear();
};

export const GROUP_NOTIFICATION_PREFIX = "save-in-not-group-";

const summaryDetails = (
  outcome: SaveOutcome,
  privateContext: boolean,
  { count, folders, keptOriginal }: Burst,
): Pick<SaveInNotificationOptions, "title" | "message"> => {
  const total = [String(count)];
  const saved = outcome === "saved";
  if (privateContext) {
    return {
      title: getMessage("extensionName"),
      message: saved
        ? getMessage("notificationPrivateSavedGroup", total)
        : getMessage("notificationPrivateFailedGroup", total),
    };
  }
  const lines = [getMessage("notificationGroupMessage")];
  if (folders.size > 0) {
    const named = [...folders].slice(0, FOLDERS_NAMED).join(", ");
    lines.unshift(folders.size > FOLDERS_NAMED ? `${named}, …` : named);
  }
  if (keptOriginal) lines.splice(-1, 0, getMessage("notificationGroupKeptOriginal"));
  return {
    title: saved
      ? getMessage("notificationSavedGroup", total)
      : getMessage("notificationFailedGroup", total),
    message: lines.join("\n"),
  };
};

export const notifySaveOutcome = (
  outcome: SaveOutcome,
  id: string,
  details: SaveInNotificationOptions,
  {
    duration,
    privateContext,
    keptOriginal = false,
    folder = "",
  }: { duration: number; privateContext: boolean; keptOriginal?: boolean; folder?: string },
): void => {
  const key = privateContext ? `private-${outcome}` : outcome;
  const now = Date.now();
  let burst = bursts.get(key);
  if (!burst || now - burst.lastAt > BURST_WINDOW_MS) {
    burst = { count: 0, individualIds: [], folders: new Set(), keptOriginal: false, lastAt: now };
    bursts.set(key, burst);
  }
  burst.count += 1;
  burst.lastAt = now;
  burst.keptOriginal ||= keptOriginal;
  if (folder) burst.folders.add(folder);
  if (burst.count <= INDIVIDUAL_LIMIT) {
    burst.individualIds.push(id);
    void createNotification(id, details, duration, { privateContext });
    return;
  }
  const active = burst;
  const showSummary = (): void => {
    active.summary = undefined;
    // Only now, so the burst is never without a notification.
    active.individualIds.splice(0).forEach((shown) => clearNotification(shown, { privateContext }));
    void createNotification(
      `${GROUP_NOTIFICATION_PREFIX}${key}`,
      {
        type: "basic",
        iconUrl: details.iconUrl,
        ...summaryDetails(outcome, privateContext, active),
      },
      duration,
      { privateContext },
    );
  };
  clearTimeout(active.summary?.timer);
  const dueBy = active.summary?.dueBy ?? now + SUMMARY_MAX_WAIT_MS;
  const delay = Math.max(0, Math.min(SUMMARY_DEBOUNCE_MS, dueBy - now));
  active.summary = { dueBy, timer: setTimeout(showSummary, delay) };
};
