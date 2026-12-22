import { downloadPorts } from "../../../src/downloads/ports.ts";
import {
  findExpectedDownload,
  resetExpectedDownloads,
} from "../../../src/downloads/expected-downloads.ts";
import { configureBackgroundPorts } from "../../../src/background/ports.ts";
import { options } from "../../../src/config/options-data.ts";
import { handleBlobDownload } from "../../../src/background/messaging/blob-download.ts";
import { BrowserDownloadRouting } from "../../../src/downloads/browser-downloads.ts";
import { downloadRuntime } from "../../../src/downloads/download-runtime-instance.ts";
import { WEB_EXTENSION_CAPABILITIES } from "../../../src/platform/chrome-detector.ts";
import { MESSAGE_TYPES } from "../../../src/shared/constants.ts";
import { isExternalMessage, isInternalMessage } from "../../../src/shared/message-protocol.ts";

configureBackgroundPorts();

const url = "blob:https://claude.ai/0b0d4c1e";
const tab = { id: 1, url: "https://claude.ai/chat" };
const previous = { ...options };
const capability = WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion;

beforeEach(() => {
  Object.assign(options, { routeBlobDownloadsFirefox: true, conflictAction: "uniquify" });
  Object.assign(WEB_EXTENSION_CAPABILITIES, { downloadFilenameSuggestion: false });
  URL.createObjectURL = vi.fn(() => "blob:moz-extension://save-in/1");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(BrowserDownloadRouting, "route").mockResolvedValue("AI/report.txt");
  vi.mocked(browser.downloads.download).mockReset().mockResolvedValue(7);
});

afterEach(() => {
  Object.assign(options, previous);
  Object.assign(WEB_EXTENSION_CAPABILITIES, { downloadFilenameSuggestion: capability });
  downloadRuntime.ownedObjectUrls.clear();
  resetExpectedDownloads();
  vi.restoreAllMocks();
});

const save = async (body = {}, sender: Parameters<typeof handleBlobDownload>[1] = { tab }) => {
  const respond = vi.fn();
  await handleBlobDownload(
    {
      type: MESSAGE_TYPES.BLOB_DOWNLOAD,
      body: { blob: new Blob(["x"], { type: "text/plain" }), url, filename: "report.txt", ...body },
    },
    sender,
    respond,
  );
  return respond.mock.calls[0]![0].body.status;
};

test("saves a routed blob and owns its object URL until the download ends", async () => {
  await expect(save()).resolves.toBe("started");
  expect(BrowserDownloadRouting.route).toHaveBeenCalledWith({
    url,
    filename: "report.txt",
    mime: "text/plain",
    referrer: tab.url,
    pageUrl: tab.url,
  });
  expect(browser.downloads.download).toHaveBeenCalledWith({
    url: "blob:moz-extension://save-in/1",
    filename: "AI/report.txt",
    conflictAction: "uniquify",
  });
  expect(downloadRuntime.ownedObjectUrls.get(7)).toBe("blob:moz-extension://save-in/1");
});

test("names an unnamed file from its URL and type", async () => {
  await save({ filename: "" });
  expect(BrowserDownloadRouting.route).toHaveBeenLastCalledWith(
    expect.objectContaining({ filename: "0b0d4c1e.txt" }),
  );
  await save({ filename: "", blob: new Blob(["x"]) });
  expect(BrowserDownloadRouting.route).toHaveBeenLastCalledWith(
    expect.objectContaining({ filename: "0b0d4c1e" }),
  );
});

test("stops expecting a download the browser never announced", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(downloadPorts.history, "add").mockReturnValue(null);
    await expect(save()).resolves.toBe("started");
    expect(findExpectedDownload("blob:moz-extension://save-in/1", undefined)).toBeDefined();
    await vi.advanceTimersByTimeAsync(10000);
    expect(findExpectedDownload("blob:moz-extension://save-in/1", undefined)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

test("a rejected download releases the blob and hands the file back", async () => {
  vi.mocked(browser.downloads.download).mockRejectedValue(new Error("illegal characters"));
  await expect(save()).resolves.toBe("failed");
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:moz-extension://save-in/1");
});

test.each([
  ["another origin's blob", { url: "blob:https://other.test/id" }, { tab }],
  ["a non-blob URL", { url: "https://claude.ai/file" }, { tab }],
  ["a private tab", {}, { tab: { ...tab, incognito: true } }],
  ["a sender without a page", {}, {}],
])("leaves %s to the browser", async (_label, body, sender) => {
  await expect(save(body, sender)).resolves.toBe("skipped");
  expect(browser.downloads.download).not.toHaveBeenCalled();
});

test("leaves files to the browser when off, filtered out, or unmatched", async () => {
  options.routeBlobDownloadsFirefox = false;
  await expect(save()).resolves.toBe("skipped");
  Object.assign(options, {
    routeBlobDownloadsFirefox: true,
    browserDownloadFiltersEnabled: true,
    browserDownloadExcludeFilter: "blob:https://claude.ai/*",
  });
  await expect(save()).resolves.toBe("skipped");
  options.browserDownloadFiltersEnabled = false;
  vi.mocked(BrowserDownloadRouting.route).mockResolvedValue(null);
  await expect(save()).resolves.toBe("skipped");
  expect(browser.downloads.download).not.toHaveBeenCalled();
});

test("accepts real blobs from internal senders only", () => {
  const message = (blob: unknown) => ({
    type: MESSAGE_TYPES.BLOB_DOWNLOAD,
    body: { blob, url, filename: "report.txt" },
  });
  expect(isInternalMessage(message(new Blob()))).toBe(true);
  expect(isInternalMessage(message({}))).toBe(false);
  expect(isExternalMessage(message(new Blob()))).toBe(false);
});
