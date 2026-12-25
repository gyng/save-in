import { webExtensionApi } from "../platform/web-extension-api.ts";
import { getMessage } from "../platform/localization.ts";

import { getDownload, mergeDownload } from "./download-state.ts";
import { backfillDownloadStartTime } from "./undo-download.ts";
import type { DownloadRecordUpdate } from "./download-state.ts";
import { downloadsState, sessionWriteState } from "./download-state-instances.ts";
import { CONFLICT_ACTION, DOWNLOAD_TYPES } from "../shared/constants.ts";
import { normalizeSessionCounter, updateSession } from "../shared/session-state.ts";
import { getDownloadHeaders, getFetchReferer } from "./headers.ts";
import {
  cancelExpectedDownload,
  createExtensionNotification,
  EXTENSION_NOTIFICATION_STREAMS,
  expectDownload,
  reportDownloadFailure,
} from "./notification.ts";
import { options, shouldPersistActivity } from "../config/options-data.ts";
import { downloadPorts } from "./ports.ts";
import { WEB_EXTENSION_CAPABILITIES } from "../platform/chrome-detector.ts";
import { fetchUrlForDownload } from "./content-fetch.ts";
import { OffscreenClient } from "../platform/offscreen-client.ts";
import {
  DEFERRED_ROUTES_SESSION_KEY,
  FINAL_FILENAMES_SESSION_KEY,
  PENDING_DOWNLOADS_SESSION_KEY,
} from "../shared/storage-keys.ts";
import { emitDownloaded } from "./download-events.ts";
import { extensionSessionStorage } from "../platform/storage-areas.ts";
import type {
  AcquiredDownload,
  DownloadPipelineState,
  DownloadPlan,
  DownloadExecutionResult,
  DownloadLaunchResult,
} from "./download-types.ts";
import { downloadRuntime } from "./download-runtime-instance.ts";
import { preparePageBlob } from "./page-blob.ts";
import { createDownloadPlan, resolveDownloadPlan } from "./download-plan.ts";
import {
  convertAcquiredImage,
  mayFetchToConvert,
  plannedImageConversion,
} from "./image-conversion.ts";
import { beginAnonymousPrivateDownloadGuard } from "./private-download-guard.ts";
import { ensureHistoryEntry } from "./history-entry.ts";
import { historyDisplayUrl, isDataUrl, truncateDataUrlForDisplay } from "../shared/data-url.ts";
import {
  addDownloadLog,
  isHttpDownloadUrl,
  isPrivateDownloadState,
  isRoutingAccepted,
  isSourceSidecar,
  releaseUnusedContent,
  requireDownloadUrl,
  throwIfAborted,
} from "./download-pipeline-state.ts";
import {
  createDeferredRouteRecovery,
  enqueueFilename,
  enqueueDeferredRoute,
  removeDeferredRoute,
  removeFilename,
  type FinalFilenameMap,
} from "./filename-listener.ts";
import { resolveFirefoxDownloadContext } from "./auth-context.ts";
import {
  finishActiveTransfer,
  holdTransferKeepalive,
  isSupersededTransfer,
  registerActiveTransfer,
  releaseTransferKeepalive,
  updateActiveTransfer,
} from "./active-transfers.ts";
import { deliverSaveWebhook, webhookRecordFields } from "./webhook-delivery.ts";
import {
  beginConflictCheck,
  discardConflictingDownload,
  findNameConflict,
  nativeConflictAction,
  plannedConflictResolution,
} from "./conflict-resolution.ts";
import { isTopOfDownloads } from "./conflict-resolution-model.ts";
import { proposedFilename } from "./browser-downloads.ts";
import { notifyExclusiveRouteMiss, notifyRouteExclusion } from "./route-outcome-notification.ts";
import { notifySavedSourceSkipped } from "./saved-source.ts";
import {
  discardRoutingResolution,
  prepareRoutingResolution,
  waitForRoutingResolution,
} from "./routing-resolution.ts";

const logPort = downloadPorts.log;
const historyPort = downloadPorts.history;
const backgroundRuntime = downloadPorts.runtime;

const RETAINED_DOWNLOAD_STRING_LIMIT = 8_192;

const compactRetainedString = (value: string): string => {
  if (isDataUrl(value)) return truncateDataUrlForDisplay(value);
  return value.length > RETAINED_DOWNLOAD_STRING_LIMIT
    ? `${value.slice(0, RETAINED_DOWNLOAD_STRING_LIMIT)}…`
    : value;
};

// The latest-download preview and click-to-save fallback need values, not the
// live pipeline object. Snapshotting breaks references to promises, abort
// controllers, callbacks, and selector attestations; string caps keep one
// page-controlled selection or URL from becoming permanent background RSS.
const retainedDownloadSnapshot = (state: DownloadPipelineState): DownloadPipelineState => {
  const info = { ...state.info };
  delete info.headPromise;
  delete info.contentPromise;
  delete info.loadContent;
  delete info.counterPromise;
  delete info.abortSignal;
  delete info.onContentFetchStart;
  delete info.matchedCssSelectorsByOrigin;
  delete info.capturedPageText;
  for (const [key, value] of Object.entries(info)) {
    if (typeof value === "string") Reflect.set(info, key, compactRetainedString(value));
  }
  if (info.currentTab) {
    info.currentTab = { ...info.currentTab };
    if (typeof info.currentTab.title === "string") {
      info.currentTab.title = compactRetainedString(info.currentTab.title);
    }
    if (typeof info.currentTab.url === "string") {
      info.currentTab.url = compactRetainedString(info.currentTab.url);
    }
  }
  if (info.resolvedHead) {
    info.resolvedHead = {
      contentType: compactRetainedString(info.resolvedHead.contentType),
      finalUrl: compactRetainedString(info.resolvedHead.finalUrl),
      ...(info.resolvedHead.contentDisposition
        ? { contentDisposition: compactRetainedString(info.resolvedHead.contentDisposition) }
        : {}),
    };
  }
  if (info.modifiers) info.modifiers = info.modifiers.slice(0, 16);
  return {
    path: state.path,
    scratch: {},
    info,
    ...(state.route ? { route: state.route } : {}),
    ...(state.routeIsFolder !== undefined ? { routeIsFolder: state.routeIsFolder } : {}),
  };
};

// The per-download record (retry + history info) lives in DownloadState, keyed
// by downloadId, mirrored to storage.session so it survives an MV3 worker
// restart. These stay as thin seams because notification.js and the tests use
// them.
export const rememberStartedDownload = (downloadId: number, partial: DownloadRecordUpdate) =>
  mergeDownload(downloadsState, sessionWriteState, extensionSessionStorage, downloadId, partial);

export const getStartedDownload = (downloadId: number) =>
  getDownload(downloadsState, extensionSessionStorage, downloadId);

const releaseAcquiredDownload = async (acquired: AcquiredDownload): Promise<void> => {
  if (acquired.ownedObjectUrl && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(acquired.ownedObjectUrl);
  }
  if (acquired.offscreenRequestId) {
    await OffscreenClient.release(acquired.offscreenRequestId).catch(() => {});
  }
};

const recordDownloadRequest = (plan: DownloadPlan): DownloadPipelineState | undefined => {
  const { state } = plan;
  const privateContext = isPrivateDownloadState(state);
  if (shouldPersistActivity(privateContext)) {
    logPort.add("download requested", {
      url: historyDisplayUrl(state.info.url)?.slice(0, 200),
      path: plan.finalFullPath,
      route: state.route
        ? String(state.route.finalize({ finalComponentIsFilename: !state.routeIsFolder }))
        : null,
    });
  }
  if (backgroundRuntime.debug && !privateContext) {
    const dataUrl = [state.info.url, state.info.sourceUrl, state.info.selectedUrl].find(
      (value) => typeof value === "string" && isDataUrl(value),
    );
    // Debug consoles retain object graphs. Never hand a page-controlled data:
    // payload (or a path/capture derived from it) to DevTools.
    if (dataUrl) {
      console.log({ context: state.info.context, url: truncateDataUrlForDisplay(dataUrl) }); // eslint-disable-line
    } else {
      console.log(state, plan.finalFullPath); // eslint-disable-line
    }
  }

  if (shouldPersistActivity(privateContext) && !isSourceSidecar(state)) {
    emitDownloaded(state);
    const snapshot = retainedDownloadSnapshot(state);
    backgroundRuntime.lastDownloadState = snapshot;
    return snapshot;
  }
  return undefined;
};

export const acquireFetchedUrl = async (
  url: string,
  privateContext = false,
  signal?: AbortSignal,
  requestId?: string,
  referer?: string,
): Promise<AcquiredDownload> => {
  const usingOffscreen = OffscreenClient.canUse();
  try {
    const content = await fetchUrlForDownload(url, privateContext, signal, requestId, referer);
    return {
      url: content.downloadUrl,
      source: "fetched",
      ownedObjectUrl: content.ownedObjectUrl,
      offscreenRequestId: content.offscreenRequestId,
    };
  } catch (e) {
    if (signal?.aborted) throw e;
    if (privateContext) {
      logPort.add(usingOffscreen ? "offscreen fetch failed" : "fetch download failed", String(e), {
        privateContext: true,
      });
    } else
      logPort.add(usingOffscreen ? "offscreen fetch failed" : "fetch download failed", String(e));
    return { url, source: "fetch-fallback-direct" };
  }
};

export const acquireDownloadUrl = async (
  plan: DownloadPlan,
  signal?: AbortSignal,
  requestId?: string,
): Promise<AcquiredDownload> => {
  const { state } = plan;
  throwIfAborted(signal);
  if (state.info.contentPromise) {
    const content = await state.info.contentPromise;
    if (content && content.downloadUrl) {
      state.info.contentPromise = undefined;
      return {
        url: content.downloadUrl,
        source: "fetched",
        ownedObjectUrl: content.ownedObjectUrl,
        offscreenRequestId: content.offscreenRequestId,
      };
    }
    if (content?.ownedObjectUrl && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(content.ownedObjectUrl);
    }
    state.info.contentPromise = undefined;
  }
  if (state.info.loadContent) {
    const content = await state.info.loadContent(requestId ?? crypto.randomUUID(), false);
    return {
      url: content.downloadUrl,
      source: "fetched",
      ownedObjectUrl: content.ownedObjectUrl,
      offscreenRequestId: content.offscreenRequestId,
    };
  }
  const url = requireDownloadUrl(state);
  // Firefox's downloads.download rejects data: URLs — its shortcut/object-URL
  // path never hands the API a data: URL either — so convert to a blob object
  // URL first. The Firefox event page has URL.createObjectURL; Chrome's worker
  // does not and its downloads.download accepts data: directly, so Chrome keeps
  // the direct path below. The bytes are self-contained (data: fetch is local:
  // no network, referer, or DNR rule).
  if (isDataUrl(url) && typeof URL.createObjectURL === "function") {
    // A data: fetch is local and effectively instant, so it needs no abort
    // signal; cancellation is already checked before and after acquisition.
    const blob = await (await fetch(url)).blob();
    const objectUrl = URL.createObjectURL(blob);
    return { url: objectUrl, source: "direct", ownedObjectUrl: objectUrl };
  }
  // An object URL this extension generated (a shortcut or a saved selection)
  // is already local, self-contained bytes it owns — like data: above, there
  // is no network, referer or DNR rule involved. Handing it to a fetch path
  // would copy it into a second blob, download the copy, and strand the
  // original in generatedObjectUrls: unrevoked, and unreachable by the revoke
  // sites that only run on a plan failure or route miss. Taking ownership here
  // keeps every generated URL on the direct path that releases it.
  const ownedObjectUrl = downloadRuntime.generatedObjectUrls.delete(url) ? url : undefined;
  if (!ownedObjectUrl) {
    const fetchReferer = state.info.protectedFetchReferer ?? getFetchReferer(state);
    if (fetchReferer && !WEB_EXTENSION_CAPABILITIES.downloadRequestHeaders) {
      return acquireFetchedUrl(url, isPrivateDownloadState(state), signal, requestId, fetchReferer);
    }
    if (options.fetchViaFetch && !getDownloadHeaders(state))
      return acquireFetchedUrl(url, isPrivateDownloadState(state), signal, requestId);
  }
  return { url, source: "direct", ownedObjectUrl };
};

// Conversion needs the bytes, so an image the browser would have downloaded
// itself is fetched here instead. Whenever that yields nothing to convert, the
// copy is dropped and the save proceeds exactly as it would with the option
// off, server filename and browser-owned request included.
const acquireForSave = async (
  plan: DownloadPlan,
  signal: AbortSignal,
  requestId?: string,
): Promise<{ plan: DownloadPlan; acquired: AcquiredDownload }> => {
  const { state } = plan;
  // Decided first: acquisition consumes the loader and object-URL ownership
  // that tell a page's image from a file this extension generated.
  const target = await plannedImageConversion(state);
  const acquired = await acquireDownloadUrl(plan, signal, requestId);
  if (!target) return { plan, acquired };

  let candidate = acquired;
  if (!acquired.ownedObjectUrl && !acquired.offscreenRequestId) {
    if (acquired.source !== "direct" || !mayFetchToConvert(state)) {
      if (acquired.source === "fetch-fallback-direct") state.scratch.conversionFailed = true;
      return { plan, acquired };
    }
    candidate = await acquireFetchedUrl(
      requireDownloadUrl(state),
      isPrivateDownloadState(state),
      signal,
      requestId,
      state.info.protectedFetchReferer,
    );
    if (candidate.source !== "fetched") {
      state.scratch.conversionFailed = true;
      return { plan, acquired };
    }
  }
  const converted = await convertAcquiredImage(state, candidate, target);
  if (signal.aborted) {
    await releaseAcquiredDownload(
      converted && converted !== "lost" ? converted.acquired : candidate,
    );
    throwIfAborted(signal);
  }
  if (!converted || converted === "lost") {
    if (candidate !== acquired) await releaseAcquiredDownload(candidate);
    else if (converted === "lost") {
      return { plan, acquired: await acquireDownloadUrl(plan, signal, requestId) };
    }
    return { plan, acquired };
  }
  state.scratch.convertedExtension = converted.extension;
  // The new name can also settle why the plan wanted a Save As dialog, such as
  // a missing extension.
  const convertedPlan = { ...plan, ...createDownloadPlan(state) };
  const { finalFullPath } = convertedPlan;
  void historyPort
    .patch(plan.historyEntryId, { finalFullPath })
    .catch((error) => addDownloadLog(state, "converted name history failed", String(error)));
  return { plan: convertedPlan, acquired: converted.acquired };
};

// Firefox rejects downloads.download with exactly this message when the user
// closes its Save As picker (ext-downloads.js createTarget, 140 through 158).
// Chrome resolves first and reports the dismissal as a USER_CANCELED delta.
const FIREFOX_SAVE_AS_DISMISSED = "Download canceled by the user";

export const isSaveAsDialogDismissal = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  error.message === FIREFOX_SAVE_AS_DISMISSED;

export const executeBrowserDownload = async (
  plan: DownloadPlan,
  acquired: AcquiredDownload,
  signal?: AbortSignal,
): Promise<DownloadExecutionResult> => {
  const { state, finalFullPath, prompt, historyEntryId } = plan;
  const privateContext = state.info.currentTab?.incognito === true;
  // History admission is the persistence decision for this save. Keep its
  // restart state coherent if the user turns the option off while the async
  // acquisition/download handoff is already in progress.
  const persistActivity =
    shouldPersistActivity(privateContext) || typeof historyEntryId === "string";
  const pendingSourceSidecar = !prompt && !privateContext ? state.scratch.sourceSidecar : undefined;
  void historyPort
    .patch(historyEntryId, {
      mechanism: acquired.source === "fetched" ? "fetch-downloads-api" : "downloads-api",
    })
    .catch((error) =>
      addDownloadLog(state, "download mechanism history update failed", String(error)),
    );
  const filename = finalFullPath || "_";
  const headers =
    acquired.source === "direct" || acquired.source === "fetch-fallback-direct"
      ? getDownloadHeaders(state)
      : undefined;
  // Requesting the address again would put the original format under the
  // converted name.
  const allowOriginalUrlFallback =
    !headers && !state.scratch.convertedExtension && isHttpDownloadUrl(requireDownloadUrl(state));
  const deferredRouteRecovery = state.scratch.deferredRouteRequirement
    ? createDeferredRouteRecovery(state)
    : undefined;
  // data: is the payload, not a compact identifier. It already receives an
  // explicit downloads.download filename and cannot use HTTP retry, so the
  // restart filename map gains nothing by persisting it as a multi-MiB key.
  const persistFilenameKey = !isDataUrl(acquired.url);
  // Skip and Firefox's emulated Ask act on the browser's own rename, so they
  // apply only where Save In names the file itself and the user is not already
  // choosing the location in a Save As dialog.
  const conflictResolution =
    prompt || WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion
      ? null
      : plannedConflictResolution();
  throwIfAborted(signal);
  await Promise.all(
    persistActivity
      ? [
          updateSession<number>(
            sessionWriteState,
            extensionSessionStorage,
            PENDING_DOWNLOADS_SESSION_KEY,
            (n) => normalizeSessionCounter(n) + 1,
          ),
          ...(persistFilenameKey
            ? [
                updateSession<FinalFilenameMap>(
                  sessionWriteState,
                  extensionSessionStorage,
                  FINAL_FILENAMES_SESSION_KEY,
                  (m) => enqueueFilename(m, acquired.url, filename),
                ),
              ]
            : []),
          ...(deferredRouteRecovery
            ? [
                updateSession(
                  sessionWriteState,
                  extensionSessionStorage,
                  DEFERRED_ROUTES_SESSION_KEY,
                  (map) => enqueueDeferredRoute(map, acquired.url, deferredRouteRecovery),
                ),
              ]
            : []),
        ]
      : [],
  );
  const releasePrivateDownloadGuard = await beginAnonymousPrivateDownloadGuard(
    privateContext,
    persistActivity,
  );

  const conflictCheck = conflictResolution ? beginConflictCheck() : undefined;
  const webhookFields = webhookRecordFields(plan, privateContext);
  const expected = expectDownload(acquired.url, {
    url: state.info.url,
    pageUrl: state.info.pageUrl,
    filename,
    conflictAction: nativeConflictAction(),
    ...(conflictCheck ? { conflictCheck: conflictCheck.token } : {}),
    viaFetch: acquired.source === "fetched",
    retried: false,
    allowOriginalUrlFallback,
    saveAsPrompted: prompt,
    ...(plan.askAboutExistingFile ? { askAboutExistingFile: true } : {}),
    ...(historyEntryId ? { historyEntryId } : {}),
    ...(isSourceSidecar(state) ? { sourceSidecar: true } : {}),
    ...(state.scratch.conversionFailed ? { conversionFailed: true } : {}),
    ...(pendingSourceSidecar ? { pendingSourceSidecar } : {}),
    // A tiny file can complete on this record, before the full one is written.
    ...webhookFields,
    privateContext,
  });
  try {
    // Re-queue at launch, not only on a URL change: a same-URL save planned
    // later can launch first, and its filename event must not take this plan.
    if (WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion) {
      downloadRuntime.launchPendingState(state, acquired.url);
    }
    const browserFilenameResolution =
      WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion &&
      acquired.source === "direct" &&
      isHttpDownloadUrl(acquired.url);
    state.scratch.browserFilenameResolution = browserFilenameResolution;
    const downloadOptions: Parameters<typeof webExtensionApi.downloads.download>[0] = {
      url: acquired.url,
      saveAs: prompt,
      // Firefox seeds its picker with the name its conflict action resolves,
      // so uniquify would propose name(1).ext for the file Ask is about. With
      // overwrite it proposes the original name, and the picker itself asks
      // before replacing. Only this request: the record keeps the native
      // action and marks askAboutExistingFile, so a network retry, which asks
      // through Save As again, uses overwrite only behind that dialog.
      conflictAction: plan.askAboutExistingFile
        ? CONFLICT_ACTION.OVERWRITE
        : nativeConflictAction(),
    };
    // An explicit Chrome downloads.download filename suppresses the server's
    // Content-Disposition name before onDeterminingFilename can route it.
    if (!browserFilenameResolution) downloadOptions.filename = filename;
    if (headers) downloadOptions.headers = headers;
    Object.assign(downloadOptions, await resolveFirefoxDownloadContext(state.info.currentTab));
    throwIfAborted(signal);
    // prepareRoutingResolution self-gates on scratch.deferredRoutingResolution.
    // A blob/fetch acquisition's filename event re-evaluates a persisted
    // template just like a direct download's, so every acquisition kind must
    // arm the wait before downloads.download can race that event — except a
    // data: acquisition: only blob echo-back is measured (download-retry.ts),
    // and an unmatched armed wait blocks the pipeline, so the unmeasured key
    // class degrades to the unarmed race instead (same rationale as
    // persistFilenameKey above).
    if (isDataUrl(acquired.url)) discardRoutingResolution(state);
    else prepareRoutingResolution(state);
    const downloadId = await webExtensionApi.downloads.download(downloadOptions);
    cancelExpectedDownload(expected);
    if (conflictCheck && conflictResolution) {
      const log = (message: string, data?: unknown) => addDownloadLog(state, message, data);
      const renamedTo = await findNameConflict(downloadId, filename, log);
      if (renamedTo !== null && conflictResolution === "ask" && isTopOfDownloads(filename)) {
        // Keep Firefox's unique name rather than open a dialog that would
        // start in the folder used last (isTopOfDownloads).
        conflictCheck.settle(false);
        log("existing file found at the top of Downloads; kept the unique name");
        notifyConflictRenamed(plan, filename, renamedTo);
      } else if (renamedTo !== null) {
        await discardConflictingDownload(
          downloadId,
          { action: conflictResolution, ...(historyEntryId ? { historyEntryId } : {}) },
          log,
        );
        conflictCheck.settle(true);
        log(
          conflictResolution === "ask"
            ? "existing file found; asking where to save"
            : "existing file found; save skipped",
        );
        if (conflictResolution === "ask") {
          // Same acquisition, History row and routing; the dialog replaces the
          // check, so the replacement cannot be renamed and asked about again.
          return await executeBrowserDownload(
            { ...plan, prompt: true, askAboutExistingFile: true },
            acquired,
            signal,
          );
        }
        await releaseAcquiredDownload(acquired);
        await historyPort
          .setStatus(historyEntryId, "CONFLICT_SKIPPED")
          .catch((error) => log("existing-file skip history failed", String(error)));
        notifyConflictSkipped(plan, filename);
        return { status: "skipped" };
      } else conflictCheck.settle(false);
    }
    if (acquired.ownedObjectUrl) {
      downloadRuntime.ownedObjectUrls.set(downloadId, acquired.ownedObjectUrl);
    }
    const browserFilename = downloadRuntime.finalFilenamesByDownloadId.get(downloadId);
    downloadRuntime.finalFilenamesByDownloadId.delete(downloadId);
    try {
      await rememberStartedDownload(downloadId, {
        url: state.info.url,
        pageUrl: state.info.pageUrl,
        filename: browserFilename || filename,
        conflictAction: nativeConflictAction(),
        viaFetch: acquired.source === "fetched",
        retried: false,
        allowOriginalUrlFallback,
        saveAsPrompted: prompt,
        ...(plan.askAboutExistingFile ? { askAboutExistingFile: true } : {}),
        ...(acquired.offscreenRequestId ? { offscreenRequestId: acquired.offscreenRequestId } : {}),
        ...(historyEntryId ? { historyEntryId } : {}),
        ...(isSourceSidecar(state) ? { sourceSidecar: true } : {}),
        ...(state.scratch.conversionFailed ? { conversionFailed: true } : {}),
        ...(pendingSourceSidecar ? { pendingSourceSidecar } : {}),
        // Answered here, where the tab and the save command are still in reach.
        // The completion path has neither, and must not have to guess.
        ...webhookFields,
        privateContext,
        adopted: true,
      });
    } catch (error) {
      // downloads.download already returned an id. Recovery persistence is
      // best-effort from here: replaying this one-shot handoff could save the
      // same item twice when storage is merely unavailable.
      addDownloadLog(state, "download recovery record failed", String(error));
    }
    if (historyEntryId) {
      try {
        updateActiveTransfer(historyEntryId, { downloadId });
        // This bind only publishes the bare id early so the options page can
        // poll progress; onDownloadCreated supplies the item's startTime from
        // the event payload, and a same-id bind without a time never clobbers
        // one already captured. The event path can lose its race against
        // cancelExpectedDownload, so the anchor is backfilled off the hot path.
        await historyPort.setDownloadId(historyEntryId, downloadId);
      } catch (error) {
        addDownloadLog(state, "download history binding failed", String(error));
      }
      backfillDownloadStartTime(historyEntryId, downloadId, historyPort.anchorStartTime);
    }
    // A retry that takes over this row after a fast failure supersedes the
    // controller while this bookkeeping is still running (measured on Firefox,
    // where a refused connection fails at once). The download started and its
    // failure is already recorded; only the user's own cancel undoes it.
    if (signal?.aborted && !isSupersededTransfer(signal)) {
      await webExtensionApi.downloads.cancel(downloadId).catch(() => {});
      // A canceled download may never fire its filename event; a state left
      // queued would consume the NEXT same-URL save's event and strand that
      // save's armed wait behind a suggestion meant for this one.
      downloadRuntime.forgetPendingState(state);
      await historyPort
        .setStatus(historyEntryId, "USER_CANCELED", downloadId)
        .catch((error) =>
          addDownloadLog(state, "download cancellation history failed", String(error)),
        );
      return { status: "skipped" };
    }
    return { status: "started", downloadId };
  } catch (e) {
    // The failed call fires no filename event, so leave the launch queue now:
    // a same-URL save launching during the fetch fallback would otherwise queue
    // behind this state and take its name. The fallback re-launches it under
    // its acquired URL; every other branch below ends the pipeline.
    downloadRuntime.forgetPendingState(state);
    // Void the failed attempt's armed wait — its filename event will never
    // fire — but remember the flag: the fallback recursion below must re-arm,
    // or its own filename event races the post-start effects again.
    const rearmRoutingResolution = state.scratch.deferredRoutingResolution === true;
    discardRoutingResolution(state);
    cancelExpectedDownload(expected);
    await releaseAcquiredDownload(acquired);
    if (signal?.aborted) {
      await historyPort.setStatus(historyEntryId, "USER_CANCELED");
      return { status: "skipped" };
    }
    if (prompt && isSaveAsDialogDismissal(e)) {
      // The user's answer, not an API failure: fetching the file to ask again
      // would reopen the dialog they just closed and then report a failure.
      addDownloadLog(state, "Save As dialog dismissed");
      await historyPort.setStatus(historyEntryId, "USER_CANCELED");
      return { status: "skipped" };
    }
    addDownloadLog(state, "downloads.download failed", String(e));
    if (
      acquired.source === "direct" &&
      allowOriginalUrlFallback &&
      options.fallbackFetch !== false
    ) {
      const fallback = await acquireFetchedUrl(requireDownloadUrl(state), privateContext, signal);
      if (rearmRoutingResolution) state.scratch.deferredRoutingResolution = true;
      return await executeBrowserDownload(plan, fallback, signal);
    } else {
      await historyPort.setStatus(historyEntryId, "DOWNLOAD_API_FAILED");
      if (!isSourceSidecar(state)) {
        const failureName = finalFullPath || truncateDataUrlForDisplay(requireDownloadUrl(state));
        if (privateContext) {
          reportDownloadFailure(failureName, String(e), { privateContext: true });
        } else reportDownloadFailure(failureName, String(e));
      }
      return { status: "failed" };
    }
  } finally {
    // Never leave this download's deltas waiting on a check that threw.
    conflictCheck?.settle(false);
    const cleanupResults = await Promise.allSettled([
      ...(persistActivity
        ? [
            updateSession<number>(
              sessionWriteState,
              extensionSessionStorage,
              PENDING_DOWNLOADS_SESSION_KEY,
              (n) => Math.max(0, normalizeSessionCounter(n) - 1),
            ),
            ...(persistFilenameKey
              ? [
                  updateSession<FinalFilenameMap>(
                    sessionWriteState,
                    extensionSessionStorage,
                    FINAL_FILENAMES_SESSION_KEY,
                    (m) => removeFilename(m, acquired.url, filename),
                  ),
                ]
              : []),
            ...(deferredRouteRecovery
              ? [
                  updateSession(
                    sessionWriteState,
                    extensionSessionStorage,
                    DEFERRED_ROUTES_SESSION_KEY,
                    (map) => removeDeferredRoute(map, acquired.url, deferredRouteRecovery.id),
                  ),
                ]
              : []),
          ]
        : []),
      ...(releasePrivateDownloadGuard ? [releasePrivateDownloadGuard()] : []),
    ]);
    for (const result of cleanupResults) {
      if (result.status === "rejected") {
        // Cleanup state is bounded and repaired by startup recovery. Never let
        // its failure replace an already authoritative browser result.
        addDownloadLog(state, "download session cleanup failed", String(result.reason));
      }
    }
  }
};

// One coalesced notice per burst: a gallery saved twice must not raise one
// notification per file. Gated like other "this was not saved" outcomes.
const notifyConflictSkipped = (plan: DownloadPlan, filename: string): void => {
  if (!options.notifyOnFailure || isSourceSidecar(plan.state)) return;
  const privateContext = isPrivateDownloadState(plan.state);
  createExtensionNotification(
    getMessage("notificationConflictSkippedTitle"),
    privateContext
      ? getMessage("notificationPrivateConflictSkippedMessage")
      : getMessage("notificationConflictSkippedMessage", [proposedFilename(filename)]),
    false,
    EXTENSION_NOTIFICATION_STREAMS.CONFLICT_SKIP,
    { privateContext },
  );
};

// The save went ahead under Firefox's unique name, so this is a notice about
// where it went, gated like the skip notice it replaces.
const notifyConflictRenamed = (plan: DownloadPlan, filename: string, renamedTo: string): void => {
  if (!options.notifyOnFailure || isSourceSidecar(plan.state)) return;
  const privateContext = isPrivateDownloadState(plan.state);
  createExtensionNotification(
    getMessage("notificationConflictRenamedTitle"),
    privateContext
      ? getMessage("notificationPrivateConflictRenamedMessage")
      : getMessage("notificationConflictRenamedMessage", [
          proposedFilename(filename),
          proposedFilename(renamedTo),
        ]),
    false,
    EXTENSION_NOTIFICATION_STREAMS.CONFLICT_SKIP,
    { privateContext },
  );
};

// Both of renameAndDownload's containment paths report a terminal failure the
// same way: name the routed destination, or the URL itself when routing never
// produced one. A sidecar stays silent — the user asked for the primary save,
// and its own failure is reported separately.
const reportPreparationFailure = (plan: DownloadPlan, error: unknown): void => {
  if (isSourceSidecar(plan.state)) return;
  const failureName =
    plan.finalFullPath || truncateDataUrlForDisplay(requireDownloadUrl(plan.state));
  if (isPrivateDownloadState(plan.state)) {
    reportDownloadFailure(failureName, String(error), { privateContext: true });
  } else reportDownloadFailure(failureName, String(error));
};

// async because applyVariables may await a
// :counter:/:mime: transformer). Callers fire-and-forget, so awaiting the
// path/route interpolation here before the download is safe.
export const renameAndDownload = async (
  state: DownloadPipelineState,
): Promise<DownloadLaunchResult> => {
  const preparationController = new AbortController();
  state.info.abortSignal = preparationController.signal;
  let registeredHistoryId: string | null | undefined;
  let privateHeld = false;
  let activeRequestId: string | undefined;
  const registerTransfer = (requestId?: string) => {
    activeRequestId = requestId ?? activeRequestId;
    const id = state.scratch.historyEntryId;
    if (id) {
      registeredHistoryId = id;
      registerActiveTransfer(
        id,
        preparationController,
        activeRequestId ? { requestId: activeRequestId } : {},
      );
    } else if (!privateHeld) {
      holdTransferKeepalive(preparationController);
      privateHeld = true;
    }
  };
  state.info.onContentFetchStart = (requestId) => {
    // Pipeline preparation normally resolves a filename before fetching, but
    // the history row must still get a usable name if it did not: degrade to
    // the suggested name, then the URL, never undefined.
    ensureHistoryEntry(
      state,
      state.info.filename ?? state.info.suggestedFilename ?? state.info.url ?? "",
    );
    registerTransfer(requestId);
    // Make an open options page render the cancellable preparation row.
    // An isolated private save has no History row, so emitting its wire state
    // would expose a payload with nothing to render. The explicit persistence
    // opt-in admits both the row and this matching live update.
    if (shouldPersistActivity(isPrivateDownloadState(state))) emitDownloaded(state);
  };
  const finishPreparation = () => {
    if (registeredHistoryId) finishActiveTransfer(registeredHistoryId, preparationController);
    if (privateHeld) releaseTransferKeepalive(preparationController);
    state.info.abortSignal = undefined;
    state.info.onContentFetchStart = undefined;
  };
  let plan: DownloadPlan | null;
  try {
    // Ordinary saves must reach filename-listener correlation before yielding.
    const pageBlobPreparation = preparePageBlob(state);
    if (pageBlobPreparation) await pageBlobPreparation;
    plan = await resolveDownloadPlan(state);
  } catch (error) {
    downloadRuntime.forgetPendingState(state);
    await releaseUnusedContent(state);
    const url = state.info.url;
    if (url && downloadRuntime.generatedObjectUrls.delete(url)) URL.revokeObjectURL(url);
    if (preparationController.signal.aborted) {
      await historyPort.setStatus(state.scratch.historyEntryId, "USER_CANCELED");
      finishPreparation();
      return { status: "skipped" };
    }
    await historyPort.setStatus(state.scratch.historyEntryId, "DOWNLOAD_PREPARATION_FAILED");
    finishPreparation();
    throw error;
  }
  if (!plan) {
    await releaseUnusedContent(state);
    const url = state.info.url;
    if (url && downloadRuntime.generatedObjectUrls.delete(url)) URL.revokeObjectURL(url);
    const excluded = state.scratch.routeOutcome === "exclude";
    // A save declined because History already holds it never had a row, and
    // must not gain one: it is not a routing miss.
    const alreadySaved = state.scratch.savedSourceSkipped === true;
    if (!excluded && !alreadySaved) {
      await historyPort.setStatus(state.scratch.historyEntryId, "RULE_NO_MATCH");
    }
    finishPreparation();
    if (alreadySaved) {
      notifySavedSourceSkipped(state);
    } else if (excluded) {
      notifyRouteExclusion(state);
    } else if ((state.needRouteMatch || options.routeSkipUnmatched) && options.notifyOnFailure) {
      notifyExclusiveRouteMiss(state);
    }
    return { status: "skipped" };
  }

  registerTransfer();
  const recordedSnapshot = recordDownloadRequest(plan);
  let acquired: AcquiredDownload;
  try {
    ({ plan, acquired } = await acquireForSave(
      plan,
      preparationController.signal,
      activeRequestId,
    ));
  } catch (error) {
    downloadRuntime.forgetPendingState(state);
    await releaseUnusedContent(state);
    const url = state.info.url;
    if (url && downloadRuntime.generatedObjectUrls.delete(url)) URL.revokeObjectURL(url);
    if (preparationController.signal.aborted) {
      await historyPort.setStatus(plan.historyEntryId, "USER_CANCELED");
      finishPreparation();
      return { status: "skipped" };
    }
    await historyPort.setStatus(plan.historyEntryId, "DOWNLOAD_PREPARATION_FAILED");
    addDownloadLog(state, "download preparation failed", String(error));
    reportPreparationFailure(plan, error);
    finishPreparation();
    return { status: "failed" };
  }
  // executeBrowserDownload contains its own failures only from the point it
  // has registered the expectation. A throw before that — an abort landing
  // between acquisition and browser setup, or a rejected session write — would
  // otherwise escape renameAndDownload with the preparation never finished,
  // stranding the cancellable row, its keepalive and the acquired object URL,
  // and turning the user's own cancel into a failure notification.
  let result: DownloadExecutionResult;
  try {
    result = await executeBrowserDownload(plan, acquired, preparationController.signal);
  } catch (error) {
    downloadRuntime.forgetPendingState(state);
    await releaseAcquiredDownload(acquired);
    if (preparationController.signal.aborted) {
      await historyPort.setStatus(plan.historyEntryId, "USER_CANCELED");
      finishPreparation();
      return { status: "skipped" };
    }
    await historyPort.setStatus(plan.historyEntryId, "DOWNLOAD_API_FAILED");
    addDownloadLog(state, "download execution failed", String(error));
    reportPreparationFailure(plan, error);
    finishPreparation();
    return { status: "failed" };
  }
  const routingResolutionPending = state.scratch.deferredRoutingResolution === true;
  if (result.status === "started") {
    await waitForRoutingResolution(state);
    // Preserve last-command ordering: an older, slower filename event must not
    // replace the diagnostic snapshot installed by a newer save.
    if (
      routingResolutionPending &&
      recordedSnapshot &&
      backgroundRuntime.lastDownloadState === recordedSnapshot
    ) {
      backgroundRuntime.lastDownloadState = retainedDownloadSnapshot(state);
      // The initial event renders the in-flight row. A second event is the
      // event-driven acknowledgement that filename-dependent diagnostics and
      // History metadata now reflect Chrome's settled route.
      emitDownloaded(state);
    }
  } else discardRoutingResolution(state);
  finishPreparation();
  if (result.status !== "started") return result;
  if (!isRoutingAccepted(state)) return result;

  // Webhooks are an optional side effect of the user's save command. They
  // never change, delay, or retry the browser download that already started.
  // The id is the browser's, so every later event about this download can be
  // joined to this one.
  void deliverSaveWebhook(options, plan, result.downloadId, logPort);

  // Trigger notifications
  if (state.route) {
    // The success notification already names the folder the rule chose, except
    // for a private save, which it may not describe.
    if (
      options.notifyOnRuleMatch &&
      (!options.notifyOnSuccess || isPrivateDownloadState(state)) &&
      state.info.context !== DOWNLOAD_TYPES.AUTO
    ) {
      createExtensionNotification(
        getMessage("notificationRuleMatchedTitle"),
        isPrivateDownloadState(state)
          ? getMessage("notificationPrivateRuleMatchedMessage")
          : `${state.info.initialFilename}\n⬇\n${state.route}`,
        false,
        EXTENSION_NOTIFICATION_STREAMS.ROUTE_MATCH,
        { privateContext: isPrivateDownloadState(state) },
      );
    }
  }
  return result;
};
