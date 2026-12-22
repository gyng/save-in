import {
  CONTENT_OPTION_DEFAULTS,
  isAutoDownloadLimit,
  isContentLongPressDuration,
  isClickType,
  isContentClickCombo,
  isStoredUiTheme,
  normalizeAutoDownloadLimit,
  normalizeContentLongPressDuration,
  normalizeUiTheme,
  type UiTheme,
} from "./content-options.ts";
import { isStoredClickToSaveBindings, isStoredPickerBindings } from "../shared/click-gesture.ts";
import { parseAutoDownloadRules } from "../automation/auto-download-rules.ts";

// Background-only schema metadata. The content bundle imports the shared
// defaults/normalizer, but not these definition objects.
export const CONTENT_FEATURE_OPTION_DEFINITIONS = [
  { name: "contentClickToSave", type: "BOOL", default: CONTENT_OPTION_DEFAULTS.contentClickToSave },
  {
    name: "autoDownloadEnabled",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadEnabled,
  },
  {
    name: "autoDownloadRules",
    type: "VALUE",
    onSave: (value: string) => value.trim(),
    onLoad: (value: string) => parseAutoDownloadRules(value).rules,
    default: CONTENT_OPTION_DEFAULTS.autoDownloadRules,
  },
  {
    name: "autoDownloadPausedSites",
    type: "VALUE",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadPausedSites,
  },
  {
    name: "autoDownloadLive",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadLive,
  },
  {
    name: "autoDownloadPrivate",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadPrivate,
  },
  {
    name: "autoDownloadLinks",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadLinks,
  },
  {
    name: "autoDownloadDocuments",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadDocuments,
  },
  {
    name: "autoDownloadBackgrounds",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadBackgrounds,
  },
  {
    name: "autoDownloadManifests",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadManifests,
  },
  {
    name: "autoDownloadDataUrls",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadDataUrls,
  },
  {
    name: "autoDownloadScriptMedia",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.autoDownloadScriptMedia,
  },
  {
    name: "autoDownloadMaxPerPage",
    type: "VALUE",
    onLoad: normalizeAutoDownloadLimit,
    onSave: normalizeAutoDownloadLimit,
    validate: isAutoDownloadLimit,
    default: CONTENT_OPTION_DEFAULTS.autoDownloadMaxPerPage,
  },
  {
    name: "routeBlobDownloadsFirefox",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.routeBlobDownloadsFirefox,
  },
  { name: "sourcePanelEnabled", type: "BOOL", default: CONTENT_OPTION_DEFAULTS.sourcePanelEnabled },
  {
    name: "sourcePanelBackgrounds",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.sourcePanelBackgrounds,
  },
  { name: "sourcePanelLive", type: "BOOL", default: CONTENT_OPTION_DEFAULTS.sourcePanelLive },
  {
    name: "sourcePanelPreviews",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.sourcePanelPreviews,
  },
  {
    name: "sourcePanelResourceHints",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.sourcePanelResourceHints,
  },
  { name: "sourcePanelLinks", type: "BOOL", default: CONTENT_OPTION_DEFAULTS.sourcePanelLinks },
  {
    name: "sourcePanelScriptMedia",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.sourcePanelScriptMedia,
  },
  { name: "preferLinks", type: "BOOL", default: CONTENT_OPTION_DEFAULTS.preferLinks },
  {
    name: "preferLinksFilterEnabled",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.preferLinksFilterEnabled,
  },
  {
    name: "preferLinksFilter",
    type: "VALUE",
    default: CONTENT_OPTION_DEFAULTS.preferLinksFilter,
  },
  {
    name: "uiTheme",
    type: "VALUE",
    onLoad: (value: UiTheme | "forest") => normalizeUiTheme(value),
    validate: isStoredUiTheme,
    default: CONTENT_OPTION_DEFAULTS.uiTheme,
  },
  {
    name: "contentClickToSaveBindings",
    type: "VALUE",
    validate: isStoredClickToSaveBindings,
    default: CONTENT_OPTION_DEFAULTS.contentClickToSaveBindings,
  },
  {
    name: "contentClickToSaveCombo",
    type: "VALUE",
    // Numeric keyCodes remain valid for settings created by older releases.
    onLoad: (value: string | number) => value,
    validate: isContentClickCombo,
    default: CONTENT_OPTION_DEFAULTS.contentClickToSaveCombo,
  },
  {
    name: "contentClickToSaveButton",
    type: "VALUE",
    validate: isClickType,
    default: CONTENT_OPTION_DEFAULTS.contentClickToSaveButton,
  },
  {
    name: "contentClickToSaveLongPressMs",
    type: "VALUE",
    onLoad: normalizeContentLongPressDuration,
    onSave: normalizeContentLongPressDuration,
    validate: isContentLongPressDuration,
    default: CONTENT_OPTION_DEFAULTS.contentClickToSaveLongPressMs,
  },
  {
    name: "contentClickToSaveUseDefault",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.contentClickToSaveUseDefault,
  },
  {
    name: "contentPickerGesture",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.contentPickerGesture,
  },
  {
    name: "contentPickerBindings",
    type: "VALUE",
    validate: isStoredPickerBindings,
    default: CONTENT_OPTION_DEFAULTS.contentPickerBindings,
  },
  {
    // Stored as raw newline-delimited match patterns: the content bundle parses
    // it with parseMatchPatternList, and the background backstop re-tests the
    // sender-tab URL against the same string, so no onLoad transform is applied.
    name: "perSiteDisableList",
    type: "VALUE",
    default: CONTENT_OPTION_DEFAULTS.perSiteDisableList,
  },
  { name: "quickSaveEnabled", type: "BOOL", default: CONTENT_OPTION_DEFAULTS.quickSaveEnabled },
  { name: "quickSaveOnly", type: "BOOL", default: CONTENT_OPTION_DEFAULTS.quickSaveOnly },
  {
    name: "quickSaveDirectory",
    type: "VALUE",
    onSave: (value: string) => value.trim() || ".",
    default: CONTENT_OPTION_DEFAULTS.quickSaveDirectory,
  },
  {
    name: "quickSaveUseDirectory",
    type: "BOOL",
    default: CONTENT_OPTION_DEFAULTS.quickSaveUseDirectory,
  },
] as const;

export const LINKS_OPTION_DEFINITION = {
  name: "links",
  type: "BOOL",
  default: CONTENT_OPTION_DEFAULTS.links,
} as const;
