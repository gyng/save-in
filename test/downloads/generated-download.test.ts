import { configureBackgroundPorts } from "../../src/background/ports.ts";
import { options } from "../../src/config/options-data.ts";
import {
  isGeneratedDownload,
  removeReplacedDownload,
  rerouteGeneratedDownload,
} from "../../src/downloads/blob-browser-download.ts";
import { BrowserDownloadRouting } from "../../src/downloads/browser-downloads.ts";
import { downloadRuntime } from "../../src/downloads/download-runtime-instance.ts";
import {
  findExpectedDownload,
  resetExpectedDownloads,
} from "../../src/downloads/expected-downloads.ts";
import { readPageBlob } from "../../src/downloads/page-blob.ts";
import { WEB_EXTENSION_CAPABILITIES } from "../../src/platform/chrome-detector.ts";

vi.mock("../../src/downloads/page-blob.ts", () => ({ readPageBlob: vi.fn() }));
const readFile = vi.mocked(readPageBlob);

configureBackgroundPorts();

const OBJECT_URL = "blob:moz-extension://save-in/1";
const native = {
  id: 5,
  url: "blob:https://site.test/id",
  filename: "/Downloads/report.txt",
  startTime: "2026-01-01T00:00:00.000Z",
};
const page = { id: 1, url: "https://site.test/app", incognito: false };
const previous = { ...options };
const capability = WEB_EXTENSION_CAPABILITIES.downloadFilenameSuggestion;
let copy: { id: number; filename: string };
const removeFile = vi.fn(async () => {});
const erase = vi.fn(async () => [5]);
const search = vi.fn();
const query = vi.fn();

beforeEach(() => {
  Object.assign(options, { routeBlobDownloadsFirefox: true, perSiteDisableList: "" });
  Object.assign(WEB_EXTENSION_CAPABILITIES, { downloadFilenameSuggestion: false });
  copy = { id: 9, filename: "/Downloads/sorted/report.txt" };
  removeFile.mockClear();
  erase.mockClear();
  search
    .mockReset()
    .mockImplementation(async ({ id }: { id: number }) => (id === 9 ? [copy] : [native]));
  readFile.mockReset().mockImplementation(async (_target, _signal, onChunk) => {
    await onChunk?.(Uint8Array.of(120), "eA==");
    return { size: 1, mime: "text/plain" };
  });
  query.mockReset().mockResolvedValue([page]);
  Object.assign(browser, { tabs: { ...browser.tabs, query } });
  Object.assign(browser.downloads, {
    download: vi.fn(async () => 9),
    cancel: vi.fn(() => Promise.reject(new Error("already complete"))),
    removeFile,
    erase,
    search,
  });
  URL.createObjectURL = vi.fn(() => OBJECT_URL);
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(BrowserDownloadRouting, "route").mockResolvedValue("sorted/report.txt");
});

afterEach(() => {
  Object.assign(options, previous);
  Object.assign(WEB_EXTENSION_CAPABILITIES, { downloadFilenameSuggestion: capability });
  downloadRuntime.ownedObjectUrls.clear();
  resetExpectedDownloads();
  vi.restoreAllMocks();
});

test("recognizes only a page's generated files while the option is on", () => {
  expect(isGeneratedDownload(native.url)).toBe(true);
  expect(isGeneratedDownload("https://site.test/file")).toBe(false);
  expect(isGeneratedDownload("blob:null/id")).toBe(false);
  options.routeBlobDownloadsFirefox = false;
  expect(isGeneratedDownload(native.url)).toBe(false);
});

const replaced = { downloadId: 5, url: native.url, startTime: native.startTime };

test("saves a routed copy that remembers what it replaces", async () => {
  await expect(rerouteGeneratedDownload(native)).resolves.toBe(true);
  expect(BrowserDownloadRouting.route).toHaveBeenCalledWith(
    expect.objectContaining({ filename: "report.txt", referrer: page.url }),
  );
  expect(findExpectedDownload(OBJECT_URL, undefined)?.record?.replacesDownload).toEqual(replaced);
  expect(removeFile).not.toHaveBeenCalled();

  resetExpectedDownloads();
  await rerouteGeneratedDownload({ ...native, startTime: undefined });
  expect(findExpectedDownload(OBJECT_URL, undefined)?.record?.replacesDownload).toEqual({
    downloadId: 5,
    url: native.url,
  });
});

test("removes the browser's file once the routed copy is complete", async () => {
  await removeReplacedDownload(9, replaced);
  expect(removeFile).toHaveBeenCalledWith(5);
  expect(erase).toHaveBeenCalledWith({ id: 5 });
});

test.each([
  ["both saves are one file", () => (copy.filename = "/downloads/REPORT.txt")],
  ["the routed copy is gone", () => search.mockResolvedValue([])],
  ["downloads cannot be read", () => search.mockRejectedValue(new Error("unavailable"))],
  [
    "its id now names another download",
    () =>
      search.mockImplementation(async ({ id }: { id: number }) =>
        id === 9 ? [copy] : [{ ...native, startTime: "2026-02-02T00:00:00.000Z" }],
      ),
  ],
])("keeps the browser's file when %s", async (_label, arrange) => {
  arrange();
  await removeReplacedDownload(9, replaced);
  expect(browser.downloads.cancel).not.toHaveBeenCalled();
  expect(removeFile).not.toHaveBeenCalled();
  expect(erase).not.toHaveBeenCalled();
});

test("leaves the download alone when no rule matches", async () => {
  vi.mocked(BrowserDownloadRouting.route).mockResolvedValue(null);
  await expect(rerouteGeneratedDownload(native)).resolves.toBe(false);
  expect(browser.downloads.download).not.toHaveBeenCalled();
});

test("keeps an ordinary file whose second request returned something else", async () => {
  const url = "https://site.test/export";
  const sizes = (original: number, copied: number) =>
    search.mockImplementation(async ({ id }: { id: number }) =>
      id === 9 ? [{ ...copy, fileSize: copied }] : [{ ...native, url, fileSize: original }],
    );
  sizes(4, 13);
  await removeReplacedDownload(9, { ...replaced, url });
  expect(removeFile).not.toHaveBeenCalled();

  sizes(4, 4);
  await removeReplacedDownload(9, { ...replaced, url });
  expect(removeFile).toHaveBeenCalledWith(5);
});

test("leaves a file alone when its rule keeps it in place", async () => {
  vi.mocked(BrowserDownloadRouting.route).mockResolvedValue("report.txt");
  options.conflictAction = "uniquify";
  await expect(rerouteGeneratedDownload(native)).resolves.toBe(false);
  expect(browser.downloads.download).not.toHaveBeenCalled();

  // Overwriting cannot collide, and may be meant to replace an older file.
  options.conflictAction = "overwrite";
  await expect(rerouteGeneratedDownload(native)).resolves.toBe(true);
});

test("prefers the tab used last and never works around an excluded one", async () => {
  const older = { ...page, id: 2, url: "https://site.test/older", lastAccessed: 10 };
  const newer = { ...page, id: 3, url: "https://site.test/newer", lastAccessed: 20 };
  query.mockResolvedValue([page, older, newer]);
  await expect(rerouteGeneratedDownload(native)).resolves.toBe(true);
  expect(readFile.mock.calls.map(([{ tabId }]) => tabId)).toEqual([3]);
  expect(BrowserDownloadRouting.route).toHaveBeenCalledWith(
    expect.objectContaining({ pageUrl: newer.url }),
  );

  readFile.mockClear();
  options.perSiteDisableList = "*://site.test/newer";
  await expect(rerouteGeneratedDownload(native)).resolves.toBe(false);
  expect(readFile).not.toHaveBeenCalled();
});

test("asks only eligible pages of the file's own site", async () => {
  query.mockResolvedValue([
    { url: page.url },
    { id: 2 },
    { ...page, id: 3, incognito: true },
    { ...page, id: 4, url: "https://other.test/" },
    { ...page, id: 6, url: "about:blank" },
    { ...page, id: 7 },
    { ...page, id: 8 },
  ]);
  readFile.mockRejectedValueOnce(new Error("no longer available"));
  await expect(rerouteGeneratedDownload(native)).resolves.toBe(true);
  expect(readFile.mock.calls.map(([{ tabId }]) => tabId)).toEqual([7, 8]);

  readFile.mockClear();
  query.mockRejectedValue(new Error("unavailable"));
  await expect(rerouteGeneratedDownload(native)).resolves.toBe(false);
  expect(readFile).not.toHaveBeenCalled();
});
