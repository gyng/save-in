import type { AutomaticPreview, PreviewTab } from "./automatic-preview.ts";
import { MESSAGE_TYPES } from "./constants.ts";
import type { DownloadInfo } from "../downloads/download-types.ts";
import type { HistoryEntry } from "./history-types.ts";
import type { MenuTree, MenuTreeError, MenuTreeItem } from "../menus/menu-tree.ts";
import type { RuleError } from "../routing/rule-types.ts";
import type { OptionErrors } from "../background/runtime.ts";
import type { RoutePreview } from "./route-preview-types.ts";
import type { PersistenceFailure } from "./persistence-diagnostics.ts";
import type { ExternalDownloadRejection } from "./external-download-rejection-types.ts";
import type { SourcePanelCopy } from "./source-panel-copy.ts";
import type { PickerModel } from "./destination-picker.ts";
import type { DiagnosticSnapshot } from "./diagnostics-types.ts";
import {
  isPageSourceChannel,
  isPageSourceKind,
  type PageSourceChannel,
  type PageSourceKind,
} from "./page-source.ts";
import { isStringKeyedRecord } from "./util.ts";
import {
  isCssSelectorAttestation,
  type CssSelectorAttestation,
} from "./css-selector-attestation.ts";
import { isPageTextCapture, type PageTextCapture } from "./page-text-capture.ts";
import { isClickGesture, isClickKeys, type ClickGesture } from "./click-gesture.ts";
import { isFrameSourcesRequest, type FrameSourcesRequest } from "./frame-sources.ts";

export { isStringKeyedRecord } from "./util.ts";

export type WireCurrentTab = {
  id?: number | undefined;
  title?: string | undefined;
  url?: string | undefined;
  incognito?: boolean | undefined;
};

export type WireDownloadInfo = {
  url?: string | undefined;
  sourceUrl?: string | undefined;
  pageUrl?: string | undefined;
  frameUrl?: string | undefined;
  selectionText?: string | undefined;
  linkText?: string | undefined;
  linkTitle?: string | undefined;
  linkDownload?: string | undefined;
  altText?: string | undefined;
  pageText?: string | undefined;
  pageTextSelector?: string | undefined;
  mediaType?: string | undefined;
  sourceKind?: PageSourceKind | undefined;
  mime?: string | undefined;
  filename?: string | undefined;
  naiveFilename?: string | undefined;
  initialFilename?: string | undefined;
  mimeExtension?: string | undefined;
  resolvedFilename?: string | undefined;
  referrerUrl?: string | undefined;
  suggestedFilename?: string | null | undefined;
  context?: string | undefined;
  gesture?: ClickGesture | undefined;
  clickKeys?: string | undefined;
  menuIndex?: string | null | undefined;
  menuItemId?: string | undefined;
  menuItemTitle?: string | undefined;
  menuItemPath?: string | undefined;
  comment?: string | null | undefined;
  modifiers?: string[] | undefined;
  sha256?: string | undefined;
  preview?: boolean | undefined;
  contentFetchDisabled?: boolean | undefined;
  counter?: number | undefined;
  now?: string | undefined;
  currentTab?: WireCurrentTab | null | undefined;
};

export type ValidationInfo = Omit<WireDownloadInfo, "now"> & {
  srcUrl?: string | undefined;
  linkUrl?: string | undefined;
  now?: string | undefined;
};

export type WireDownloadState = {
  info: WireDownloadInfo;
  path?: string | undefined;
  route?: string | undefined;
  routeIsFolder?: boolean | undefined;
};

// Exported so downstream marshalling (downloads/wire-state.ts) can reuse the
// exact field list and numeric guards instead of redeclaring the contract.
export const WIRE_INFO_STRING_FIELDS = [
  "url",
  "sourceUrl",
  "pageUrl",
  "frameUrl",
  "selectionText",
  "linkText",
  "linkTitle",
  "linkDownload",
  "altText",
  "pageText",
  "pageTextSelector",
  "mediaType",
  "mime",
  "filename",
  "naiveFilename",
  "initialFilename",
  "mimeExtension",
  "resolvedFilename",
  "referrerUrl",
  "context",
  "menuItemId",
  "menuItemTitle",
  "menuItemPath",
  "sha256",
] as const satisfies readonly (keyof WireDownloadInfo)[];

// Exported so downloads/wire-state.ts shares these numeric guards instead of
// redeclaring the wire contract's validation rules.
export const isRoutingCounter = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const isBrowserTabId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type Message<T extends string> = { type: T };
type OptionalBodyMessage<T extends string, Body> = {
  type: T;
  body?: Body | undefined;
};
type RequiredBodyMessage<T extends string, Body> = { type: T; body: Body };

type Response<T extends string, Body = never> = [Body] extends [never]
  ? { type: T }
  : { type: T; body: Body };

export type WireOptionSchemaKey = {
  name: string;
  type: string;
  default: string | number | boolean;
};

export type WireIntegrationGrammar = {
  id: "directories" | "routing";
  option: "paths" | "filenamePatterns";
  ebnf: string;
  semantics: string[];
  examples: string[];
};

export type AutomaticRoutingValidationCandidate = {
  pageUrl: string;
  sourceUrl: string;
  sourceKind: PageSourceKind;
  suggestedFilename?: string | undefined;
  // A real automatic save captures pagetext: evidence from the page itself; a
  // trace has no page, so the caller supplies representative text instead,
  // replayed exactly like info.pageText.
  pageText?: string | undefined;
  // A real automatic save carries the sender tab, so a trace that cannot be
  // told about one cannot model pagetitle: or :pagetitleslug:.
  currentTab?: WireCurrentTab | null | undefined;
};

export type ProtocolErrorResponse<Type extends string> = Response<
  Type,
  {
    status: typeof MESSAGE_TYPES.ERROR;
    error: string;
    message?: string | undefined;
    version?: number | undefined;
  }
>;

type OkResponse = Response<typeof MESSAGE_TYPES.OK>;
type OptionsLoadedResponse = Response<
  typeof MESSAGE_TYPES.OK,
  { instanceId: string; generation: number }
>;
type DownloadResponse = Response<
  typeof MESSAGE_TYPES.DOWNLOAD,
  | { status: typeof MESSAGE_TYPES.OK; version: number; url: string }
  | {
      status: typeof MESSAGE_TYPES.ERROR;
      error: string;
      message?: string | undefined;
      version: number;
    }
>;

type OpenPickerResponse = Response<
  typeof MESSAGE_TYPES.OPEN_PICKER,
  | { status: typeof MESSAGE_TYPES.OK; version: number }
  | {
      status: typeof MESSAGE_TYPES.ERROR;
      error: string;
      message?: string | undefined;
      version: number;
    }
>;

type AutoDownloadSourceResponse = Response<
  typeof MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE,
  // "declined": the background chose not to save a source it had every right
  // to (History already holds it). The page keeps it de-duplicated for the
  // visit but does not charge it against the per-visit limit.
  { status: "started" | "skipped" | "failed" | "declined" }
>;

type BlobDownloadResponse = Response<
  typeof MESSAGE_TYPES.BLOB_DOWNLOAD,
  { status: "started" | "skipped" | "failed" }
>;

export type InternalResponseMap = {
  [MESSAGE_TYPES.WAKE_WARM]: OkResponse;
  [MESSAGE_TYPES.AUTOMATIC_PREVIEW]: Response<
    typeof MESSAGE_TYPES.AUTOMATIC_PREVIEW,
    { tabs: PreviewTab[] } | { preview: AutomaticPreview | null }
  >;
  [MESSAGE_TYPES.BLOB_DOWNLOAD]: BlobDownloadResponse;
  [MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE]: AutoDownloadSourceResponse;
  [MESSAGE_TYPES.AUTO_DOWNLOAD_LIMIT_REACHED]: OkResponse;
  [MESSAGE_TYPES.SOURCE_PANEL_READY]: OkResponse;
  [MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY]: Response<
    typeof MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY,
    { sources: ScriptMediaReplayEntry[] }
  >;
  [MESSAGE_TYPES.SOURCE_PANEL_STATE]: OkResponse;
  [MESSAGE_TYPES.SOURCE_PANEL_COPY]: Response<
    typeof MESSAGE_TYPES.SOURCE_PANEL_COPY,
    SourcePanelCopy
  >;
  [MESSAGE_TYPES.CREATE_SOURCE_RULE]: OkResponse;
  [MESSAGE_TYPES.PICKER_MODEL]: Response<typeof MESSAGE_TYPES.PICKER_MODEL, PickerModel>;
  [MESSAGE_TYPES.PICKER_SAVE]: OkResponse;
  [MESSAGE_TYPES.OPEN_PICKER]: OpenPickerResponse;
  [MESSAGE_TYPES.FRAME_SOURCES_REQUEST]: OkResponse;
  [MESSAGE_TYPES.FRAME_SOURCES]: OkResponse;
  [MESSAGE_TYPES.DIAGNOSTICS_GET]: Response<
    typeof MESSAGE_TYPES.DIAGNOSTICS_GET,
    DiagnosticSnapshot
  >;
  [MESSAGE_TYPES.DIAGNOSTICS_CLEAR_FAILURES]: OkResponse;
  [MESSAGE_TYPES.HISTORY_GET]: Response<
    typeof MESSAGE_TYPES.HISTORY_GET,
    { entries: HistoryEntry[] }
  >;
  [MESSAGE_TYPES.HISTORY_CLEAR]: OkResponse;
  [MESSAGE_TYPES.HISTORY_CANCEL]: Response<
    typeof MESSAGE_TYPES.HISTORY_CANCEL,
    { canceled: boolean }
  >;
  [MESSAGE_TYPES.HISTORY_REPEAT]: Response<
    typeof MESSAGE_TYPES.HISTORY_REPEAT,
    { started: boolean }
  >;
  [MESSAGE_TYPES.HISTORY_UNDO]: Response<
    typeof MESSAGE_TYPES.HISTORY_UNDO,
    { undone: boolean; fileMissing: boolean }
  >;
  [MESSAGE_TYPES.HISTORY_REROUTE]: Response<
    typeof MESSAGE_TYPES.HISTORY_REROUTE,
    { rerouted: boolean; oldRemoved: boolean; pending?: boolean; newHistoryId?: string }
  >;
  [MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTIONS_GET]: Response<
    typeof MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTIONS_GET,
    { rejections: ExternalDownloadRejection[] }
  >;
  [MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTION_CLEAR]: OkResponse;
  [MESSAGE_TYPES.OPTIONS_LOADED]: OptionsLoadedResponse;
  [MESSAGE_TYPES.OPTIONS]: Response<typeof MESSAGE_TYPES.OPTIONS, Record<string, unknown>>;
  [MESSAGE_TYPES.OPTIONS_SCHEMA]: Response<
    typeof MESSAGE_TYPES.OPTIONS_SCHEMA,
    {
      keys: WireOptionSchemaKey[];
      types: { BOOL: string; VALUE: string };
    }
  >;
  [MESSAGE_TYPES.GET_KEYWORDS]: Response<
    typeof MESSAGE_TYPES.KEYWORD_LIST,
    {
      matchers: string[];
      variables: string[];
      routingActions?: string[] | undefined;
      automaticMatchers: string[];
      automaticContext: string;
      sourceKinds: PageSourceKind[];
    }
  >;
  [MESSAGE_TYPES.GET_GRAMMARS]: Response<
    typeof MESSAGE_TYPES.GRAMMAR_LIST,
    { version: number; grammars: WireIntegrationGrammar[] }
  >;
  [MESSAGE_TYPES.PREVIEW_MENUS]: Response<typeof MESSAGE_TYPES.MENU_PREVIEW, MenuTree>;
  [MESSAGE_TYPES.CHECK_ROUTES]: Response<
    typeof MESSAGE_TYPES.CHECK_ROUTES_RESPONSE,
    {
      optionErrors: OptionErrors;
      routeInfo: RoutePreview;
      lastDownload: WireDownloadState | null | undefined;
      interpolatedVariables: Record<string, string> | null;
      persistenceErrors: PersistenceFailure[];
    }
  >;
  [MESSAGE_TYPES.PING]: Response<
    typeof MESSAGE_TYPES.PONG,
    { version: number; capabilities: string[] }
  >;
  [MESSAGE_TYPES.GET_SCHEMA]: Response<
    typeof MESSAGE_TYPES.SCHEMA,
    {
      version: number;
      options: Array<WireOptionSchemaKey & { description: string }>;
    }
  >;
  [MESSAGE_TYPES.GET_CONFIG]: Response<
    typeof MESSAGE_TYPES.CONFIG,
    { version: number; config: Record<string, string | number | boolean> }
  >;
  [MESSAGE_TYPES.VALIDATE]: Response<
    typeof MESSAGE_TYPES.VALIDATE_RESULT,
    {
      version: number;
      menuPreview?: MenuTreeItem[] | undefined;
      pathErrors?: MenuTreeError[] | undefined;
      ruleErrors?: RuleError[] | undefined;
      ruleTrace?: unknown;
      automaticTrace?: unknown;
    }
  >;
  [MESSAGE_TYPES.APPLY_CONFIG]: Response<
    typeof MESSAGE_TYPES.APPLY_CONFIG_RESULT,
    {
      version: number;
      instanceId?: string;
      generation?: number;
      applied: Record<string, unknown>;
      rejected: Array<{ name: string; reason: string }>;
    }
  >;
  [MESSAGE_TYPES.DOWNLOAD]: DownloadResponse;
};

export type InternalEvent = Response<typeof MESSAGE_TYPES.DOWNLOADED, { state: WireDownloadState }>;

export type DownloadRequestBody = {
  url?: string | undefined;
  target?: "activeTab" | undefined;
  info?:
    | (Pick<
        DownloadInfo,
        | "pageUrl"
        | "frameUrl"
        | "frameId"
        | "selectionText"
        | "linkText"
        | "linkTitle"
        | "linkDownload"
        | "altText"
        | "menuIndex"
        | "comment"
        | "modifiers"
        | "suggestedFilename"
        | "mime"
        | "mediaType"
        | "sourceKind"
        | "gesture"
        | "clickKeys"
      > & {
        srcUrl?: string | undefined;
        matchedCssSelectorsByOrigin?: CssSelectorAttestation | undefined;
        capturedPageText?: PageTextCapture | undefined;
      })
    | undefined;
  comment?: string | undefined;
  version?: number | undefined;
  // "webmcp" marks a save requested through the options page's WebMCP tool,
  // whose sender tab is Save In's own settings page rather than a page being
  // saved. Background listeners honour it only from Save In's own extension
  // pages. Unknown keys were always tolerated, so any other value is ignored
  // rather than rejected: external callers that sent one keep working.
  source?: unknown;
};

// External request to show the in-page destination picker. Without a url the
// picker is for whatever the pointer is over in that tab, or else the page.
const OPEN_PICKER_KINDS = ["image", "video", "audio", "link"] as const;
export type OpenPickerRequestBody = {
  url?: string | undefined;
  kind?: (typeof OPEN_PICKER_KINDS)[number] | undefined;
  version?: number | undefined;
};

// The source is validated by the handler, which must tell "no source, save the
// page" from a source it cannot accept.
export type PickerSaveRequestBody = { menuItemId: string; source?: unknown };

export type AutoDownloadSourceRequestBody = {
  pageUrl: string;
  sourceUrl: string;
  sourceKind: PageSourceKind;
  // See AutomaticRoutingCandidate.sourceChannel: absent for embedded media,
  // present for anchor/background/resource-hint candidates so the background
  // backstop can re-check admission against trusted, current options.
  sourceChannel?: PageSourceChannel | undefined;
  matchedCssSelectorsByOrigin?: CssSelectorAttestation | undefined;
  capturedPageText?: PageTextCapture | undefined;
  // Script-media candidates only: when the sending page's visit began (epoch
  // ms; see ScriptMediaVisit). Without it the background adopts nothing from
  // the collector for that candidate.
  scriptMediaVisitStart?: number | undefined;
};

// Diagnostic only: reports that automatic Page Sources adoption stopped
// offering new candidates for this page because autoDownloadMaxPerPage was
// reached. maxPerPage is what the sending content script currently has
// resolved, so the log entry can name the limit that fired without the
// background needing to trust anything beyond a bounded positive integer.
// One buffered whole-file script-media URL and when the collector last saw it
// (epoch ms), so the content script can ignore an earlier page's leftovers.
export type ScriptMediaReplayEntry = { url: string; kind: PageSourceKind; at: number };

// The requesting page's visit start (epoch ms; see ScriptMediaVisit). A replay
// request without one receives nothing.
export type ScriptMediaAutoReplayRequestBody = { visitStart: number };

export type AutoDownloadLimitReachedRequestBody = {
  maxPerPage: number;
};

export type CreateSourceRuleRequestBody = {
  sourceUrl: string;
  sourceKind: PageSourceKind;
};

export type InternalMessage =
  | Message<typeof MESSAGE_TYPES.WAKE_WARM>
  | OptionalBodyMessage<typeof MESSAGE_TYPES.AUTOMATIC_PREVIEW, { tabId: number; pageUrl: string }>
  | RequiredBodyMessage<typeof MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE, AutoDownloadSourceRequestBody>
  | RequiredBodyMessage<
      typeof MESSAGE_TYPES.AUTO_DOWNLOAD_LIMIT_REACHED,
      AutoDownloadLimitReachedRequestBody
    >
  | RequiredBodyMessage<
      typeof MESSAGE_TYPES.BLOB_DOWNLOAD,
      { blob: Blob; url: string; filename: string }
    >
  | Message<typeof MESSAGE_TYPES.SOURCE_PANEL_READY>
  | OptionalBodyMessage<
      typeof MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY,
      ScriptMediaAutoReplayRequestBody
    >
  | OptionalBodyMessage<typeof MESSAGE_TYPES.SOURCE_PANEL_STATE, { open: boolean }>
  | Message<typeof MESSAGE_TYPES.SOURCE_PANEL_COPY>
  | RequiredBodyMessage<typeof MESSAGE_TYPES.CREATE_SOURCE_RULE, CreateSourceRuleRequestBody>
  | Message<typeof MESSAGE_TYPES.PICKER_MODEL>
  | RequiredBodyMessage<typeof MESSAGE_TYPES.PICKER_SAVE, PickerSaveRequestBody>
  | OptionalBodyMessage<typeof MESSAGE_TYPES.OPEN_PICKER, OpenPickerRequestBody>
  | RequiredBodyMessage<typeof MESSAGE_TYPES.FRAME_SOURCES_REQUEST, FrameSourcesRequest>
  | RequiredBodyMessage<
      typeof MESSAGE_TYPES.FRAME_SOURCES,
      { token: number; sources: unknown[]; embeds?: boolean }
    >
  | Message<typeof MESSAGE_TYPES.DIAGNOSTICS_GET>
  | Message<typeof MESSAGE_TYPES.DIAGNOSTICS_CLEAR_FAILURES>
  | Message<typeof MESSAGE_TYPES.HISTORY_GET>
  | Message<typeof MESSAGE_TYPES.HISTORY_CLEAR>
  | RequiredBodyMessage<typeof MESSAGE_TYPES.HISTORY_CANCEL, { historyId: string }>
  | RequiredBodyMessage<typeof MESSAGE_TYPES.HISTORY_REPEAT, { historyId: string }>
  | RequiredBodyMessage<typeof MESSAGE_TYPES.HISTORY_UNDO, { historyId: string }>
  | RequiredBodyMessage<
      typeof MESSAGE_TYPES.HISTORY_REROUTE,
      { historyId: string; destination: string }
    >
  | Message<typeof MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTIONS_GET>
  | RequiredBodyMessage<
      typeof MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTION_CLEAR,
      { senderId: string }
    >
  | Message<typeof MESSAGE_TYPES.OPTIONS_LOADED>
  | Message<typeof MESSAGE_TYPES.OPTIONS>
  | Message<typeof MESSAGE_TYPES.OPTIONS_SCHEMA>
  | Message<typeof MESSAGE_TYPES.GET_KEYWORDS>
  | Message<typeof MESSAGE_TYPES.GET_GRAMMARS>
  | OptionalBodyMessage<typeof MESSAGE_TYPES.PREVIEW_MENUS, { paths?: string }>
  | OptionalBodyMessage<typeof MESSAGE_TYPES.CHECK_ROUTES, { state?: WireDownloadState }>
  | Message<typeof MESSAGE_TYPES.PING>
  | Message<typeof MESSAGE_TYPES.GET_SCHEMA>
  | Message<typeof MESSAGE_TYPES.GET_CONFIG>
  | OptionalBodyMessage<
      typeof MESSAGE_TYPES.VALIDATE,
      {
        paths?: string;
        filenamePatterns?: string;
        info?: ValidationInfo;
        automaticCandidate?: AutomaticRoutingValidationCandidate;
        validationSource?: "webmcp";
      }
    >
  | OptionalBodyMessage<
      typeof MESSAGE_TYPES.APPLY_CONFIG,
      { config?: Record<string, unknown>; expected?: Record<string, unknown> }
    >
  | OptionalBodyMessage<typeof MESSAGE_TYPES.DOWNLOAD, DownloadRequestBody>;

export type ExternalMessage = Extract<
  InternalMessage,
  | { type: typeof MESSAGE_TYPES.PING }
  | { type: typeof MESSAGE_TYPES.GET_SCHEMA }
  | { type: typeof MESSAGE_TYPES.GET_KEYWORDS }
  | { type: typeof MESSAGE_TYPES.GET_GRAMMARS }
  | { type: typeof MESSAGE_TYPES.VALIDATE }
  | { type: typeof MESSAGE_TYPES.DOWNLOAD }
  | { type: typeof MESSAGE_TYPES.OPEN_PICKER }
>;

export type MessageOf<
  T extends InternalMessage["type"],
  M extends InternalMessage = InternalMessage,
> = Extract<M, { type: T }>;

export type ResponseFor<Request extends InternalMessage> =
  | InternalResponseMap[Request["type"]]
  | ProtocolErrorResponse<Request["type"]>;

export type ApplyConfigRequest = MessageOf<typeof MESSAGE_TYPES.APPLY_CONFIG>;
export type ApplyConfigResponse = ResponseFor<ApplyConfigRequest>;
export type SuccessfulApplyConfigResponse = Extract<
  ApplyConfigResponse,
  { type: typeof MESSAGE_TYPES.APPLY_CONFIG_RESULT }
>;

const INTERNAL_MESSAGE_TYPE_MAP = {
  [MESSAGE_TYPES.WAKE_WARM]: true,
  [MESSAGE_TYPES.AUTOMATIC_PREVIEW]: true,
  [MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE]: true,
  [MESSAGE_TYPES.AUTO_DOWNLOAD_LIMIT_REACHED]: true,
  [MESSAGE_TYPES.BLOB_DOWNLOAD]: true,
  [MESSAGE_TYPES.SOURCE_PANEL_READY]: true,
  [MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY]: true,
  [MESSAGE_TYPES.SOURCE_PANEL_STATE]: true,
  [MESSAGE_TYPES.SOURCE_PANEL_COPY]: true,
  [MESSAGE_TYPES.CREATE_SOURCE_RULE]: true,
  [MESSAGE_TYPES.PICKER_MODEL]: true,
  [MESSAGE_TYPES.PICKER_SAVE]: true,
  [MESSAGE_TYPES.OPEN_PICKER]: true,
  [MESSAGE_TYPES.FRAME_SOURCES_REQUEST]: true,
  [MESSAGE_TYPES.FRAME_SOURCES]: true,
  [MESSAGE_TYPES.DIAGNOSTICS_GET]: true,
  [MESSAGE_TYPES.DIAGNOSTICS_CLEAR_FAILURES]: true,
  [MESSAGE_TYPES.HISTORY_GET]: true,
  [MESSAGE_TYPES.HISTORY_CLEAR]: true,
  [MESSAGE_TYPES.HISTORY_CANCEL]: true,
  [MESSAGE_TYPES.HISTORY_REPEAT]: true,
  [MESSAGE_TYPES.HISTORY_UNDO]: true,
  [MESSAGE_TYPES.HISTORY_REROUTE]: true,
  [MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTIONS_GET]: true,
  [MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTION_CLEAR]: true,
  [MESSAGE_TYPES.OPTIONS_LOADED]: true,
  [MESSAGE_TYPES.OPTIONS]: true,
  [MESSAGE_TYPES.OPTIONS_SCHEMA]: true,
  [MESSAGE_TYPES.GET_KEYWORDS]: true,
  [MESSAGE_TYPES.GET_GRAMMARS]: true,
  [MESSAGE_TYPES.PREVIEW_MENUS]: true,
  [MESSAGE_TYPES.CHECK_ROUTES]: true,
  [MESSAGE_TYPES.PING]: true,
  [MESSAGE_TYPES.GET_SCHEMA]: true,
  [MESSAGE_TYPES.GET_CONFIG]: true,
  [MESSAGE_TYPES.VALIDATE]: true,
  [MESSAGE_TYPES.APPLY_CONFIG]: true,
  [MESSAGE_TYPES.DOWNLOAD]: true,
} as const satisfies Record<InternalMessage["type"], true>;

const EXTERNAL_MESSAGE_TYPE_MAP = {
  [MESSAGE_TYPES.PING]: true,
  [MESSAGE_TYPES.GET_SCHEMA]: true,
  [MESSAGE_TYPES.GET_KEYWORDS]: true,
  [MESSAGE_TYPES.GET_GRAMMARS]: true,
  [MESSAGE_TYPES.VALIDATE]: true,
  [MESSAGE_TYPES.DOWNLOAD]: true,
  [MESSAGE_TYPES.OPEN_PICKER]: true,
} as const satisfies Record<ExternalMessage["type"], true>;

export const EXTERNAL_MESSAGE_TYPES: ReadonlySet<string> = new Set(
  Object.keys(EXTERNAL_MESSAGE_TYPE_MAP),
);

const isInternalMessageType = (value: string): value is InternalMessage["type"] =>
  Object.hasOwn(INTERNAL_MESSAGE_TYPE_MAP, value);

const isExternalMessageType = (value: string): value is ExternalMessage["type"] =>
  Object.hasOwn(EXTERNAL_MESSAGE_TYPE_MAP, value);

const hasType = (value: unknown): value is Record<string, unknown> & { type: string } =>
  isStringKeyedRecord(value) && typeof value.type === "string";

const hasNoBody = (message: Record<string, unknown>): boolean =>
  !("body" in message) || typeof message.body === "undefined";

const hasOptionalString = (record: Record<string, unknown>, key: string): boolean =>
  typeof record[key] === "undefined" || typeof record[key] === "string";

const hasOptionalNullableString = (record: Record<string, unknown>, key: string): boolean =>
  record[key] == null || typeof record[key] === "string";

const hasOptionalPageTextCapture = (record: Record<string, unknown>): boolean =>
  typeof record.capturedPageText === "undefined" || isPageTextCapture(record.capturedPageText);

const isOptionalModifiers = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));

const isDownloadInfo = (value: unknown): boolean => {
  if (!isStringKeyedRecord(value)) {
    return false;
  }
  return (
    [
      "pageUrl",
      "frameUrl",
      "srcUrl",
      "selectionText",
      "linkText",
      "linkTitle",
      "linkDownload",
      "altText",
      "mime",
      "mediaType",
    ].every((key) => hasOptionalString(value, key)) &&
    (typeof value.frameId === "undefined" || Number.isSafeInteger(value.frameId)) &&
    (typeof value.sourceKind === "undefined" || isPageSourceKind(value.sourceKind)) &&
    (typeof value.gesture === "undefined" || isClickGesture(value.gesture)) &&
    // Only the type is checked here: the handler re-spells the value
    // canonically and drops one it cannot parse, so a malformed key list costs
    // a keys: rule its match, never the save itself.
    hasOptionalString(value, "clickKeys") &&
    (typeof value.matchedCssSelectorsByOrigin === "undefined" ||
      isCssSelectorAttestation(value.matchedCssSelectorsByOrigin)) &&
    hasOptionalPageTextCapture(value) &&
    ["suggestedFilename", "menuIndex", "comment"].every((key) =>
      hasOptionalNullableString(value, key),
    ) &&
    isOptionalModifiers(value.modifiers)
  );
};

const isWireCurrentTab = (value: unknown): boolean =>
  isStringKeyedRecord(value) &&
  ["title", "url"].every((key) => hasOptionalString(value, key)) &&
  (typeof value.id === "undefined" || isBrowserTabId(value.id)) &&
  (typeof value.incognito === "undefined" || typeof value.incognito === "boolean");

const isValidationInfo = (value: unknown): value is ValidationInfo =>
  isStringKeyedRecord(value) &&
  [...WIRE_INFO_STRING_FIELDS, "srcUrl", "linkUrl"].every((key) => hasOptionalString(value, key)) &&
  (typeof value.sourceKind === "undefined" || isPageSourceKind(value.sourceKind)) &&
  (typeof value.gesture === "undefined" || isClickGesture(value.gesture)) &&
  (typeof value.clickKeys === "undefined" || isClickKeys(value.clickKeys)) &&
  ["suggestedFilename", "menuIndex", "comment"].every((key) =>
    hasOptionalNullableString(value, key),
  ) &&
  isOptionalModifiers(value.modifiers) &&
  (typeof value.preview === "undefined" || typeof value.preview === "boolean") &&
  (typeof value.contentFetchDisabled === "undefined" ||
    typeof value.contentFetchDisabled === "boolean") &&
  (typeof value.counter === "undefined" || isRoutingCounter(value.counter)) &&
  (typeof value.now === "undefined" ||
    (typeof value.now === "string" && Number.isFinite(new Date(value.now).getTime()))) &&
  // The trace spreads this info straight into the rule matcher, which reads
  // this field as groups of selectors. It rides through as an unchecked extra
  // key otherwise, so guard it here as the other two entry points already do.
  (typeof value.matchedCssSelectorsByOrigin === "undefined" ||
    isCssSelectorAttestation(value.matchedCssSelectorsByOrigin)) &&
  hasOptionalPageTextCapture(value) &&
  (typeof value.currentTab === "undefined" ||
    value.currentTab === null ||
    isWireCurrentTab(value.currentTab));

const isAutomaticRoutingValidationCandidate = (
  value: unknown,
): value is AutomaticRoutingValidationCandidate =>
  isStringKeyedRecord(value) &&
  typeof value.pageUrl === "string" &&
  typeof value.sourceUrl === "string" &&
  isPageSourceKind(value.sourceKind) &&
  hasOptionalString(value, "suggestedFilename") &&
  hasOptionalString(value, "pageText") &&
  (typeof value.currentTab === "undefined" ||
    value.currentTab === null ||
    isWireCurrentTab(value.currentTab));

const isWireDownloadInfo = (value: unknown): value is WireDownloadInfo =>
  isStringKeyedRecord(value) &&
  WIRE_INFO_STRING_FIELDS.every((key) => hasOptionalString(value, key)) &&
  (typeof value.sourceKind === "undefined" || isPageSourceKind(value.sourceKind)) &&
  (typeof value.gesture === "undefined" || isClickGesture(value.gesture)) &&
  (typeof value.clickKeys === "undefined" || isClickKeys(value.clickKeys)) &&
  ["suggestedFilename", "menuIndex", "comment"].every((key) =>
    hasOptionalNullableString(value, key),
  ) &&
  isOptionalModifiers(value.modifiers) &&
  (typeof value.preview === "undefined" || typeof value.preview === "boolean") &&
  (typeof value.contentFetchDisabled === "undefined" ||
    typeof value.contentFetchDisabled === "boolean") &&
  (typeof value.counter === "undefined" || isRoutingCounter(value.counter)) &&
  hasOptionalString(value, "now") &&
  (typeof value.currentTab === "undefined" ||
    value.currentTab === null ||
    isWireCurrentTab(value.currentTab));

export const isWireDownloadState = (value: unknown): value is WireDownloadState =>
  isStringKeyedRecord(value) &&
  isWireDownloadInfo(value.info) &&
  hasOptionalString(value, "path") &&
  hasOptionalString(value, "route") &&
  (typeof value.routeIsFolder === "undefined" || typeof value.routeIsFolder === "boolean");

const isApiVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

// Bounded the same way isAutoDownloadLimit (config/content-options.ts) bounds
// the stored option: shared/ cannot import config/ (see AGENTS.md's directory
// contract), so the range is restated here rather than shared, and content.ts
// only ever sends its own already-normalized autoDownloadMaxPerPage.
const isAutoDownloadLimitReachedBody = (
  value: unknown,
): value is AutoDownloadLimitReachedRequestBody =>
  isStringKeyedRecord(value) &&
  typeof value.maxPerPage === "number" &&
  Number.isInteger(value.maxPerPage) &&
  value.maxPerPage >= 1 &&
  value.maxPerPage <= 500;

const isDownloadBody = (value: unknown): value is DownloadRequestBody => {
  if (!isStringKeyedRecord(value)) {
    return false;
  }
  return (
    hasOptionalString(value, "url") &&
    (typeof value.target === "undefined" || value.target === "activeTab") &&
    hasOptionalString(value, "comment") &&
    (typeof value.version === "undefined" || isApiVersion(value.version)) &&
    (typeof value.info === "undefined" || isDownloadInfo(value.info))
  );
};

const isOpenPickerBody = (value: unknown): value is OpenPickerRequestBody =>
  isStringKeyedRecord(value) &&
  hasOptionalString(value, "url") &&
  (typeof value.kind === "undefined" || OPEN_PICKER_KINDS.some((kind) => kind === value.kind)) &&
  (typeof value.version === "undefined" || isApiVersion(value.version));

const isEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const hasOptionalBody = (
  message: Record<string, unknown>,
  validate: (body: unknown) => boolean,
): boolean => !("body" in message) || typeof message.body === "undefined" || validate(message.body);

const isMessageBodyValid = (message: Record<string, unknown> & { type: string }): boolean => {
  switch (message.type) {
    case MESSAGE_TYPES.AUTOMATIC_PREVIEW:
      return hasOptionalBody(
        message,
        (body) =>
          isStringKeyedRecord(body) &&
          Number.isSafeInteger(body.tabId) &&
          typeof body.pageUrl === "string",
      );
    case MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE:
      return (
        isStringKeyedRecord(message.body) &&
        typeof message.body.pageUrl === "string" &&
        typeof message.body.sourceUrl === "string" &&
        isPageSourceKind(message.body.sourceKind) &&
        (typeof message.body.sourceChannel === "undefined" ||
          isPageSourceChannel(message.body.sourceChannel)) &&
        (typeof message.body.matchedCssSelectorsByOrigin === "undefined" ||
          isCssSelectorAttestation(message.body.matchedCssSelectorsByOrigin)) &&
        hasOptionalPageTextCapture(message.body) &&
        (typeof message.body.scriptMediaVisitStart === "undefined" ||
          isEpochMs(message.body.scriptMediaVisitStart))
      );
    case MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY:
      return hasOptionalBody(
        message,
        (body) => isStringKeyedRecord(body) && isEpochMs(body.visitStart),
      );
    case MESSAGE_TYPES.AUTO_DOWNLOAD_LIMIT_REACHED:
      return isAutoDownloadLimitReachedBody(message.body);
    case MESSAGE_TYPES.BLOB_DOWNLOAD:
      return (
        isStringKeyedRecord(message.body) &&
        // Chrome serializes messages as JSON, which cannot carry a Blob.
        message.body.blob instanceof Blob &&
        typeof message.body.url === "string" &&
        typeof message.body.filename === "string" &&
        message.body.filename.length > 0
      );
    case MESSAGE_TYPES.CREATE_SOURCE_RULE:
      return (
        isStringKeyedRecord(message.body) &&
        typeof message.body.sourceUrl === "string" &&
        isPageSourceKind(message.body.sourceKind)
      );
    case MESSAGE_TYPES.FRAME_SOURCES_REQUEST:
      return isFrameSourcesRequest(message.body);
    case MESSAGE_TYPES.FRAME_SOURCES:
      return (
        isStringKeyedRecord(message.body) &&
        Number.isSafeInteger(message.body.token) &&
        Array.isArray(message.body.sources) &&
        (message.body.embeds === undefined || typeof message.body.embeds === "boolean")
      );
    case MESSAGE_TYPES.PREVIEW_MENUS:
      return hasOptionalBody(
        message,
        (body) => isStringKeyedRecord(body) && hasOptionalString(body, "paths"),
      );
    case MESSAGE_TYPES.CHECK_ROUTES:
      return hasOptionalBody(
        message,
        (body) =>
          isStringKeyedRecord(body) &&
          (typeof body.state === "undefined" || isWireDownloadState(body.state)),
      );
    case MESSAGE_TYPES.VALIDATE:
      return hasOptionalBody(
        message,
        (body) =>
          isStringKeyedRecord(body) &&
          hasOptionalString(body, "paths") &&
          hasOptionalString(body, "filenamePatterns") &&
          (typeof body.validationSource === "undefined" || body.validationSource === "webmcp") &&
          (typeof body.info === "undefined" || isValidationInfo(body.info)) &&
          (typeof body.automaticCandidate === "undefined" ||
            isAutomaticRoutingValidationCandidate(body.automaticCandidate)),
      );
    case MESSAGE_TYPES.APPLY_CONFIG:
      return hasOptionalBody(
        message,
        (body) =>
          isStringKeyedRecord(body) &&
          (typeof body.config === "undefined" || isStringKeyedRecord(body.config)) &&
          (typeof body.expected === "undefined" || isStringKeyedRecord(body.expected)),
      );
    case MESSAGE_TYPES.DOWNLOAD:
      return hasOptionalBody(message, isDownloadBody);
    case MESSAGE_TYPES.OPEN_PICKER:
      return hasOptionalBody(message, isOpenPickerBody);
    case MESSAGE_TYPES.PICKER_SAVE:
      return (
        isStringKeyedRecord(message.body) &&
        typeof message.body.menuItemId === "string" &&
        message.body.menuItemId.length > 0
      );
    case MESSAGE_TYPES.HISTORY_CANCEL:
    case MESSAGE_TYPES.HISTORY_REPEAT:
    case MESSAGE_TYPES.HISTORY_UNDO:
      return isStringKeyedRecord(message.body) && typeof message.body.historyId === "string";
    case MESSAGE_TYPES.HISTORY_REROUTE:
      return (
        isStringKeyedRecord(message.body) &&
        typeof message.body.historyId === "string" &&
        typeof message.body.destination === "string" &&
        message.body.destination.length > 0
      );
    case MESSAGE_TYPES.SOURCE_PANEL_STATE:
      return hasOptionalBody(
        message,
        (body) => isStringKeyedRecord(body) && typeof body.open === "boolean",
      );
    case MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTION_CLEAR:
      return (
        "body" in message &&
        isStringKeyedRecord(message.body) &&
        typeof message.body.senderId === "string" &&
        message.body.senderId.length > 0
      );
    case MESSAGE_TYPES.WAKE_WARM:
    case MESSAGE_TYPES.SOURCE_PANEL_READY:
    case MESSAGE_TYPES.SOURCE_PANEL_COPY:
    case MESSAGE_TYPES.PICKER_MODEL:
    case MESSAGE_TYPES.DIAGNOSTICS_GET:
    case MESSAGE_TYPES.DIAGNOSTICS_CLEAR_FAILURES:
    case MESSAGE_TYPES.HISTORY_GET:
    case MESSAGE_TYPES.HISTORY_CLEAR:
    case MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTIONS_GET:
    case MESSAGE_TYPES.OPTIONS_LOADED:
    case MESSAGE_TYPES.OPTIONS:
    case MESSAGE_TYPES.OPTIONS_SCHEMA:
    case MESSAGE_TYPES.GET_KEYWORDS:
    case MESSAGE_TYPES.GET_GRAMMARS:
    case MESSAGE_TYPES.PING:
    case MESSAGE_TYPES.GET_SCHEMA:
    case MESSAGE_TYPES.GET_CONFIG:
      return hasNoBody(message);
  }
  return false;
};

export const isInternalMessage = (value: unknown): value is InternalMessage =>
  hasType(value) && isMessageBodyValid(value) && isInternalMessageType(value.type);

export const isExternalMessage = (value: unknown): value is ExternalMessage =>
  hasType(value) && isMessageBodyValid(value) && isExternalMessageType(value.type);

export const getMessageType = (value: unknown): string | undefined =>
  hasType(value) ? value.type : undefined;
