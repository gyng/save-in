import { webExtensionApi } from "../../platform/web-extension-api.ts";
import { splitLines, withUrl } from "../../shared/util.ts";
import { options } from "../../config/options-data.ts";
import type { CurrentTab } from "../../platform/current-tab.ts";
import type { InternalMessage, ResponseFor } from "../../shared/message-protocol.ts";
import type { SendResponse } from "../message-dispatch.ts";

export type MessageSender = {
  // Browser-supplied identity of the sending document (Chrome, and Firefox
  // releases that implement it); see ScriptMediaVisit.
  documentId?: string | undefined;
  frameId?: number | undefined;
  id?: string | undefined;
  tab?: CurrentTab | undefined;
  url?: string | undefined;
};
export type ProtocolSendResponse<Request extends InternalMessage> = SendResponse<
  ResponseFor<Request>
>;

// ─── External DOWNLOAD API (issue #110) ────────────────────────────────
// Versioned, supported contract for other extensions to push a URL into
// save-in's routing/rename pipeline. Callers should PING first to discover
// the version and capabilities. Documented in docs/integrating/INTEGRATIONS.md.
export const API_VERSION = 1;
export const API_CAPABILITIES = [
  "download", // { type: "DOWNLOAD", body: { url, info?, comment?, version? } }
  "active_tab", // body.target:"activeTab" resolves the originating or active browser tab
  "ping", // { type: "PING" } -> { version, capabilities }
  "routing", // the URL runs through the user's rename/route rules
  "comment", // body.comment is targetable in routing rules
  "info", // body.info fields: pageUrl, srcUrl, selectionText, menuIndex, ...
  "schema", // { type: "GET_SCHEMA" } -> the option schema (read-only)
  "vocabulary", // GET_KEYWORDS includes routing and automatic-routing vocabulary
  "grammar", // GET_GRAMMARS returns the supported EBNF and semantic constraints
  "validate", // VALIDATE dry-runs both editable grammars (read-only)
  "automatic_routing_validation", // routing rules can include an automatic-source trace
  "sender_allowlist", // DOWNLOAD requires the browser-authenticated sender.id to be allowed
  "open_picker", // { type: "OPEN_PICKER", body: { url?, kind?, version? } } shows the in-page picker
  // apply_config (mutating) is intentionally NOT advertised: it is reachable
  // only from same-extension callers, not onMessageExternal
];
export const API_ERRORS = {
  BAD_REQUEST: "BAD_REQUEST", // malformed message (e.g. missing url)
  DOWNLOAD_FAILED: "DOWNLOAD_FAILED", // the browser refused the save (told only to Save In's content script)
  INTERNAL_ERROR: "INTERNAL_ERROR", // the handler failed unexpectedly; the request may be retried
  INVALID_URL: "INVALID_URL", // url is not a fetchable http(s)/ftp/data URL
  RATE_LIMITED: "RATE_LIMITED", // caller exceeded the bounded validation burst rate
  UNAUTHORIZED: "UNAUTHORIZED", // caller is not in the user's external-download allowlist
  UNAVAILABLE: "UNAVAILABLE", // the in-page picker cannot be shown in the resolved tab
  UNKNOWN_TYPE: "UNKNOWN_TYPE", // unrecognised message type
};

// The manifest stays open so users can choose integrations dynamically;
// sender.id is browser-authenticated and enforces that choice at runtime.
export const isExternalDownloadAllowed = (sender: MessageSender): boolean =>
  typeof sender.id === "string" &&
  splitLines(options.externalDownloadAllowlist).some((id) => id === sender.id);

// DOM-selector attestations are meaningful only when they came from the
// content script running in the top-level page described by the request.
// Extension pages share runtime.onMessage but cannot inspect that page's DOM.
//
// The three addresses are compared by origin, not as whole strings. An in-page
// navigation (history.pushState, a hash change) moves window.location at once,
// while the sender's own URL stays what it was when the document loaded —
// measured in Firefox and Chrome — so whole-string equality silently dropped
// gesture, keys, and CSS evidence on every single-page site after its first
// navigation. Such a navigation cannot leave the origin, and an origin that
// has none to compare (file:, data:) still has to match exactly.
const pageOrigin = (url: string | undefined): string | null => {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return ["chrome-extension:", "moz-extension:"].includes(parsed.protocol) ? null : parsed.origin;
  } catch {
    return null;
  }
};

export const isPageContentSender = (
  sender: MessageSender,
  pageUrl: string | undefined,
): boolean => {
  // The content script that gathers this evidence runs in the top frame only.
  if (typeof sender.frameId === "number" && sender.frameId !== 0) return false;
  const origin = pageOrigin(pageUrl);
  if (origin === null) return false;
  if (origin === "null") return sender.tab?.url === pageUrl && sender.url === pageUrl;
  return pageOrigin(sender.tab?.url) === origin && pageOrigin(sender.url) === origin;
};

// Save In's own extension pages (options, reference) share runtime.onMessage
// with its content scripts, which carry the same sender.id. Only the page URL
// tells them apart, and only the browser sets it.
export const isOwnExtensionPageSender = (sender: MessageSender): boolean =>
  sender.id === webExtensionApi.runtime.id &&
  typeof sender.url === "string" &&
  sender.url.startsWith(webExtensionApi.runtime.getURL(""));

// A WebMCP save is requested from the options page, so the browser reports
// Save In's own settings tab as its sender tab. Only that page may say so.
export const isWebMcpDownloadRequest = <Body extends { source?: unknown }>(
  body: Body | undefined,
): body is Body & { source: "webmcp" } => body?.source === "webmcp";

// Only schemes the downloads pipeline can actually fetch are accepted from
// external callers — this keeps javascript:/file:/extension: URLs from being
// turned into downloads by another extension.
export const isValidDownloadUrl = (url: unknown): boolean => {
  if (!url || typeof url !== "string") {
    return false;
  }
  // blob: is included because the extension downloads fetched content via
  // blob URLs on Firefox (data: URLs are rejected there by downloads.download)
  return withUrl(
    url,
    (u) => ["http:", "https:", "ftp:", "data:", "blob:"].includes(u.protocol),
    false,
  );
};
