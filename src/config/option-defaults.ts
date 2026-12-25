import { DEFAULT_IMAGE_QUALITY, IMAGE_CONVERSION } from "../shared/image-conversion.ts";
import { CONFLICT_ACTION, SHORTCUT_TYPES, SKIP_SAVED_SOURCES } from "../shared/constants.ts";
import { CONTENT_OPTION_DEFAULTS } from "./content-options.ts";

export const LEGACY_REFERER_HEADER_FILTER = "*://i.pximg.net/*";

// Keep raw defaults in a dependency-leaf module. The live options bag needs
// them synchronously, while the full schema depends on routing validators that
// already read that bag.
export const OPTION_DEFAULTS = {
  ...CONTENT_OPTION_DEFAULTS,
  conflictAction: CONFLICT_ACTION.UNIQUIFY,
  // Off: declining a save the user asked for, on the strength of a History row
  // rather than a file known to exist, has to be the user's own choice.
  skipSavedSources: SKIP_SAVED_SOURCES.NEVER,
  debug: false,
  // Private browsing keeps its current no-retention behavior unless the user
  // explicitly asks Save In to include those saves in its normal local state.
  persistPrivateActivity: false,
  enableLastLocation: true,
  recentDestinationCount: 1,
  historyRetentionLimit: 10000,
  enableNumberedItems: true,
  filenamePatterns: "",
  keyLastUsed: "e",
  keyRoot: "e",
  notifyDuration: 7000,
  notifyOnFailure: true,
  notifyOnRuleMatch: true,
  notifyOnSuccess: true,
  notifyOnLinkPreferred: true,
  promptAssistantEnabled: false,
  page: true,
  paths: ". // (alias: Downloads)\nImages\nDocuments",
  prompt: false,
  promptIfNoExtension: false,
  promptOnFailure: true,
  promptOnShift: true,
  replacementChar: "_",
  routeExclusive: false,
  routeFailurePrompt: false,
  routeHideFolderChoices: false,
  routeSkipUnmatched: false,
  selection: true,
  shortcutLink: false,
  shortcutMedia: false,
  shortcutPage: false,
  shortcutTab: false,
  shortcutType: SHORTCUT_TYPES.HTML_REDIRECT,
  saveSourceSidecar: false,
  truncateLength: 240,
  // Off: this is the one option that edits a filename the user did not ask it
  // to. It fires only on a name with no extension, but "no extension" is also
  // how LICENSE, Makefile, and README are spelled, and answering it costs a HEAD
  // to the origin. Save In should not quietly rename a save, or reach for the
  // network to decide a name, until asked.
  appendMimeExtension: false,
  convertImages: IMAGE_CONVERSION.OFF,
  convertImagesQuality: DEFAULT_IMAGE_QUALITY,
  convertImagesFromWebp: true,
  convertImagesFromAvif: true,
  convertImagesFromPng: false,
  convertImagesFromJpeg: false,
  convertImagesFromBmp: false,
  fetchViaFetch: false,
  fallbackFetch: true,
  includeFetchCredentials: true,
  externalDownloadAllowlist: "",
  // The tools an agent can call include reading and changing every setting, so
  // registering them is the user's decision to make rather than a consequence
  // of opening this page in a browser that happens to support WebMCP.
  webmcpEnabled: false,
  webhookEnabled: false,
  webhookUrl: "",
  // The events a save can report. Completion is the useful one and the default:
  // it is the only moment the routed path exists, which is what an indexer or a
  // post-processing watcher is waiting for. Start answers a different question
  // ("I saved this, from this page") and failure is an alerting opt-in, so both
  // are off until asked for.
  webhookOnStart: false,
  webhookOnComplete: true,
  webhookOnFailed: false,
  // Off, so an endpoint list only ever names plaintext targets because the user
  // asked for them: the default cannot be talked into leaving encryption.
  webhookAllowInsecure: false,
  webhookIncludePageUrl: false,
  webhookIncludePageTitle: false,
  webhookIncludeSelectionText: false,
  trackBrowserDownloads: false,
  browserDownloadsUpdateLastUsed: false,
  routeBrowserDownloads: false,
  browserDownloadFiltersEnabled: false,
  browserDownloadFilter: "",
  browserDownloadExcludeFilter: "",
  routeBrowserDownloadsFirefox: false,
  // Off: a page rule that could never match a browser download must not start
  // capturing them in an existing profile (see routeBrowserDownload).
  browserDownloadPageDetails: false,
  tabEnabled: false,
  closeTabOnSave: false,
  setRefererHeader: false,
  setRefererHeaderFilter: `${LEGACY_REFERER_HEADER_FILTER}\n*://*.mangadex.network/*`,
} as const;

export const defaultOptions = () => ({ ...OPTION_DEFAULTS });
