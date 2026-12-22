import { handleAutomaticPreview } from "./automatic-preview.ts";
import { webExtensionApi } from "../../platform/web-extension-api.ts";

import { splitLines } from "../../shared/util.ts";
import { isClickGesture, normalizeClickKeys } from "../../shared/click-gesture.ts";
import { DOWNLOAD_TYPES, MESSAGE_TYPES } from "../../shared/constants.ts";
import { OptionsManagement } from "../../config/option.ts";
import { options } from "../../config/options-data.ts";
import { buildTree } from "../../menus/menu-tree.ts";
import { reportExternalDownloadRejection } from "../../downloads/notification.ts";
import { configureDownloadEvents } from "../../downloads/download-events.ts";
import { backgroundRuntime } from "../runtime.ts";
import {
  getMessageType,
  EXTERNAL_MESSAGE_TYPES,
  isExternalMessage,
  isInternalMessage,
  type ExternalMessage,
  type InternalMessage,
} from "../../shared/message-protocol.ts";
import { respondAsync } from "../message-dispatch.ts";
import { addLogEntry } from "../log.ts";
import { clearHistory, getHistoryEntries, setHistoryStatus } from "../history.ts";
import { syncSourcePanelToTab, setSourcePanelOpenState } from "../source-panel-state.ts";
import {
  pushBufferedScriptMedia,
  refreshScriptMediaCollectorPermission,
  releaseScriptMediaPermissionWhenOff,
} from "../script-media-collector.ts";
import { broadcastContentSnapshot } from "../content-options.ts";
import { cancelActiveTransfer, getActiveTransfer } from "../../downloads/active-transfers.ts";
import { findVerifiedDownload, undoDownloadAndMark } from "../../downloads/undo-download.ts";
import {
  abandonPendingHistoryMove,
  completePendingHistoryMove,
  registerPendingHistoryMove,
} from "../../downloads/history-move.ts";
import { isHttpDownloadUrl } from "../../downloads/download-pipeline-state.ts";
import { launchDownload } from "../../downloads/download.ts";
import { Path } from "../../routing/path.ts";
import type { DownloadPipelineState } from "../../downloads/download-types.ts";
import { OffscreenClient } from "../../platform/offscreen-client.ts";
import { ExternalDownloadRejections } from "../external-download-rejections.ts";
import { getMessage } from "../../platform/localization.ts";
import { createSourcePanelCopy } from "../../shared/source-panel-copy.ts";
import {
  historyEntryInfo,
  historySourceUrl,
  isReroutableHistoryEntry,
} from "../../shared/history-normalization.ts";
import { createSourceRuleDraft } from "../../automation/source-rule-draft.ts";
import { isPageSourceKind } from "../../shared/page-source.ts";
import { SOURCE_RULE_DRAFT_SESSION_KEY } from "../../shared/storage-keys.ts";
import { getDiagnosticSnapshot, recordDiagnosticLifecycle } from "../diagnostics.ts";
import { clearLog } from "../log.ts";
import {
  API_ERRORS,
  API_VERSION,
  isExternalDownloadAllowed,
  isOwnExtensionPageSender,
  isPageContentSender,
  isWebMcpDownloadRequest,
  type MessageSender,
  type ProtocolSendResponse,
} from "./protocol.ts";
import {
  emitDownloaded,
  getUntrustedValidationRejection,
  handleApplyConfig,
  handleCheckRoutes,
  handleDownloadMessage,
  handleGetConfig,
  handleGetGrammars,
  handleGetKeywords,
  handleGetSchema,
  handlePing,
  handleValidate,
  sourcePanelCopies,
} from "./handlers.ts";
import { handleOpenPickerMessage, handlePickerModel, handlePickerSave } from "./picker.ts";
import {
  handleAutoDownloadLimitReached,
  handleAutoDownloadSource,
  handleScriptMediaAutoReplay,
} from "./auto-download.ts";
import { handleBlobDownload } from "./blob-download.ts";
import { relayFrameSources, requestFrameSources } from "../frame-sources.ts";

type Handler<M extends InternalMessage> = (
  request: M,
  sender: MessageSender,
  sendResponse: ProtocolSendResponse<M>,
) => void | Promise<void>;

type HandlerTable<M extends InternalMessage> = {
  [T in M["type"]]: Handler<Extract<M, { type: T }>>;
};

const internalHandlers = {
  [MESSAGE_TYPES.WAKE_WARM]: (_request, _sender, sendResponse) => {
    // Sent by content scripts on combo keydown purely to wake the MV3 worker.
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.AUTOMATIC_PREVIEW]: handleAutomaticPreview,
  [MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE]: handleAutoDownloadSource,
  [MESSAGE_TYPES.AUTO_DOWNLOAD_LIMIT_REACHED]: handleAutoDownloadLimitReached,
  [MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY]: handleScriptMediaAutoReplay,
  [MESSAGE_TYPES.BLOB_DOWNLOAD]: handleBlobDownload,
  [MESSAGE_TYPES.SOURCE_PANEL_READY]: async (_request, sender, sendResponse) => {
    if (sender.tab?.id != null) await syncSourcePanelToTab(sender.tab.id);
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.SOURCE_PANEL_STATE]: async (request, sender, sendResponse) => {
    const open = Boolean(request.body?.open);
    await setSourcePanelOpenState(open);
    // When the panel opens, hand it whatever script-loaded media the collector
    // already observed for this page before the panel existed.
    if (open && sender.tab?.id != null) pushBufferedScriptMedia(sender.tab.id, sender.documentId);
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.SOURCE_PANEL_COPY]: (_request, _sender, sendResponse) => {
    const locale = typeof options.uiLocale === "string" ? options.uiLocale : "";
    let copy = sourcePanelCopies.get(locale);
    if (!copy) {
      copy = createSourcePanelCopy(getMessage);
      sourcePanelCopies.set(locale, copy);
    }
    sendResponse({
      type: MESSAGE_TYPES.SOURCE_PANEL_COPY,
      body: copy,
    });
  },
  [MESSAGE_TYPES.CREATE_SOURCE_RULE]: async (request, sender, sendResponse) => {
    const pageUrl = sender.tab?.url;
    const draft = pageUrl
      ? createSourceRuleDraft(pageUrl, request.body.sourceUrl, request.body.sourceKind)
      : null;
    if (!draft || sender.tab?.incognito === true) {
      sendResponse({
        type: MESSAGE_TYPES.CREATE_SOURCE_RULE,
        body: {
          status: MESSAGE_TYPES.ERROR,
          error: API_ERRORS.BAD_REQUEST,
          message: "An automatic rule cannot be created for this source",
        },
      });
      return;
    }
    const storage = webExtensionApi.storage.session ?? webExtensionApi.storage.local;
    await storage.set({ [SOURCE_RULE_DRAFT_SESSION_KEY]: { rule: draft } });
    await webExtensionApi.runtime.openOptionsPage();
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.PICKER_MODEL]: handlePickerModel,
  [MESSAGE_TYPES.PICKER_SAVE]: handlePickerSave,
  [MESSAGE_TYPES.OPEN_PICKER]: (request, sender, sendResponse) =>
    handleOpenPickerMessage(request, sender, sendResponse),
  [MESSAGE_TYPES.FRAME_SOURCES_REQUEST]: async (request, sender, sendResponse) => {
    await requestFrameSources(request.body, sender);
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.FRAME_SOURCES]: async (request, sender, sendResponse) => {
    await relayFrameSources(request.body, sender);
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.DIAGNOSTICS_GET]: async (_request, _sender, sendResponse) => {
    sendResponse({
      type: MESSAGE_TYPES.DIAGNOSTICS_GET,
      body: await getDiagnosticSnapshot(),
    });
  },
  [MESSAGE_TYPES.DIAGNOSTICS_CLEAR_FAILURES]: async (_request, _sender, sendResponse) => {
    await clearLog();
    await recordDiagnosticLifecycle("failures_cleared");
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.HISTORY_GET]: async (_request, _sender, sendResponse) => {
    sendResponse({
      type: MESSAGE_TYPES.HISTORY_GET,
      body: { entries: await getHistoryEntries() },
    });
  },
  [MESSAGE_TYPES.HISTORY_CLEAR]: async (_request, _sender, sendResponse) => {
    await clearHistory();
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.HISTORY_CANCEL]: async (request, _sender, sendResponse) => {
    const { historyId } = request.body;
    const active = getActiveTransfer(historyId);
    let canceled = cancelActiveTransfer(historyId);
    if (active?.requestId && OffscreenClient.canUse()) {
      await OffscreenClient.cancel(active.requestId).catch(() => {});
    }
    const entry = historyId
      ? (await getHistoryEntries(historyId)).find((candidate) => candidate.id === historyId)
      : undefined;
    // A stored id outlives the session that issued it, and Firefox reassigns
    // download ids per session, so a row a restart left pending can name a
    // download the user started later — cancelling on the bare id would abort
    // it and then record USER_CANCELED against this entry for it. Prove the id
    // still names this entry's download first: the same search-first check undo
    // and reroute already make before they act. An in-memory transfer's id
    // needs no proof, because that map dies with the worker and so can only
    // hold ids this session issued.
    const storedDownloadId = entry?.downloadId;
    const verifiedStoredId =
      storedDownloadId != null &&
      (await findVerifiedDownload(storedDownloadId, {
        startTime: entry?.downloadStartTime,
        url: entry?.url,
        filename: entry?.finalFullPath,
      }))
        ? storedDownloadId
        : undefined;
    const downloadId = verifiedStoredId ?? active?.downloadId;
    let shouldRecordCanceled = canceled && downloadId == null;
    if (downloadId != null) {
      try {
        await webExtensionApi.downloads.cancel(downloadId);
        canceled = true;
        const [item] = await webExtensionApi.downloads.search({ id: downloadId });
        // cancel() also resolves for complete, already-failed, or vanished
        // items. Only USER_CANCELED proves this request stopped a persisted
        // browser transfer; an active in-memory transfer separately proves
        // its preparation controller was aborted.
        shouldRecordCanceled =
          (item?.state === "interrupted" && item.error === "USER_CANCELED") ||
          Boolean(active && item?.state !== "complete" && item?.state !== "interrupted");
      } catch {
        // The browser may have completed between the History poll and click.
      }
    }
    if (shouldRecordCanceled) {
      await setHistoryStatus(historyId, "USER_CANCELED", downloadId);
    }
    sendResponse({ type: MESSAGE_TYPES.HISTORY_CANCEL, body: { canceled } });
  },
  [MESSAGE_TYPES.HISTORY_REPEAT]: async ({ body }, sender, sendResponse) => {
    const respond = (started: boolean) =>
      sendResponse({ type: MESSAGE_TYPES.HISTORY_REPEAT, body: { started } });
    if (!isOwnExtensionPageSender(sender)) return respond(false);
    const entry = (await getHistoryEntries(body.historyId)).find(
      (row) => row.id === body.historyId,
    );
    if (!entry || (entry.status || "complete") !== "complete") return respond(false);
    const url = historySourceUrl(entry);
    if (!isHttpDownloadUrl(url)) return respond(false);
    // The user chose this exact address. Never apply a second fetch rewrite
    // or register a move that could remove the original.
    const result = await launchDownload({
      path: new Path("."),
      scratch: { repeatsSavedSource: true },
      info: {
        url,
        selectedUrl: url,
        sourceUrl: url,
        context: DOWNLOAD_TYPES.LINK,
        now: new Date(),
        currentTab: { incognito: entry.private === true || sender.tab?.incognito === true },
        routingDisabled: true,
        forcePrompt: true,
      },
    });
    respond(result.status === "started");
  },
  [MESSAGE_TYPES.HISTORY_UNDO]: async (request, _sender, sendResponse) => {
    const { historyId } = request.body;
    const entry = (await getHistoryEntries(historyId)).find(
      (candidate) => candidate.id === historyId,
    );
    const downloadId = entry?.downloadId;
    if (entry === undefined || downloadId == null) {
      // Stale UI: the entry vanished or predates download-id tracking.
      sendResponse({
        type: MESSAGE_TYPES.HISTORY_UNDO,
        body: { undone: false, fileMissing: false },
      });
      return;
    }
    const result = await undoDownloadAndMark(
      downloadId,
      { startTime: entry.downloadStartTime, url: entry.url, filename: entry.finalFullPath },
      () => setHistoryStatus(historyId, "undone", downloadId),
    );
    sendResponse({ type: MESSAGE_TYPES.HISTORY_UNDO, body: result });
  },
  [MESSAGE_TYPES.HISTORY_REROUTE]: async (request, _sender, sendResponse) => {
    const { historyId, destination } = request.body;
    const refuse = () =>
      sendResponse({
        type: MESSAGE_TYPES.HISTORY_REROUTE,
        body: { rerouted: false, oldRemoved: false },
      });
    const entry = (await getHistoryEntries(historyId)).find(
      (candidate) => candidate.id === historyId,
    );
    if (entry === undefined || !isReroutableHistoryEntry(entry)) {
      refuse();
      return;
    }
    const downloadId = entry.downloadId;
    const sourceUrl = historySourceUrl(entry);
    const info = historyEntryInfo(entry);
    const expected = {
      startTime: entry.downloadStartTime,
      url: entry.url || sourceUrl,
      filename: entry.finalFullPath,
    };
    // Verify the original BEFORE issuing the replacement: an unverifiable row
    // (reused Firefox id, cleared shelf) must refuse outright, or the reroute
    // would create a duplicate file it can never clean up.
    const verifiedOriginal = await findVerifiedDownload(downloadId, expected);
    if (verifiedOriginal === null) {
      refuse();
      return;
    }
    const recordedVariables = entry.variables ?? {};
    const suggestedFilename =
      typeof recordedVariables.suggestedfilename === "string"
        ? recordedVariables.suggestedfilename
        : undefined;
    const recordedTab =
      typeof recordedVariables.pagetitle === "string" || info.pageUrl
        ? { title: recordedVariables.pagetitle, url: info.pageUrl }
        : null;
    const rerouteState: DownloadPipelineState = {
      // The chosen directory is the menu selection; routing rules still run,
      // exactly as they would for a menu click on that directory.
      path: new Path(destination),
      // The entry being moved is itself the completed save of this address.
      scratch: { repeatsSavedSource: true },
      info: {
        url: sourceUrl,
        selectedUrl: sourceUrl,
        sourceUrl: info.sourceUrl,
        pageUrl: info.pageUrl,
        suggestedFilename,
        linkText:
          typeof recordedVariables.linktext === "string" ? recordedVariables.linktext : undefined,
        linkTitle:
          typeof recordedVariables.linktitle === "string" ? recordedVariables.linktitle : undefined,
        linkDownload:
          typeof recordedVariables.linkdownload === "string"
            ? recordedVariables.linkdownload
            : undefined,
        altText:
          typeof recordedVariables.alttext === "string" ? recordedVariables.alttext : undefined,
        // Restore whatever matcher evidence the entry actually recorded so a
        // rule keyed on frameurl/referrerurl/mediatype/mime/sourcekind routes
        // the moved copy the same way it routed the original — only recorded
        // evidence is restored, never fabricated for a field the entry lacks.
        frameUrl:
          typeof recordedVariables.frameurl === "string" ? recordedVariables.frameurl : undefined,
        referrerUrl:
          typeof recordedVariables.referrerurl === "string"
            ? recordedVariables.referrerurl
            : undefined,
        mediaType:
          typeof recordedVariables.mediatype === "string" ? recordedVariables.mediatype : undefined,
        sourceKind: isPageSourceKind(recordedVariables.sourcekind)
          ? recordedVariables.sourcekind
          : undefined,
        mime: typeof recordedVariables.mime === "string" ? recordedVariables.mime : undefined,
        selectionText:
          typeof recordedVariables.selection === "string" ? recordedVariables.selection : undefined,
        comment:
          typeof recordedVariables.comment === "string" ? recordedVariables.comment : undefined,
        menuIndex:
          typeof recordedVariables.menuindex === "string" ? recordedVariables.menuindex : undefined,
        menuItemId: entry.menu?.id,
        menuItemTitle: entry.menu?.title,
        menuItemPath: destination,
        currentTab: entry.private ? { ...recordedTab, incognito: true } : recordedTab,
        now: new Date(),
        context: info.context || recordedVariables.context || DOWNLOAD_TYPES.CLICK,
        gesture: isClickGesture(recordedVariables.gesture) ? recordedVariables.gesture : undefined,
        clickKeys: normalizeClickKeys(recordedVariables.keys),
        // A reroute re-issues an existing save; announcing it through the
        // webhook again would double-report the same content.
        webhookEligible: false,
      },
    };
    const replacement = await launchDownload(rerouteState);
    // Remove the original only after the replacement is underway: a refused
    // or failed re-download must leave the only copy untouched.
    if (replacement.status !== "started") {
      refuse();
      return;
    }
    const scratchEntryId = rerouteState.scratch.historyEntryId;
    const newHistoryId = typeof scratchEntryId === "string" ? scratchEntryId : undefined;
    let moveRegistered: boolean | undefined;
    try {
      moveRegistered = await registerPendingHistoryMove(replacement.downloadId, {
        historyId,
        downloadId,
        startTime: entry.downloadStartTime || verifiedOriginal.startTime,
        filename: entry.finalFullPath || verifiedOriginal.filename,
      });
    } catch (error) {
      // The replacement already exists, so reporting failure could make a
      // second click create another copy. Without durable recovery intent the
      // only honest transaction is to keep the original and retire the move.
      await abandonPendingHistoryMove(replacement.downloadId);
      await addLogEntry("history move recovery unavailable", String(error), {
        privateContext: entry.private === true,
      });
      sendResponse({
        type: MESSAGE_TYPES.HISTORY_REROUTE,
        body: {
          rerouted: true,
          oldRemoved: false,
          ...(newHistoryId ? { newHistoryId } : {}),
        },
      });
      return;
    }
    if (moveRegistered === false) {
      await abandonPendingHistoryMove(replacement.downloadId);
      sendResponse({
        type: MESSAGE_TYPES.HISTORY_REROUTE,
        body: { rerouted: true, oldRemoved: false },
      });
      return;
    }

    // Close the fast-completion race: the terminal event may have fired before
    // the pending intent was persisted. Ordinary in-progress replacements are
    // completed by the top-level onChanged listener, which survives wakeups.
    let replacementState: string | undefined;
    try {
      const [item] = await webExtensionApi.downloads.search({ id: replacement.downloadId });
      replacementState = item?.state;
    } catch {
      // The completion listener remains authoritative when search is briefly
      // unavailable; retaining the original is always the safe fallback.
    }
    if (replacementState === "complete") {
      let completedMove;
      try {
        completedMove = await completePendingHistoryMove(replacement.downloadId);
      } catch (error) {
        // The replacement is already accepted and the pending intent is
        // durable. Reporting failure would invite a second click and another
        // replacement; recovery can safely finish the same move later.
        await addLogEntry("history move completion deferred", String(error), {
          privateContext: entry.private === true,
        });
        sendResponse({
          type: MESSAGE_TYPES.HISTORY_REROUTE,
          body: {
            rerouted: true,
            oldRemoved: false,
            pending: true,
            ...(newHistoryId ? { newHistoryId } : {}),
          },
        });
        return;
      }
      sendResponse({
        type: MESSAGE_TYPES.HISTORY_REROUTE,
        body: {
          rerouted: true,
          oldRemoved: completedMove.oldRemoved,
          ...(completedMove.handled ? {} : { pending: true }),
          ...(completedMove.newHistoryId ? { newHistoryId: completedMove.newHistoryId } : {}),
        },
      });
      return;
    }
    if (replacementState === "interrupted") {
      await abandonPendingHistoryMove(replacement.downloadId);
      refuse();
      return;
    }
    sendResponse({
      type: MESSAGE_TYPES.HISTORY_REROUTE,
      body: {
        rerouted: true,
        oldRemoved: false,
        pending: true,
        ...(newHistoryId ? { newHistoryId } : {}),
      },
    });
  },
  [MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTIONS_GET]: async (_request, _sender, sendResponse) => {
    sendResponse({
      type: MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTIONS_GET,
      body: { rejections: await ExternalDownloadRejections.get() },
    });
  },
  [MESSAGE_TYPES.EXTERNAL_DOWNLOAD_REJECTION_CLEAR]: async (request, _sender, sendResponse) => {
    await ExternalDownloadRejections.clear(request.body.senderId);
    sendResponse({ type: MESSAGE_TYPES.OK });
  },
  [MESSAGE_TYPES.OPTIONS_LOADED]: async (_request, _sender, sendResponse) => {
    const generation = await backgroundRuntime.reset();
    // Restore defaults removes stored keys from the options page and then
    // sends this. Open tabs learn of content options only by a push, so
    // without one they keep the old click-to-save and picker gestures, panel,
    // and rules until reloaded. Push the whole content snapshot, and give back
    // the optional webRequest permission if its toggle is now off: the reset
    // fires no checkbox change event, the only other place that removes it.
    // The refresh then detaches the listener from the permission's real state.
    await broadcastContentSnapshot();
    await releaseScriptMediaPermissionWhenOff();
    await refreshScriptMediaCollectorPermission();
    sendResponse({
      type: MESSAGE_TYPES.OK,
      body: { instanceId: backgroundRuntime.instanceId, generation },
    });
  },
  [MESSAGE_TYPES.OPTIONS]: (_request, _sender, sendResponse) => {
    sendResponse({ type: MESSAGE_TYPES.OPTIONS, body: options });
  },
  [MESSAGE_TYPES.OPTIONS_SCHEMA]: (_request, _sender, sendResponse) => {
    sendResponse({
      type: MESSAGE_TYPES.OPTIONS_SCHEMA,
      body: {
        keys: OptionsManagement.OPTION_KEYS.map(({ name, type, default: defaultValue }) => ({
          name,
          type,
          default: defaultValue,
        })),
        types: OptionsManagement.OPTION_TYPES,
      },
    });
  },
  [MESSAGE_TYPES.GET_KEYWORDS]: handleGetKeywords,
  [MESSAGE_TYPES.GET_GRAMMARS]: handleGetGrammars,
  [MESSAGE_TYPES.PREVIEW_MENUS]: (request, _sender, sendResponse) => {
    const pathsArray = splitLines(request.body?.paths || "");
    sendResponse({ type: MESSAGE_TYPES.MENU_PREVIEW, body: buildTree(pathsArray) });
  },
  [MESSAGE_TYPES.CHECK_ROUTES]: (request, _sender, sendResponse) =>
    handleCheckRoutes(request, sendResponse),
  [MESSAGE_TYPES.PING]: handlePing,
  [MESSAGE_TYPES.GET_SCHEMA]: handleGetSchema,
  [MESSAGE_TYPES.GET_CONFIG]: handleGetConfig,
  [MESSAGE_TYPES.VALIDATE]: handleValidate,
  [MESSAGE_TYPES.APPLY_CONFIG]: handleApplyConfig,
  [MESSAGE_TYPES.DOWNLOAD]: (request, sender, sendResponse) =>
    handleDownloadMessage(
      request,
      sender,
      sendResponse,
      isPageContentSender(sender, request.body?.info?.pageUrl),
    ),
} satisfies HandlerTable<InternalMessage>;

// An extension the user has not allowed gets a typed refusal, and the user gets
// one place to see who asked. Rejected private-window activity is never
// persisted or surfaced in a system notification; it remains visible only to
// the calling extension.
const recordUnallowedCaller = async (
  sender: MessageSender,
  body: Parameters<typeof ExternalDownloadRejections.record>[1] | undefined,
): Promise<void> => {
  if (sender.id && sender.tab?.incognito !== true) {
    await Promise.allSettled([
      ExternalDownloadRejections.record(sender.id, body || {}),
      reportExternalDownloadRejection(sender.id),
    ]);
  }
};

const unauthorized = (message: string, version: number | undefined) => ({
  status: MESSAGE_TYPES.ERROR,
  error: API_ERRORS.UNAUTHORIZED,
  message,
  version: version || API_VERSION,
});

const externalHandlers = {
  [MESSAGE_TYPES.PING]: handlePing,
  [MESSAGE_TYPES.GET_SCHEMA]: handleGetSchema,
  [MESSAGE_TYPES.GET_KEYWORDS]: handleGetKeywords,
  [MESSAGE_TYPES.GET_GRAMMARS]: handleGetGrammars,
  [MESSAGE_TYPES.VALIDATE]: (request, sender, sendResponse) =>
    handleValidate(request, sender, sendResponse, true),
  [MESSAGE_TYPES.DOWNLOAD]: (request, sender, sendResponse) => {
    if (!isExternalDownloadAllowed(sender)) {
      return recordUnallowedCaller(sender, request.body).then(() =>
        sendResponse({
          type: MESSAGE_TYPES.DOWNLOAD,
          body: unauthorized(
            "Allow this extension ID in Save In before requesting downloads",
            request.body?.version,
          ),
        }),
      );
    }
    return handleDownloadMessage(request, sender, sendResponse, false, true);
  },
  // The same grant as DOWNLOAD: a picker is one confirmation away from a save.
  [MESSAGE_TYPES.OPEN_PICKER]: (request, sender, sendResponse) => {
    if (!isExternalDownloadAllowed(sender)) {
      return recordUnallowedCaller(sender, request.body).then(() =>
        sendResponse({
          type: MESSAGE_TYPES.OPEN_PICKER,
          body: unauthorized(
            "Allow this extension ID in Save In before opening the picker",
            request.body?.version,
          ),
        }),
      );
    }
    return handleOpenPickerMessage(request, sender, sendResponse, true);
  },
} satisfies HandlerTable<ExternalMessage>;

const READY_MESSAGE_TYPES = new Set<InternalMessage["type"]>([
  MESSAGE_TYPES.OPTIONS,
  MESSAGE_TYPES.SOURCE_PANEL_COPY,
  MESSAGE_TYPES.CHECK_ROUTES,
  MESSAGE_TYPES.DOWNLOAD,
  MESSAGE_TYPES.AUTOMATIC_PREVIEW,
  MESSAGE_TYPES.AUTO_DOWNLOAD_SOURCE,
  // Its gate reads the automatic-save toggles, which are still the seeded
  // "off" defaults until init: an ungated replay answers "nothing buffered".
  MESSAGE_TYPES.SCRIPT_MEDIA_AUTO_REPLAY,
  MESSAGE_TYPES.BLOB_DOWNLOAD,
  MESSAGE_TYPES.CREATE_SOURCE_RULE,
  // The picker lists and saves through the menu state init builds.
  MESSAGE_TYPES.PICKER_MODEL,
  MESSAGE_TYPES.PICKER_SAVE,
  MESSAGE_TYPES.OPEN_PICKER,
  // A move re-downloads through the routing rules and then deletes the
  // original, so an ungated handler on a failed init would route with seeded
  // defaults (no filenamePatterns, uniquify) and still destroy the only copy.
  MESSAGE_TYPES.HISTORY_REPEAT,
  MESSAGE_TYPES.HISTORY_REROUTE,
]);

const dispatchMessage = <M extends InternalMessage>(
  request: M,
  sender: MessageSender,
  sendResponse: ProtocolSendResponse<M>,
  handlers: HandlerTable<M>,
  // The external table answers versioned API callers (and WebMCP's validation),
  // whose every response names the API version, failures included.
  version?: number,
): true | void => {
  // The table is exhaustive for M, so this lookup is safe even though TS cannot
  // preserve the correlation between a union's discriminator and mapped value.
  const handler = Reflect.get(handlers, request.type) as unknown as Handler<M>;
  const reportFailure = (error: unknown) => {
    void addLogEntry(
      "message handler failed",
      {
        type: request.type,
        error: error instanceof Error ? error.message : String(error),
      },
      { privateContext: sender.tab?.incognito === true },
    );
  };
  if (READY_MESSAGE_TYPES.has(request.type) && backgroundRuntime.ready) {
    const task = backgroundRuntime.ready
      .then(() => handler(request, sender, sendResponse))
      .then(() => undefined);
    return respondAsync(request.type, task, sendResponse, reportFailure, version);
  }
  const result = handler(request, sender, sendResponse);
  if (result instanceof Promise) {
    return respondAsync(request.type, result, sendResponse, reportFailure, version);
  }
};

const webMcpSourceRejection = (version: number | undefined) => ({
  type: MESSAGE_TYPES.DOWNLOAD,
  body: {
    status: MESSAGE_TYPES.ERROR,
    error: API_ERRORS.BAD_REQUEST,
    message: "'source' is reserved for Save In's own pages",
    version: version || API_VERSION,
  },
});

// MV3: entry.background calls this synchronously at startup so a worker woken BY
// an incoming message still has the handlers attached.
export const registerMessaging = () => {
  configureDownloadEvents({ downloaded: emitDownloaded });
  webExtensionApi.runtime.onMessageExternal.addListener((rawRequest, sender, sendResponse) => {
    if (!isExternalMessage(rawRequest)) {
      const type = getMessageType(rawRequest);
      // Unknown external message types get a protocol-level error; malformed
      // values without a type cannot be correlated with a response.
      if (type) {
        sendResponse({
          type,
          body: {
            status: MESSAGE_TYPES.ERROR,
            error: EXTERNAL_MESSAGE_TYPES.has(type)
              ? API_ERRORS.BAD_REQUEST
              : API_ERRORS.UNKNOWN_TYPE,
            version: API_VERSION,
          },
        });
      }
      return;
    }
    // The WebMCP marker withdraws the sender tab, and with it an external
    // caller's private marker. It belongs to Save In's own options page only.
    if (rawRequest.type === MESSAGE_TYPES.DOWNLOAD && isWebMcpDownloadRequest(rawRequest.body)) {
      sendResponse(webMcpSourceRejection(rawRequest.body.version));
      return;
    }
    if (rawRequest.type === MESSAGE_TYPES.VALIDATE) {
      const rejection = getUntrustedValidationRejection(rawRequest, sender);
      if (rejection) {
        sendResponse({
          type: MESSAGE_TYPES.VALIDATE,
          body: { ...rejection, version: API_VERSION },
        });
        return;
      }
    }
    return dispatchMessage(rawRequest, sender, sendResponse, externalHandlers, API_VERSION);
  });

  webExtensionApi.runtime.onMessage.addListener((rawRequest, sender, sendResponse) => {
    if (!isInternalMessage(rawRequest)) {
      return;
    }
    // Content scripts share this listener and sender.id; only the browser-set
    // page URL proves the request came from Save In's own options page.
    if (
      rawRequest.type === MESSAGE_TYPES.DOWNLOAD &&
      isWebMcpDownloadRequest(rawRequest.body) &&
      !isOwnExtensionPageSender(sender)
    ) {
      sendResponse(webMcpSourceRejection(rawRequest.body.version));
      return;
    }
    if (
      rawRequest.type === MESSAGE_TYPES.VALIDATE &&
      rawRequest.body?.validationSource === "webmcp"
    ) {
      const rejection = getUntrustedValidationRejection(rawRequest, sender);
      if (rejection) {
        sendResponse({ type: MESSAGE_TYPES.VALIDATE, body: rejection });
        return;
      }
      return dispatchMessage(rawRequest, sender, sendResponse, externalHandlers, API_VERSION);
    }
    return dispatchMessage(rawRequest, sender, sendResponse, internalHandlers);
  });
};

// Re-exported test surface: registerMessaging is the composition entry point,
// but unit tests exercise a handful of handlers directly (see
// test/background/messaging/) instead of only through the dispatch tables.
export {
  emitDownloaded,
  handleDownloadMessage,
  handlePing,
  resetMessagingTransientState,
} from "./handlers.ts";
export { isValidDownloadUrl } from "./protocol.ts";
