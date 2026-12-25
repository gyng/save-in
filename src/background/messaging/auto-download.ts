import { DOWNLOAD_TYPES, MESSAGE_TYPES } from "../../shared/constants.ts";
import { Path } from "../../routing/path.ts";
import { pageTextSelectorOf } from "../../routing/page-text.ts";
import { options } from "../../config/options-data.ts";
import { launchDownload } from "../../downloads/download.ts";
import {
  isAdmittedAutomaticSource,
  matchAutomaticRoutingRule,
  normalizeAutomaticSourceUrl,
  type ScriptMediaVisit,
} from "../../automation/automatic-routing.ts";
import { matchesAnyPatternOrUnreadable } from "../../shared/match-pattern.ts";
import { normalizeContentOption } from "../../config/content-options.ts";
import { isDataUrl, isDataUrlWithinCap, parseDataUrlMediaType } from "../../shared/data-url.ts";
import { addLogEntry } from "../log.ts";
import {
  automaticScriptMediaForTab,
  isAutomaticScriptMediaCollected,
} from "../script-media-collector.ts";
import type { MessageOf } from "../../shared/message-protocol.ts";
import type { MessageSender, ProtocolSendResponse } from "./protocol.ts";
import { isPageContentSender } from "./protocol.ts";
import type { DownloadPipelineState } from "../../downloads/download-types.ts";
import {
  AUTOMATIC_BUDGET_WINDOW_MS,
  automaticBudgetKey,
  automaticBudgetLimit,
  refundAutomaticSave,
  reserveAutomaticSave,
} from "../../automation/automatic-save-budget.ts";
import { updateSession, updateSessionStrict } from "../../shared/session-state.ts";
import { extensionSessionStorage } from "../../platform/storage-areas.ts";
import { AUTOMATIC_SAVE_BUDGET_SESSION_KEY } from "../../shared/storage-keys.ts";
import { sessionWriteState } from "../application-state.ts";

// The page visit a script-media request speaks for. The document identity is
// the browser's, never the message's; the visit start is the content script's
// own measurement, and a request without one (or with a malformed one) gets no
// visit, so nothing from the collector is adopted for it.
const scriptMediaVisit = (
  sender: MessageSender,
  start: number | undefined,
): ScriptMediaVisit | null =>
  typeof start === "number" && Number.isFinite(start)
    ? {
        start,
        ...(typeof sender.documentId === "string" ? { documentId: sender.documentId } : {}),
      }
    : null;

export const automaticScanGates = () => ({
  includeLinks: normalizeContentOption("autoDownloadLinks", options.autoDownloadLinks),
  includeDocuments: normalizeContentOption("autoDownloadDocuments", options.autoDownloadDocuments),
  includeBackgrounds: normalizeContentOption(
    "autoDownloadBackgrounds",
    options.autoDownloadBackgrounds,
  ),
  resourceHints: normalizeContentOption("autoDownloadManifests", options.autoDownloadManifests),
  includeDataUrls: normalizeContentOption("autoDownloadDataUrls", options.autoDownloadDataUrls),
  includeScriptMedia: normalizeContentOption(
    "autoDownloadScriptMedia",
    options.autoDownloadScriptMedia,
  ),
});

export const handleAutoDownloadSource = async (
  request: MessageOf<typeof MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE>,
  sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE>>,
): Promise<void> => {
  const skip = () =>
    sendResponse({
      type: MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE,
      body: { status: "skipped" },
    });
  const senderTab = sender.tab;
  const requestedSourceUrl = request.body.sourceUrl;
  if (
    options.autoDownloadEnabled !== true ||
    !senderTab?.url ||
    (senderTab.incognito === true && options.autoDownloadPrivate !== true)
  ) {
    skip();
    return;
  }
  // Backstop: a stale content script cannot keep automatic saves alive on a
  // site the user has since added to the per-site disable list. Coerce a
  // malformed stored value through the shared normalizer so the background and
  // content bundle agree on "nothing disabled" for non-string data — a storage
  // shape error resolves to the documented default, not to a list.
  // A list that is a string but does not parse is the opposite case: a rejected
  // line reads as "no match", which would save on the one site the line was
  // written to exclude, and no gesture asked for this, so nobody would see it
  // happen. An unreadable list refuses every automatic save until it is fixed.
  const disableList = normalizeContentOption("perSiteDisableList", options.perSiteDisableList);
  const pausedSites = normalizeContentOption(
    "autoDownloadPausedSites",
    options.autoDownloadPausedSites,
  );
  if (
    matchesAnyPatternOrUnreadable(senderTab.url, disableList) ||
    matchesAnyPatternOrUnreadable(senderTab.url, pausedSites)
  ) {
    skip();
    return;
  }
  // Backstop: a stale content script cannot adopt a kind/channel combination
  // the current options forbid, even if it was allowed when the page loaded.
  // Mirrors the disable-list backstop above by re-deriving the same gates a
  // freshly mounted scan would use and re-running the shared admission rule.
  const gates = automaticScanGates();
  if (!isAdmittedAutomaticSource(request.body.sourceKind, request.body.sourceChannel, gates)) {
    skip();
    return;
  }
  const sourceUrl = normalizeAutomaticSourceUrl(requestedSourceUrl, gates);
  if (!sourceUrl) {
    // Log only an oversize data: payload. Disabled data: support, blob:, and
    // malformed URLs are ordinary policy skips and must not expose content.
    if (isDataUrl(requestedSourceUrl) && !isDataUrlWithinCap(requestedSourceUrl)) {
      void addLogEntry(
        "automatic data: source rejected: exceeds size cap",
        { length: requestedSourceUrl.length },
        { privateContext: senderTab.incognito === true },
      );
    }
    skip();
    return;
  }
  // Backstop: a script-media candidate is only a claim by the content script.
  // It must name a URL the collector itself observed in this tab, during the
  // sending page's visit, and judged a whole file, so no message can turn an
  // arbitrary URL, a stream segment, another tab's traffic, or the page before
  // or after this one in the same tab into an unattended save.
  if (request.body.sourceChannel === "script-media") {
    const visit = scriptMediaVisit(sender, request.body.scriptMediaVisitStart);
    if (
      typeof senderTab.id !== "number" ||
      visit === null ||
      !(await isAutomaticScriptMediaCollected(
        senderTab.id,
        sourceUrl,
        request.body.sourceKind,
        visit,
      ))
    ) {
      skip();
      return;
    }
  }
  const rules = Array.isArray(options.filenamePatterns) ? options.filenamePatterns : [];
  const cssAttestation = isPageContentSender(sender, request.body.pageUrl)
    ? request.body.matchedCssSelectorsByOrigin
    : undefined;
  // The same sender rule: only the page's own top-frame content script can
  // say what that page's elements contain.
  const capturedPageText = isPageContentSender(sender, request.body.pageUrl)
    ? request.body.capturedPageText
    : undefined;
  const match = matchAutomaticRoutingRule(rules, {
    pageUrl: senderTab.url,
    sourceUrl,
    sourceKind: request.body.sourceKind,
    matchedCssSelectorsByOrigin: cssAttestation,
    capturedPageText,
    // Carries the private marker, so this re-match is suppressed from the debug
    // log exactly like the launchDownload below it.
    currentTab: senderTab,
  });
  if (!match) {
    skip();
    return;
  }
  if (match.outcome === "exclude") {
    skip();
    return;
  }

  const state: DownloadPipelineState = {
    path: new Path("."),
    scratch: {
      routeTemplateRaw: match.destination,
      ...(match.fetch !== null ? { fetchTemplateRaw: match.fetch } : {}),
      ...(match.rename !== null ? { renameTemplate: match.rename } : {}),
      ...(match.conversion ? { routeConversion: match.conversion } : {}),
    },
    info: {
      currentTab: senderTab,
      now: new Date(),
      pageUrl: senderTab.url,
      selectedUrl: sourceUrl,
      sourceUrl,
      sourceKind: request.body.sourceKind,
      matchedCssSelectorsByOrigin: cssAttestation,
      capturedPageText,
      // The plan reuses this match instead of matching again, so the text its
      // pagetext: clause captured travels with the route it selected.
      ...(match.pageText
        ? { pageText: match.pageText, pageTextSelector: pageTextSelectorOf(match.rule) }
        : {}),
      url: sourceUrl,
      context: DOWNLOAD_TYPES.AUTO,
      ...(isDataUrl(sourceUrl) ? { suggestedFilename: "download" } : {}),
      // A data: URL carries no path, so seed the mediatype parsed from its
      // header as the download's mime. mime-based matching and :mimeext: naming
      // resolve from it, and resolveMime short-circuits — no HTTP-only HEAD.
      ...(isDataUrl(sourceUrl) ? { mime: parseDataUrlMediaType(sourceUrl) } : {}),
    },
  };
  // The page's own per-visit count starts again on every load, so the
  // background keeps one a reload cannot reset. Checked last, so only a
  // candidate that would otherwise launch spends it. A storage failure leaves
  // the reservation at its default and the save proceeds: this is a backstop
  // behind the per-visit limit, not the only gate.
  const budgetKey = automaticBudgetKey(senderTab);
  const budgetLimit = automaticBudgetLimit(
    normalizeContentOption("autoDownloadMaxPerPage", options.autoDownloadMaxPerPage),
  );
  let reservation: { allowed: boolean; firstRefusal: boolean; windowStart?: number } = {
    allowed: true,
    firstRefusal: false,
  };
  await updateSessionStrict(
    sessionWriteState,
    extensionSessionStorage,
    AUTOMATIC_SAVE_BUDGET_SESSION_KEY,
    (stored) => {
      const reserved = reserveAutomaticSave(stored, budgetKey, budgetLimit, Date.now());
      reservation = reserved;
      return reserved.state;
    },
  ).catch(() => {
    // The session queue records the failure. Never refund an unwritten charge.
    delete reservation.windowStart;
  });
  if (!reservation.allowed) {
    if (reservation.firstRefusal) {
      void addLogEntry(
        "automatic Page Sources: tab budget reached",
        { limit: budgetLimit, windowMinutes: AUTOMATIC_BUDGET_WINDOW_MS / 60_000 },
        { privateContext: senderTab.incognito === true },
      );
    }
    skip();
    return;
  }
  let launched = false;
  let result: Awaited<ReturnType<typeof launchDownload>>;
  try {
    result = await launchDownload(state);
    launched = result.status === "started";
  } finally {
    // Only a save that actually launched spends the budget.
    const { windowStart } = reservation;
    if (!launched && windowStart !== undefined) {
      await updateSession(
        sessionWriteState,
        extensionSessionStorage,
        AUTOMATIC_SAVE_BUDGET_SESSION_KEY,
        (stored) => refundAutomaticSave(stored, budgetKey, Date.now(), windowStart),
      );
    }
  }
  sendResponse({
    type: MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE,
    // To the page, "skipped" means the candidate was never consumed and may be
    // offered again. A save the pipeline itself declined — an existing file, an
    // address History already holds, a dismissed Save As, a cancelled transfer —
    // was consumed: answering
    // "skipped" would repeat the download, its History row, and its notice on
    // every rescan. Older content scripts already hold the slot for "started".
    //
    // An address History already holds is the one declined save that must not
    // spend the visit's limit as well: on a revisit every source seen before
    // would otherwise use it up and the unsaved rest would never be reached.
    body: {
      status:
        result.status !== "skipped"
          ? result.status
          : state.scratch.savedSourceSkipped === true
            ? "declined"
            : "started",
    },
  });
};

// Hands a freshly mounted automatic discovery the whole-file media the
// collector already buffered for its tab. Only candidates leave here: each one
// still goes through AUTO_DOWNLOAD_SOURCE, which repeats every gate and the
// rule match. A private tab gets nothing unless private automatic saves are on,
// so its network observations are not even offered.
export const handleScriptMediaAutoReplay = async (
  request: MessageOf<typeof MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY>,
  sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY>>,
): Promise<void> => {
  const tabId = sender.tab?.id;
  const visit = scriptMediaVisit(sender, request.body?.visitStart);
  const allowed =
    visit !== null &&
    options.autoDownloadEnabled === true &&
    normalizeContentOption("autoDownloadScriptMedia", options.autoDownloadScriptMedia) &&
    (sender.tab?.incognito !== true || options.autoDownloadPrivate === true);
  sendResponse({
    type: MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY,
    body: {
      sources:
        allowed && typeof tabId === "number" ? await automaticScriptMediaForTab(tabId, visit) : [],
    },
  });
};

// Diagnostic-only: content.ts's automatic discovery hit autoDownloadMaxPerPage
// for the current page and has stopped offering new candidates. There is no
// dedicated notification for this (see docs pointing users at the debug log
// instead); record it there so the pause is not silent. Private gating
// follows the same pattern as every other content-originated log entry:
// the sending tab's incognito flag decides privateContext, and addLogEntry
// itself withholds the write unless persistPrivateActivity is on.
export const handleAutoDownloadLimitReached = (
  request: MessageOf<typeof MESSAGE_TYPES.AUTO_DOWNLOAD_LIMIT_REACHED>,
  sender: MessageSender,
  sendResponse: ProtocolSendResponse<MessageOf<typeof MESSAGE_TYPES.AUTO_DOWNLOAD_LIMIT_REACHED>>,
): void => {
  void addLogEntry(
    "automatic Page Sources: per-page limit reached",
    { maxPerPage: request.body.maxPerPage },
    { privateContext: sender.tab?.incognito === true },
  );
  sendResponse({ type: MESSAGE_TYPES.OK });
};
