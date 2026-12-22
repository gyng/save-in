import { options } from "../config/options-data.ts";
import { WEB_EXTENSION_CAPABILITIES } from "../platform/chrome-detector.ts";
import { webExtensionApi } from "../platform/web-extension-api.ts";
import { BROWSER_DOWNLOAD_CONTEXT } from "../shared/constants.ts";
import { BrowserDownloadRouting, matchesBrowserDownloadFilter } from "./browser-downloads.ts";
import { nativeConflictAction } from "./conflict-resolution.ts";
import { downloadRuntime } from "./download-runtime-instance.ts";
import { cancelExpectedDownload, expectDownload } from "./expected-downloads.ts";
import { downloadPorts } from "./ports.ts";
import { searchDownloadStartTime } from "./undo-download.ts";

const historyPort = downloadPorts.history;
const logPort = downloadPorts.log;

export type BlobDownloadStatus = "started" | "skipped" | "failed";

// Saves a page-generated file through the browser-download routing rules. Any
// answer but "started" tells the content script to let Firefox save it instead.
export const saveBlobBrowserDownload = async (request: {
  blob: Blob;
  url: string;
  filename: string;
  pageUrl: string;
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
  const filename = await BrowserDownloadRouting.route({
    url,
    filename: request.filename,
    mime: blob.type,
    referrer: pageUrl,
  });
  if (!filename) return "skipped";

  const historyEntryId = historyPort.add(
    {
      timestamp: new Date().toISOString(),
      url,
      finalFullPath: filename,
      routed: true,
      mechanism: "firefox-replacement",
      info: { context: BROWSER_DOWNLOAD_CONTEXT },
    },
    { privateContext: false },
  );
  const objectUrl = URL.createObjectURL(blob);
  const expected = expectDownload(objectUrl, {
    observedBrowserDownload: true,
    adopted: false,
    browserDownloadRouted: true,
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
