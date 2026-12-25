import { downloadsState, sessionWriteState } from "./download-state-instances.ts";
import { getSession, updateSession } from "../shared/session-state.ts";
import { options } from "../config/options-data.ts";
import { webExtensionApi } from "../platform/web-extension-api.ts";
import { WEB_EXTENSION_CAPABILITIES } from "../platform/chrome-detector.ts";
import { extensionSessionStorage } from "../platform/storage-areas.ts";
import { Path, ROUTES_TO_FOLDER_REGEX } from "../routing/path.ts";
import { isRenameTransform, type RenameTransform } from "../routing/rename.ts";
import { applyVariables, mimeToExtension, resolveMime } from "../routing/variable.ts";
import { EXTENSION_REGEX } from "../routing/filename.ts";
import { mergeDownload } from "./download-state.ts";
import { downloadPorts } from "./ports.ts";
import {
  isOrdinaryBrowserDownload,
  matchesBrowserDownloadFilter,
  proposedFilename,
  routeBrowserDownload,
} from "./browser-downloads.ts";
import type { DownloadRuntimeState } from "./download-runtime-state.ts";
import type { DownloadPipelineState } from "./download-types.ts";
import {
  DEFERRED_ROUTES_SESSION_KEY,
  FINAL_FILENAMES_SESSION_KEY,
} from "../shared/storage-keys.ts";
import { isWireDownloadState, type WireDownloadState } from "../shared/message-protocol.ts";
import { fromWireDownloadState, toWireDownloadState } from "./wire-state.ts";
import {
  isConvertedImageExtension,
  type ConvertedImageExtension,
} from "../shared/image-conversion.ts";
import { isStringKeyedRecord } from "../shared/util.ts";
import { notifyExclusiveRouteMiss, notifyRouteExclusion } from "./route-outcome-notification.ts";
import { getTrackedDownload, takeUnroutedDownload } from "./expected-downloads.ts";
import { releaseTerminalDownload, runLateRouteCancellation } from "./terminal-download.ts";
import { isPrivateDownloadState } from "./download-pipeline-state.ts";
import { settleRoutingResolution } from "./routing-resolution.ts";
import { historyRoutingPatch } from "./history-entry.ts";
import { nativeConflictAction } from "./conflict-resolution.ts";
import { isExecutableNameForMediaSave, MEDIA_NAME_REFUSED_LOG } from "./media-filename-guard.ts";

const historyPort = downloadPorts.history;
const logPort = downloadPorts.log;
const backgroundRuntime = downloadPorts.runtime;

const resolveFinalMimeExtension = async (state: DownloadPipelineState): Promise<void> => {
  const patterns = Array.isArray(options.filenamePatterns) ? options.filenamePatterns : [];
  const usesActualFileExtension = patterns.some((rule) =>
    rule.some((clause) => clause.name === "actualfileext"),
  );
  if (
    options.appendMimeExtension === false ||
    !usesActualFileExtension ||
    EXTENSION_REGEX.test(state.info.filename || "")
  ) {
    return;
  }
  const extension = state.info.mimeExtension || mimeToExtension(await resolveMime(state.info));
  if (extension) {
    state.info.mimeExtension = extension;
    state.scratch.mimeExtension = extension;
  }
};

// A map stamped with anything else is read as empty, so the recovery below can
// treat a name it does find as this version's own work and honour it, instead
// of refusing every restart in case one entry was somebody else's.
//
// This is not what carries the map across an update: measured against Chrome
// 141, storage.session is emptied when the extension reloads, so a previous
// version's names are already gone before this one runs. (A worker suspend and
// wake keeps them — that is the whole point of the area, and what the recovery
// reads.) The stamp guards the other way in: a value that reached the area
// malformed, which is the untrusted-input rule every other reader here follows.
// Bump it anyway if a stored name ever stops meaning what this version reads it
// as; that costs one restart's recovery and nothing else.
export const FINAL_FILENAME_MAP_VERSION = 1;

export type FinalFilenameMap = {
  version: typeof FINAL_FILENAME_MAP_VERSION;
  names: Record<string, string | string[]>;
};

export type DeferredRouteRecovery = {
  version: 1;
  id: string;
  state: WireDownloadState;
  pathTemplateRaw?: string | undefined;
  routeTemplateRaw?: string | undefined;
  renameTemplate?: RenameTransform | undefined;
  mimeExtension?: string | undefined;
  convertedExtension?: ConvertedImageExtension | undefined;
  historyEntryId?: string | undefined;
};

export type DeferredRouteMap = Record<string, DeferredRouteRecovery | DeferredRouteRecovery[]>;

const normalizeDeferredRoute = (value: unknown): DeferredRouteRecovery | null => {
  if (!isStringKeyedRecord(value)) return null;
  const candidate = value;
  const state = candidate.state;
  if (candidate.version !== 1 || typeof candidate.id !== "string" || !isWireDownloadState(state)) {
    return null;
  }
  return {
    version: 1,
    id: candidate.id,
    state,
    ...(typeof candidate.pathTemplateRaw === "string"
      ? { pathTemplateRaw: candidate.pathTemplateRaw }
      : {}),
    ...(typeof candidate.routeTemplateRaw === "string"
      ? { routeTemplateRaw: candidate.routeTemplateRaw }
      : {}),
    ...(isRenameTransform(candidate.renameTemplate)
      ? { renameTemplate: candidate.renameTemplate }
      : {}),
    ...(typeof candidate.mimeExtension === "string"
      ? { mimeExtension: candidate.mimeExtension }
      : {}),
    ...(isConvertedImageExtension(candidate.convertedExtension)
      ? { convertedExtension: candidate.convertedExtension }
      : {}),
    ...(typeof candidate.historyEntryId === "string"
      ? { historyEntryId: candidate.historyEntryId }
      : {}),
  };
};

const deferredRouteQueue = (value: unknown): DeferredRouteRecovery[] =>
  (Array.isArray(value) ? value : [value])
    .map(normalizeDeferredRoute)
    .filter((entry): entry is DeferredRouteRecovery => entry !== null);

const safeDeferredRouteMap = (value: unknown): DeferredRouteMap => {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return {};
  const entries: Array<[string, DeferredRouteRecovery | DeferredRouteRecovery[]]> = [];
  for (const [url, stored] of Object.entries(value)) {
    const queue = deferredRouteQueue(stored);
    const first = queue[0];
    if (first) entries.push([url, queue.length === 1 ? first : queue]);
  }
  return Object.fromEntries(entries);
};

export const createDeferredRouteRecovery = (
  state: DownloadPipelineState,
): DeferredRouteRecovery => ({
  version: 1,
  id: `${Date.now()}-${Math.random()}`,
  state: toWireDownloadState(state),
  ...(state.scratch.pathTemplateRaw ? { pathTemplateRaw: state.scratch.pathTemplateRaw } : {}),
  ...(state.scratch.routeTemplateRaw ? { routeTemplateRaw: state.scratch.routeTemplateRaw } : {}),
  ...(state.scratch.renameTemplate ? { renameTemplate: state.scratch.renameTemplate } : {}),
  ...(state.scratch.mimeExtension ? { mimeExtension: state.scratch.mimeExtension } : {}),
  ...(state.scratch.convertedExtension
    ? { convertedExtension: state.scratch.convertedExtension }
    : {}),
  ...(state.scratch.historyEntryId ? { historyEntryId: state.scratch.historyEntryId } : {}),
});

export const enqueueDeferredRoute = (
  map: unknown,
  url: string,
  recovery: DeferredRouteRecovery,
): DeferredRouteMap => {
  const safeMap = safeDeferredRouteMap(map);
  const queue = [...deferredRouteQueue(safeMap[url]), recovery];
  return { ...safeMap, [url]: queue.length === 1 ? recovery : queue };
};

export const removeDeferredRoute = (map: unknown, url: string, id?: string): DeferredRouteMap => {
  const copy = { ...safeDeferredRouteMap(map) };
  const queue = deferredRouteQueue(copy[url]);
  const index = id == null ? 0 : queue.findIndex((entry) => entry.id === id);
  if (index >= 0) queue.splice(index, 1);
  const first = queue[0];
  if (first) copy[url] = queue.length === 1 ? first : queue;
  else delete copy[url];
  return copy;
};

const restoreDeferredRoute = (recovery: DeferredRouteRecovery): DownloadPipelineState => {
  const { info } = fromWireDownloadState(recovery.state);
  if (recovery.mimeExtension) info.mimeExtension = recovery.mimeExtension;
  const pathTemplateRaw = recovery.pathTemplateRaw || recovery.state.path || "";
  return {
    path: new Path(pathTemplateRaw),
    info,
    needRouteMatch: true,
    scratch: {
      deferredRouteRequirement: true,
      pathTemplateRaw,
      ...(recovery.routeTemplateRaw ? { routeTemplateRaw: recovery.routeTemplateRaw } : {}),
      ...(recovery.renameTemplate ? { renameTemplate: recovery.renameTemplate } : {}),
      ...(recovery.mimeExtension ? { mimeExtension: recovery.mimeExtension } : {}),
      ...(recovery.convertedExtension ? { convertedExtension: recovery.convertedExtension } : {}),
      ...(recovery.historyEntryId ? { historyEntryId: recovery.historyEntryId } : {}),
    },
  };
};

// An empty name is not one: it could never be suggested, and admitting it would
// leave a queue whose head is falsy — which the recovery below reads as having
// found nothing while still holding the entry.
const isFilename = (value: unknown): value is string => typeof value === "string" && value !== "";

export const filenameQueue = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(isFilename) : isFilename(value) ? [value] : [];

const emptyFilenameMap = (): FinalFilenameMap => ({
  version: FINAL_FILENAME_MAP_VERSION,
  names: {},
});

const safeFilenameMap = (value: unknown): FinalFilenameMap => {
  // A map this version did not stamp is read as empty rather than repaired:
  // its names were resolved by rules this build no longer knows, so honouring
  // them could route a save somewhere the current rules never named.
  if (!isStringKeyedRecord(value) || value.version !== FINAL_FILENAME_MAP_VERSION) {
    return emptyFilenameMap();
  }
  if (!isStringKeyedRecord(value.names)) return emptyFilenameMap();
  const entries: Array<[string, string | string[]]> = [];
  for (const [url, stored] of Object.entries(value.names)) {
    const queue = filenameQueue(stored);
    const first = queue[0];
    if (first !== undefined) entries.push([url, queue.length === 1 ? first : queue]);
  }
  return { version: FINAL_FILENAME_MAP_VERSION, names: Object.fromEntries(entries) };
};

export const enqueueFilename = (map: unknown, url: string, filename: string): FinalFilenameMap => {
  const safeMap = safeFilenameMap(map);
  const queue = [...filenameQueue(safeMap.names[url]), filename];
  const first = queue[0];
  return {
    version: FINAL_FILENAME_MAP_VERSION,
    names: { ...safeMap.names, [url]: queue.length === 1 && first !== undefined ? first : queue },
  };
};

export const removeFilename = (map: unknown, url: string, filename?: string): FinalFilenameMap => {
  const names = { ...safeFilenameMap(map).names };
  const queue = filenameQueue(names[url]);
  const index = filename == null ? 0 : queue.indexOf(filename);
  if (index >= 0) queue.splice(index, 1);
  const first = queue[0];
  if (first !== undefined) names[url] = queue.length === 1 ? first : queue;
  else delete names[url];
  return { version: FINAL_FILENAME_MAP_VERSION, names };
};

type FilenameDownload = DownloadRuntimeState & {
  retryViaFetch(downloadId: number): Promise<boolean>;
  getRoutingMatches(state: DownloadPipelineState): string | null | undefined;
  resolveRenameTransform(state: DownloadPipelineState): Promise<void>;
  finalizeFullPath(state: DownloadPipelineState): string;
};

const addFilenameLog = (privateContext: boolean, message: string, data: unknown): unknown =>
  privateContext
    ? logPort.add(message, data, { privateContext: true })
    : logPort.add(message, data);

const addFilenameStateLog = (
  state: Pick<DownloadPipelineState, "info">,
  message: string,
  data: unknown,
): unknown => addFilenameLog(isPrivateDownloadState(state), message, data);

// privateContext is required, not defaulted: it decides whether a new record
// reaches storage.session, and a default answers that question for a caller
// that never considered it. mergeDownload keeps an already-proven private
// marker sticky when Chrome later supplies a public-shaped event.
const rememberFilename = (downloadId: number, filename: string, privateContext: boolean) =>
  mergeDownload(downloadsState, sessionWriteState, extensionSessionStorage, downloadId, {
    filename,
    privateContext,
  });

const rememberFilenameSafely = (
  downloadId: number,
  filename: string,
  privateContext: boolean,
): void => {
  const report = (error: unknown): unknown =>
    addFilenameLog(privateContext, "final filename record failed", String(error));
  try {
    void rememberFilename(downloadId, filename, privateContext).catch(report);
  } catch (error) {
    report(error);
  }
};

export const registerFilenameAndObjectUrlListeners = (Download: FilenameDownload): void => {
  webExtensionApi.downloads?.onChanged?.addListener((delta) => {
    if (delta.state?.current !== "complete" && !delta.error) return;
    // Usually executeBrowserDownload consumes this immediately after
    // downloads.download resolves. A late onDeterminingFilename callback can
    // lose that race; no terminal download can need the recovered name again.
    Download.finalFilenamesByDownloadId.delete(delta.id);
    const objectUrl = Download.ownedObjectUrls.get(delta.id);
    if (!objectUrl) return;
    Download.ownedObjectUrls.delete(delta.id);
    URL.revokeObjectURL(objectUrl);
  });
  if (!WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion) return;

  chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
    const pendingUrl = Download.pendingStates.has(downloadItem.url)
      ? downloadItem.url
      : Download.pendingStates.has(downloadItem.finalUrl)
        ? downloadItem.finalUrl
        : undefined;
    const pendingQueue = pendingUrl ? Download.pendingStates.get(pendingUrl) : undefined;
    const initiatedBySaveIn = webExtensionApi.runtime?.id === downloadItem.byExtensionId;
    const initiatedByPage = !downloadItem.byExtensionId && Boolean(pendingQueue);
    if (!initiatedBySaveIn && !initiatedByPage) {
      if (!isOrdinaryBrowserDownload(downloadItem)) return false;
      if (downloadItem.incognito) {
        suggest();
        return false;
      }
      void (async () => {
        if (backgroundRuntime.ready) await backgroundRuntime.ready.catch(() => {});
        const url = downloadItem.finalUrl || downloadItem.url;
        if (
          !options.routeBrowserDownloads ||
          !matchesBrowserDownloadFilter(
            url,
            options.browserDownloadFilter,
            options.browserDownloadExcludeFilter,
            options.browserDownloadFiltersEnabled,
          )
        ) {
          suggest();
          return;
        }
        const filename = await routeBrowserDownload(Download, downloadItem);
        suggest(filename ? { filename, conflictAction: nativeConflictAction() } : undefined);
        // Chrome is already answered, so this cannot delay the download. Record
        // that a rule applied: onCreated wrote the History row before this
        // listener ran and could only claim routed:false, and mergeDownload
        // combines partials, so the flag survives whichever way the two events
        // interleave. History and Last used both create an observed record; if
        // neither observer is enabled, writing this marker would strand it.
        if (filename && (options.trackBrowserDownloads || options.browserDownloadsUpdateLastUsed)) {
          await mergeDownload(
            downloadsState,
            sessionWriteState,
            extensionSessionStorage,
            downloadItem.id,
            {
              browserDownloadRouted: true,
              proposedName: proposedFilename(downloadItem.filename),
            },
          );
        }
      })().catch((error) => {
        addFilenameLog(
          downloadItem.incognito === true,
          "browser download routing failed",
          String(error),
        );
        suggest();
      });
      return true;
    }

    const retryFilename = Download.pendingRetryFilenames.get(downloadItem.url);
    if (retryFilename) {
      Download.pendingRetryFilenames.delete(downloadItem.url);
      void updateSession<FinalFilenameMap>(
        sessionWriteState,
        extensionSessionStorage,
        FINAL_FILENAMES_SESSION_KEY,
        (map) => removeFilename(map, downloadItem.url, retryFilename),
      ).catch((error) =>
        addFilenameLog(
          downloadItem.incognito === true,
          "retry filename cleanup failed",
          String(error),
        ),
      );
      suggest({ filename: retryFilename, conflictAction: nativeConflictAction() });
      return false;
    }

    const rejectDeferredRoute = async (state: DownloadPipelineState): Promise<void> => {
      delete state.scratch.routeTabAction;
      suggest();
      const excluded = state.scratch?.routeOutcome === "exclude";
      const addRouteLog = (message: string, data: unknown): unknown =>
        addFilenameStateLog(state, message, data);
      if (typeof downloadItem.id === "number") {
        const canceled = await runLateRouteCancellation(downloadItem.id, async () => {
          const accepted = await webExtensionApi.downloads
            .cancel(downloadItem.id)
            .then(() => true)
            .catch((error) => {
              addRouteLog(
                excluded
                  ? "late routing exclusion could not cancel download"
                  : "late routing rejection could not cancel download",
                String(error),
              );
              return false;
            });
          if (!accepted) return false;
          // Chrome also resolves cancel() for already-terminal or vanished
          // items. Only its resulting USER_CANCELED state proves routing, not
          // an earlier completion or network failure, stopped this transfer.
          let canceledItem: { state?: string | undefined; error?: string | undefined } | undefined;
          try {
            [canceledItem] = await webExtensionApi.downloads.search({ id: downloadItem.id });
          } catch (error) {
            addRouteLog("late routing cancellation could not be verified", String(error));
            return false;
          }
          if (canceledItem?.state !== "interrupted" || canceledItem.error !== "USER_CANCELED") {
            addRouteLog("late routing cancellation did not stop download", {
              state: canceledItem?.state,
              error: canceledItem?.error,
            });
            return false;
          }
          const record = await getTrackedDownload(downloadItem.id).catch((error) => {
            addRouteLog("late routing cancellation lookup failed", String(error));
            return null;
          });
          if (record) {
            await releaseTerminalDownload(downloadItem.id, record, addRouteLog).catch((error) =>
              addRouteLog("late routing cancellation cleanup failed", String(error)),
            );
          }
          await historyPort
            .setStatus(
              state.scratch?.historyEntryId,
              excluded ? "RULE_EXCLUDED" : "RULE_NO_MATCH",
              downloadItem.id,
            )
            .catch((error) => addRouteLog("route-miss history update failed", String(error)));
          return true;
        });
        if (!canceled) return;
      }
      if (excluded) {
        notifyRouteExclusion(state);
        return;
      }
      if (options.notifyOnFailure) {
        notifyExclusiveRouteMiss(state);
      }
    };

    const patchResolvedHistory = async (
      state: DownloadPipelineState,
      filename: string,
    ): Promise<void> => {
      const historyEntryId = state.scratch?.historyEntryId;
      if (typeof historyEntryId !== "string") return;
      await historyPort
        .patch(historyEntryId, historyRoutingPatch(state, filename))
        .catch((error) =>
          addFilenameStateLog(state, "final filename history update failed", String(error)),
        );
    };

    const rememberResolvedFilename = async (
      state: DownloadPipelineState,
      filename: string,
    ): Promise<void> => {
      if (typeof downloadItem.id === "number") {
        Download.finalFilenamesByDownloadId.set(downloadItem.id, filename);
        rememberFilenameSafely(
          downloadItem.id,
          filename,
          state.info.currentTab?.incognito === true,
        );
      }
      await patchResolvedHistory(state, filename);
    };

    // Chrome resolves the name from the server's Content-Disposition or the
    // last address of a redirect. For a media save that name is not adopted
    // when it is a program's or script's: the save proceeds as if the browser
    // had reported none, under the name the plan already derived.
    const browserFilenameFor = (state: DownloadPipelineState): string | undefined => {
      if (!isExecutableNameForMediaSave(state.info, downloadItem.filename)) {
        return downloadItem.filename;
      }
      addFilenameStateLog(state, MEDIA_NAME_REFUSED_LOG, { refused: downloadItem.filename });
      return undefined;
    };

    const pendingState = pendingQueue?.shift();
    if (pendingUrl && pendingQueue?.length === 0) Download.pendingStates.delete(pendingUrl);

    if (!pendingState || !pendingState.path) {
      if (
        initiatedBySaveIn &&
        takeUnroutedDownload("filename", downloadItem.id, [downloadItem.url, downloadItem.finalUrl])
      ) {
        suggest();
        return false;
      }
      void (async () => {
        if (backgroundRuntime.ready) await backgroundRuntime.ready.catch(() => {});
        const [filenameResult, deferredResult] = await Promise.all([
          getSession(extensionSessionStorage, FINAL_FILENAMES_SESSION_KEY),
          getSession(extensionSessionStorage, DEFERRED_ROUTES_SESSION_KEY),
        ]);
        const map = safeFilenameMap(filenameResult[FINAL_FILENAMES_SESSION_KEY]);
        const deferredMap = safeDeferredRouteMap(deferredResult[DEFERRED_ROUTES_SESSION_KEY]);
        const urls = [downloadItem.url, downloadItem.finalUrl].filter(
          (url): url is string => typeof url === "string" && Boolean(url),
        );
        const recoveredUrl = urls.find((url) => Boolean(map.names[url]));
        const deferredUrl = urls.find((url) => Boolean(deferredMap[url]));
        const recovered = recoveredUrl ? filenameQueue(map.names[recoveredUrl])[0] : undefined;
        const recovery = deferredUrl ? deferredRouteQueue(deferredMap[deferredUrl])[0] : undefined;

        if (recovery && deferredUrl) {
          const recoveredState = restoreDeferredRoute(recovery);
          const recoveredDownloadUrl = downloadItem.finalUrl || downloadItem.url;
          if (!recoveredState.info.url && recoveredDownloadUrl) {
            recoveredState.info.url = recoveredDownloadUrl;
          }
          if (downloadItem.incognito && recoveredState.info.currentTab?.incognito !== true) {
            recoveredState.info.currentTab = {
              ...recoveredState.info.currentTab,
              incognito: true,
            };
          }
          // For a copy Save In fetched, Chrome reports the blob's identifier. The
          // plan's own names are the only real ones, as on the live path below.
          if (!deferredUrl.startsWith("blob:")) {
            const browserFilename = browserFilenameFor(recoveredState);
            recoveredState.info.resolvedFilename = browserFilename
              ? proposedFilename(browserFilename)
              : undefined;
            recoveredState.info.filename =
              browserFilename ||
              recoveredState.info.suggestedFilename ||
              recoveredState.info.filename;
          }
          try {
            await resolveFinalMimeExtension(recoveredState);
            const pathTemplateRaw = recoveredState.scratch.pathTemplateRaw || "";
            recoveredState.path = await applyVariables(
              new Path(pathTemplateRaw),
              recoveredState.info,
            );
            const routeMatches =
              recoveredState.scratch.routeTemplateRaw ?? Download.getRoutingMatches(recoveredState);
            if (!routeMatches) {
              await rejectDeferredRoute(recoveredState);
              return;
            }
            recoveredState.routeIsFolder = ROUTES_TO_FOLDER_REGEX.test(routeMatches);
            recoveredState.route = await applyVariables(
              new Path(routeMatches),
              recoveredState.info,
            );
            await Download.resolveRenameTransform(recoveredState);
            recoveredState.scratch.deferredRouteRequirement = false;
            const filename = Download.finalizeFullPath(recoveredState);
            await rememberResolvedFilename(recoveredState, filename);
            suggest({ filename, conflictAction: nativeConflictAction() });
          } catch (error) {
            addFilenameStateLog(recoveredState, "deferred route recovery failed", String(error));
            await rejectDeferredRoute(recoveredState);
          } finally {
            await Promise.all([
              updateSession<FinalFilenameMap>(
                sessionWriteState,
                extensionSessionStorage,
                FINAL_FILENAMES_SESSION_KEY,
                (stored) =>
                  recoveredUrl
                    ? removeFilename(stored, recoveredUrl, recovered)
                    : safeFilenameMap(stored),
              ),
              updateSession<DeferredRouteMap>(
                sessionWriteState,
                extensionSessionStorage,
                DEFERRED_ROUTES_SESSION_KEY,
                (stored) => removeDeferredRoute(stored, deferredUrl, recovery.id),
              ),
            ]).catch((error) =>
              addFilenameStateLog(
                recoveredState,
                "deferred route recovery cleanup failed",
                String(error),
              ),
            );
          }
          return;
        }

        // A name recovered here is proof the plan matched: resolveDownloadPlan
        // never starts a download that needs a route and lacks one, a deferred
        // requirement persists a recovery the branch above consumes first, and
        // safeFilenameMap only returns names this version stamped. Cancelling
        // one would discard a correctly-routed save and report it as a rule
        // miss. Without that proof the route cannot be shown to have held, so
        // the download still fails closed.
        if (initiatedBySaveIn && options.routeSkipUnmatched && !recovered) {
          await rejectDeferredRoute({
            path: new Path(""),
            scratch: {},
            info: {
              url: downloadItem.finalUrl || downloadItem.url,
              filename: downloadItem.filename,
              currentTab: downloadItem.incognito ? { incognito: true } : null,
            },
          });
          // Nothing to clean up: safeFilenameMap keeps an entry only when its
          // queue has a name, so reaching here without one means there is no
          // entry under either URL.
          return;
        }

        if (!recovered || !recoveredUrl) {
          suggest();
          return;
        }
        if (typeof downloadItem.id === "number") {
          Download.finalFilenamesByDownloadId.set(downloadItem.id, recovered);
          // A restart can reach this path without a retained download record.
          // downloadItem.incognito is then the only evidence that a new record
          // is private, so it — not a public default — decides whether that
          // record is admitted to storage.session. Measured on Chrome 150:
          // onDeterminingFilename does NOT strip this field the way onCreated
          // strips extension ownership — a browser-owned Incognito download
          // reports incognito true on both events, and an extension-started one
          // reports false because Chrome genuinely runs it in the normal
          // profile. Trusting the field here is therefore sound.
          rememberFilenameSafely(downloadItem.id, recovered, downloadItem.incognito === true);
        }
        await updateSession<FinalFilenameMap>(
          sessionWriteState,
          extensionSessionStorage,
          FINAL_FILENAMES_SESSION_KEY,
          (stored) => removeFilename(stored, recoveredUrl, recovered),
        );
        suggest({ filename: recovered, conflictAction: nativeConflictAction() });
      })().catch((error) => {
        addFilenameLog(downloadItem.incognito === true, "filename recovery failed", String(error));
        suggest();
      });
      return true;
    }

    pendingState.info = pendingState.info || {};
    const previousFilename = pendingState.info.filename;
    // browserFilenameResolution false means Save In named the download itself.
    // For a fetched blob: or data: copy Chrome still reports a name derived from
    // that address (measured on Chrome 150: the blob's UUID), which says nothing
    // about the file and would replace :filename: on re-expansion, so it is
    // ignored and any name the fetch resolved is kept. Unset means a page-owned
    // download, whose reported name is the server's.
    const savedInNamedIt = pendingState.scratch?.browserFilenameResolution === false;
    const browserFilename = pendingState.scratch?.browserFilenameResolution
      ? browserFilenameFor(pendingState)
      : savedInNamedIt
        ? undefined
        : downloadItem.filename;
    if (!savedInNamedIt) {
      pendingState.info.resolvedFilename = browserFilename
        ? proposedFilename(browserFilename)
        : undefined;
    }
    pendingState.info.filename = pendingState.scratch?.browserFilenameResolution
      ? browserFilename || pendingState.info.suggestedFilename || pendingState.info.filename
      : savedInNamedIt && pendingState.info.resolvedFilename
        ? // The plan already asked the server for this copy's name and matched on it.
          pendingState.info.filename
        : pendingState.info.suggestedFilename || browserFilename || pendingState.info.filename;

    const pathTemplateRaw = pendingState.scratch?.pathTemplateRaw;
    const routeTemplateRaw = pendingState.scratch?.routeTemplateRaw;
    const filenameChanged = pendingState.info.filename !== previousFilename;
    const usesFinalFilename = Array.isArray(options.filenamePatterns)
      ? options.filenamePatterns.some((rule) =>
          Array.isArray(rule) ? rule.some((clause) => clause.name === "finalfilename") : false,
        )
      : false;
    const needsActualFilenameResolution =
      (filenameChanged ||
        usesFinalFilename ||
        pendingState.scratch?.deferredRouteRequirement === true) &&
      ((Array.isArray(options.filenamePatterns) && options.filenamePatterns.length > 0) ||
        [pathTemplateRaw, routeTemplateRaw].some(
          (template) =>
            typeof template === "string" && /:(?:filename|(?:actual)?fileext):/.test(template),
        ));
    if (needsActualFilenameResolution) {
      void (async () => {
        await resolveFinalMimeExtension(pendingState);
        if (typeof pathTemplateRaw === "string") {
          pendingState.path = await applyVariables(new Path(pathTemplateRaw), pendingState.info);
        }
        const routeMatches = routeTemplateRaw ?? Download.getRoutingMatches(pendingState);
        pendingState.route = undefined;
        pendingState.routeIsFolder = false;
        if (routeMatches) {
          pendingState.routeIsFolder = ROUTES_TO_FOLDER_REGEX.test(routeMatches);
          pendingState.route = await applyVariables(new Path(routeMatches), pendingState.info);
        }
        if (pendingState.scratch?.routeOutcome === "exclude") {
          await rejectDeferredRoute(pendingState);
          return;
        }
        if (pendingState.scratch?.deferredRouteRequirement && !routeMatches) {
          await rejectDeferredRoute(pendingState);
          return;
        }
        // Re-expand the rename replacement against the browser-resolved
        // filename, exactly like the route template re-expansion above.
        await Download.resolveRenameTransform(pendingState);
        pendingState.scratch.deferredRouteRequirement = false;
        const filename = Download.finalizeFullPath(pendingState);
        await rememberResolvedFilename(pendingState, filename);
        suggest({ filename, conflictAction: nativeConflictAction() });
      })()
        .catch(async (error) => {
          // A failed re-evaluation cannot prove which rule won. Preserve the
          // download fallback, but never run an ambiguously selected mutation.
          delete pendingState.scratch.routeTabAction;
          addFilenameStateLog(pendingState, "filename resolution failed", String(error));
          if (pendingState.scratch?.deferredRouteRequirement) {
            await rejectDeferredRoute(pendingState);
          } else suggest();
        })
        .finally(() => settleRoutingResolution(pendingState));
      return true;
    }

    const filename = Download.finalizeFullPath(pendingState);
    if (typeof downloadItem.id === "number") {
      Download.finalFilenamesByDownloadId.set(downloadItem.id, filename);
      rememberFilenameSafely(
        downloadItem.id,
        filename,
        pendingState.info.currentTab?.incognito === true,
      );
    }
    const historyPatch = patchResolvedHistory(pendingState, filename);
    if (pendingState.scratch.deferredRoutingResolution) {
      void historyPatch.finally(() => {
        suggest({ filename, conflictAction: nativeConflictAction() });
        settleRoutingResolution(pendingState);
      });
      return true;
    }
    void historyPatch;
    suggest({ filename, conflictAction: nativeConflictAction() });
    settleRoutingResolution(pendingState);
    return false;
  });
};
