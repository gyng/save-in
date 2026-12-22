import { options } from "../config/options-data.ts";
import { WEB_EXTENSION_CAPABILITIES } from "../platform/chrome-detector.ts";
import { webExtensionApi } from "../platform/web-extension-api.ts";
import { mimeToExtension, normalizeMimeType } from "../routing/variable.ts";
import { normalizeContentOption } from "../config/content-options.ts";
import { matchesAnyPatternOrUnreadable } from "../shared/match-pattern.ts";
import { withUrl } from "../shared/util.ts";
import {
  browserDownloadHistoryInput,
  BrowserDownloadRouting,
  matchesBrowserDownloadFilter,
  proposedFilename,
} from "./browser-downloads.ts";
import { nativeConflictAction } from "./conflict-resolution.ts";
import { downloadRuntime } from "./download-runtime-instance.ts";
import { cancelExpectedDownload, expectDownload } from "./expected-downloads.ts";
import { readPageBlob } from "./page-blob.ts";
import { downloadPorts } from "./ports.ts";
import type { ReplacedDownload } from "./download-state.ts";
import {
  findVerifiedDownload,
  nameBeforeCollision,
  searchDownloadStartTime,
  undoBrowserDownload,
} from "./undo-download.ts";

const historyPort = downloadPorts.history;
const logPort = downloadPorts.log;

export type BlobDownloadStatus = "started" | "skipped" | "failed";

// A rule may keep a file exactly where Firefox already put it. Replacing it
// there would only collide with it and leave the user a "(1)".
export const keepsBrowserFile = (route: string, browserFilename: string): boolean =>
  options.conflictAction !== "overwrite" && route === proposedFilename(browserFilename);

// A blob: URL is an opaque id, so its type is the only source of an extension.
const generatedFilename = (url: string, type: string): string => {
  const extension = mimeToExtension(normalizeMimeType(type));
  return extension ? `${proposedFilename(url)}.${extension}` : proposedFilename(url);
};

// Saves a page-generated file through the browser-download routing rules. Any
// answer but "started" tells the content script to let Firefox save it instead.
export const saveBlobBrowserDownload = async (request: {
  blob: Blob;
  url: string;
  filename: string;
  pageUrl: string;
  replacesDownload?: ReplacedDownload;
}): Promise<BlobDownloadStatus> => {
  const { blob, url, pageUrl } = request;
  if (
    options.routeBlobDownloadsFirefox !== true ||
    WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion ||
    !matchesBrowserDownloadFilter(
      url,
      options.browserDownloadFilter,
      options.browserDownloadExcludeFilter,
      options.browserDownloadFiltersEnabled,
    )
  ) {
    return "skipped";
  }
  const item = {
    url,
    // An empty download attribute leaves naming to the browser.
    filename: request.filename || generatedFilename(url, blob.type),
    mime: blob.type,
    referrer: pageUrl,
    pageUrl,
  };
  const filename = await BrowserDownloadRouting.route(item);
  if (!filename) return "skipped";
  if (request.replacesDownload && keepsBrowserFile(filename, request.filename)) return "skipped";

  const historyEntryId = historyPort.add(
    {
      timestamp: new Date().toISOString(),
      url,
      finalFullPath: filename,
      routed: true,
      mechanism: "firefox-replacement",
      ...browserDownloadHistoryInput(item),
    },
    { privateContext: false },
  );
  const objectUrl = URL.createObjectURL(blob);
  const expected = expectDownload(objectUrl, {
    observedBrowserDownload: true,
    adopted: false,
    browserDownloadRouted: true,
    ...(request.replacesDownload ? { replacesDownload: request.replacesDownload } : {}),
    filename,
    url,
    ...(historyEntryId ? { historyEntryId } : {}),
    allowOriginalUrlFallback: false,
  });
  let downloadId: number;
  try {
    downloadId = await webExtensionApi.downloads.download({
      url: objectUrl,
      filename,
      conflictAction: nativeConflictAction(),
    });
  } catch (error) {
    // Includes names Firefox refuses here but renames itself, such as .lnk files.
    cancelExpectedDownload(expected);
    URL.revokeObjectURL(objectUrl);
    await historyPort.setStatus(historyEntryId, "FIREFOX_REROUTE_FAILED");
    logPort.add("Firefox generated-file reroute failed", String(error));
    return "failed";
  }
  // The shared onChanged listener revokes the URL when the download ends.
  downloadRuntime.ownedObjectUrls.set(downloadId, objectUrl);
  setTimeout(() => cancelExpectedDownload(expected), 10000);
  void searchDownloadStartTime(downloadId).then((startTime) =>
    historyPort.setDownloadId(historyEntryId, downloadId, startTime),
  );
  return "started";
};

const readGeneratedFile = async (tabId: number, url: string): Promise<Blob | null> => {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  try {
    const { mime } = await readPageBlob({ tabId, frameId: 0, url }, undefined, (bytes) => {
      chunks.push(bytes);
    });
    return new Blob(chunks, { type: mime });
  } catch {
    // The tab has no content script, or its page no longer holds this file.
    return null;
  }
};

type BrowserFile = { id: number; url: string; filename: string; startTime?: string | undefined };

export const isGeneratedDownload = (url: string): boolean =>
  options.routeBlobDownloadsFirefox === true &&
  !WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion &&
  url.startsWith("blob:http");

// Common libraries click a link they never attach to the page, which no content
// script can see. Firefox has already started saving such a file, so route a
// copy; the original is removed only when that copy is known to be complete.
export const rerouteGeneratedDownload = async (item: BrowserFile): Promise<boolean> => {
  const { origin } = new URL(item.url);
  const disableList = normalizeContentOption("perSiteDisableList", options.perSiteDisableList);
  const tabs = await webExtensionApi.tabs.query({}).catch(() => []);
  // Every tab of an origin can read the file, so the answer does not identify
  // its maker. The tab used last is the likeliest, and decides which rules match.
  tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  for (const tab of tabs) {
    if (
      tab.id === undefined ||
      !tab.url ||
      tab.incognito ||
      withUrl(tab.url, (page) => page.origin, "") !== origin
    ) {
      continue;
    }
    // Another tab must not answer for a page the user excluded.
    if (disableList && matchesAnyPatternOrUnreadable(tab.url, disableList)) return false;
    const blob = await readGeneratedFile(tab.id, item.url);
    if (!blob) continue;
    const saved = await saveBlobBrowserDownload({
      blob,
      url: item.url,
      filename: proposedFilename(await nameBeforeCollision(item)),
      pageUrl: tab.url,
      replacesDownload: {
        downloadId: item.id,
        url: item.url,
        ...(item.startTime ? { startTime: item.startTime } : {}),
      },
    });
    return saved === "started";
  }
  return false;
};

export const removeReplacedDownload = async (
  copyId: number,
  replaced: ReplacedDownload,
): Promise<void> => {
  const [[copy], original] = await Promise.all([
    webExtensionApi.downloads.search({ id: copyId }).catch(() => []),
    findVerifiedDownload(replaced.downloadId, replaced),
  ]);
  // With "overwrite" both saves can be one file, and paths ignore case on
  // Windows and macOS. Without proof of two files, keep the browser's.
  if (!copy || !original?.filename) return;
  if (copy.filename.toLowerCase() === original.filename.toLowerCase()) return;
  // An ordinary file was requested again, and a one-time or signed-in link can
  // answer that with an error page. Keep both files unless they agree.
  if (!replaced.url.startsWith("blob:") && copy.fileSize !== original.fileSize) return;
  // Rejects once the original has finished, which is the usual case.
  await webExtensionApi.downloads.cancel(replaced.downloadId).catch(() => {});
  await undoBrowserDownload(replaced.downloadId, replaced);
};
