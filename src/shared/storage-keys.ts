/** Persisted key names are public compatibility contracts shared by extension contexts. */
export const COUNTER_KEY = "save-in-counter";
export const LOG_STORAGE_KEY = "si-log";
export const DIAGNOSTIC_LIFECYCLE_SESSION_KEY = "siDiagnosticLifecycle";
export const HISTORY_STORAGE_KEY = "save-in-history";
export const HISTORY_INDEX_STORAGE_KEY = "save-in-history-index-v2";
export const HISTORY_INDEX_CHUNK_STORAGE_PREFIX = "save-in-history-index-v2:";
export const HISTORY_ENTRY_STORAGE_PREFIX = "save-in-history-entry-v2:";
export const LAST_USED_PATH_STORAGE_KEY = "lastUsedPath";
export const LAST_USED_META_STORAGE_KEY = "lastUsedMeta";
export const PRIVATE_LAST_USED_SESSION_KEY = "siPrivateLastUsed";
export const DOWNLOADS_ROOT_SESSION_KEY = "siDownloadsRoot";
export const BROWSER_LAST_USED_NOTICE_SESSION_KEY = "siBrowserLastUsedNotice";
export const RECENT_DESTINATIONS_STORAGE_KEY = "recentDestinations";
export const DOWNLOADS_SESSION_KEY = "siDownloads";
export const PENDING_DOWNLOADS_SESSION_KEY = "siPendingDownloads";
// URL-free privacy barrier for Chrome, whose downloads.onCreated event loses
// every Incognito/extension ownership signal across a service-worker restart.
export const PRIVATE_PENDING_DOWNLOADS_SESSION_KEY = "siPrivatePendingDownloads";
export const NOTIFICATION_RECOVERY_SESSION_KEY = "siNotificationRecovery";
// When long-lived notifications are due to close: { [notificationId]: epoch ms }.
export const NOTIFICATION_DEADLINES_SESSION_KEY = "siNotificationDeadlines";
// Where the options page should go when a notification click opens it.
export const OPTIONS_TARGET_SESSION_KEY = "siOptionsTarget";
export const FINAL_FILENAMES_SESSION_KEY = "siFinalFilenames";
export const DEFERRED_ROUTES_SESSION_KEY = "siDeferredRoutes";
export const ACTIVE_TRANSFERS_SESSION_KEY = "siActiveTransfers";
// Download ids Save In is deliberately canceling because the browser renamed
// them around an existing file. Holds only the id, the action, and a History
// row id — never a URL, filename, or path.
export const CONFLICT_CANCELS_SESSION_KEY = "siConflictCancels";
export const SOURCE_PANEL_OPEN_SESSION_KEY = "sourcePanelOpen";
// Bounded per-tab buffer of script-loaded media URLs the webRequest collector
// observed, so an evicted service worker can rehydrate what it already saw.
export const SCRIPT_MEDIA_BY_TAB_SESSION_KEY = "siScriptMediaByTab";
// Bounded per-tab list of the opaque browser document ids that showed stream
// evidence, kept across navigations so a back/forward-restored stream page's
// segments stay refused. Holds no URL.
export const SCRIPT_MEDIA_STREAM_DOCUMENTS_SESSION_KEY = "siScriptMediaStreamDocuments";
// Counts of automatic saves launched per tab and page origin, so a page cannot
// reset the per-visit limit by reloading. Counts only; a private tab's entry is
// keyed by its tab id alone and never holds its origin.
export const AUTOMATIC_SAVE_BUDGET_SESSION_KEY = "siAutomaticSaveBudget";
export const SOURCE_PANEL_SORT_STORAGE_KEY = "sourcePanelSort";
export const SOURCE_PANEL_LAYOUT_STORAGE_KEY = "sourcePanelLayout";
export const SOURCE_RULE_DRAFT_SESSION_KEY = "sourceRuleDraft";
export const EXTERNAL_DOWNLOAD_REJECTIONS_STORAGE_KEY = "externalDownloadRejections";
export const PATH_TRUNCATION_MIGRATION_STORAGE_KEY = "pathTruncationMigrationVersion";
export const PATH_TRUNCATION_MIGRATION_VERSION = 2;
export const WELCOME_PENDING_STORAGE_KEY = "welcomePendingVersion";
export const WELCOME_VERSION = 1;
