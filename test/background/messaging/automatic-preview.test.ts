import { browserTab } from "../../support/webextension-host.fixture.ts";
import { handleAutomaticPreview } from "../../../src/background/messaging/automatic-preview.ts";
import { options } from "../../../src/config/options-data.ts";
import { parseRulesCollecting } from "../../../src/routing/rule-parser.ts";
import { MESSAGE_TYPES, SKIP_SAVED_SOURCES } from "../../../src/shared/constants.ts";
import {
  PREVIEW_LIMIT,
  type PreviewScan,
  type PreviewSource,
} from "../../../src/shared/automatic-preview.ts";
import * as history from "../../../src/background/history.ts";
import * as media from "../../../src/background/script-media-collector.ts";
import * as session from "../../../src/shared/session-state.ts";
import { AUTOMATIC_SAVE_BUDGET_SESSION_KEY } from "../../../src/shared/storage-keys.ts";
import { automaticBudgetKey } from "../../../src/automation/automatic-save-budget.ts";

const pageUrl = "https://site.test/gallery";
const tab = { id: 4, url: pageUrl, title: "Gallery" };
const target = { tabId: 4, pageUrl };
const sender = { id: browser.runtime.id, url: browser.runtime.getURL("options.html") };
const source = (file: string): PreviewSource => ({
  url: "https://cdn.test/" + file,
  kind: "image",
  css: [],
});
const scan = (...sources: PreviewSource[]): PreviewScan => ({
  pageUrl,
  pageTitle: tab.title,
  visitStart: 100,
  seen: [],
  sources,
  text: [],
  truncated: false,
});
const request = async (body?: typeof target, from = sender) => {
  const respond = vi.fn();
  await handleAutomaticPreview(
    { type: MESSAGE_TYPES.AUTOMATIC_PREVIEW, ...(body ? { body } : {}) },
    from,
    respond,
  );
  return respond.mock.calls[0]?.[0].body;
};
const configure = (...rules: string[]) => {
  const parsed = parseRulesCollecting(
    rules.map((rule) => "context: ^auto$\npageurl: site\n" + rule).join("\n\n"),
  );
  expect(parsed.errors).toEqual([]);
  options.filenamePatterns = parsed.rules;
};
beforeEach(() => {
  vi.spyOn(browser.tabs, "query").mockResolvedValue([
    browserTab(tab),
    browserTab({ id: 5, url: "https://private.test/", incognito: true }),
    browserTab({ id: 6, url: "about:blank" }),
    browserTab({ id: 7, url: "https://disabled.test/" }),
    browserTab({ id: 8, url: "http://other.test/" }),
  ]);
  vi.spyOn(browser.tabs, "sendMessage").mockResolvedValue(scan());
  Object.assign(options, {
    autoDownloadEnabled: false,
    autoDownloadPausedSites: "*://site.test/*",
    perSiteDisableList: "*://disabled.test/*",
    autoDownloadMaxPerPage: 2,
    autoDownloadScriptMedia: false,
    skipSavedSources: "never",
    autoDownloadLinks: false,
  });
  configure("sourcekind: image\ninto: pics/");
});
afterEach(() => vi.restoreAllMocks());
test("only extension pages can select a regular, enabled tab with the same page", async () => {
  expect(await request(target, { ...sender, url: pageUrl })).toEqual({ preview: null });
  expect(browser.tabs.query).not.toHaveBeenCalled();
  expect(await request()).toEqual({ tabs: [tab, { id: 8, title: "", url: "http://other.test/" }] });
  expect(await request({ ...target, pageUrl: "https://changed.test/" })).toEqual({ preview: null });
  expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
  vi.mocked(browser.tabs.sendMessage)
    .mockResolvedValueOnce({ ...scan(), pageUrl: "https://changed.test/" })
    .mockResolvedValueOnce({ ...scan(), seen: [2] })
    .mockResolvedValueOnce(scan({ ...source("a"), css: [[""]] }))
    .mockRejectedValueOnce(new Error("closed"));
  for (let i = 0; i < 4; i++) expect(await request(target)).toEqual({ preview: null });
});
test("projects first matches, visit usage and disabled sources without downloading", async () => {
  configure("sourceurl: skip\nexclude: true", "sourceurl: png\nrename: cat -> kitten\ninto: pics/");
  const fetch = vi.spyOn(globalThis, "fetch");
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({
    ...scan(
      source("skip.png"),
      source("a.jpg"),
      { ...source("off.png"), channel: "anchor" },
      source("seen.png"),
      source("cat.png#one"),
      source("cat.png#two"),
      source("next.png"),
    ),
    seen: [source("seen.png").url],
  });
  const { preview } = await request(target);
  expect(preview).toMatchObject({
    enabled: false,
    paused: true,
    visitRemaining: 1,
    remaining: 6,
    nextAt: null,
    rows: [
      { reason: "excluded" },
      { reason: "unmatched" },
      { reason: "disabled" },
      { reason: "seen" },
      { reason: "save", path: "pics/kitten.png" },
      { reason: "visit" },
    ],
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(browser.downloads.download).not.toHaveBeenCalled();
});
test("checks History after rewriting, excluding incomplete entries and retaining legacy ones", async () => {
  options.skipSavedSources = SKIP_SAVED_SOURCES.AUTOMATIC;
  configure(
    "sourceurl: thumb\nfetch: https://cdn.test/full.jpg\ninto: pics/",
    "sourcekind: image\ninto: pics/",
  );
  vi.spyOn(history, "getHistoryEntries").mockResolvedValue([
    { url: source("full.jpg").url, id: "old" },
    { url: source("legacy.jpg").url },
    { url: source("new.jpg").url, status: "failed" },
  ]);
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue(
    scan(source("thumb.jpg"), source("legacy.jpg"), source("new.jpg")),
  );
  expect((await request(target)).preview.rows).toMatchObject([
    { reason: "duplicate", historyId: "old", path: "pics/full.jpg" },
    { reason: "duplicate" },
    { reason: "save" },
  ]);
});
test("shows exhaustion for buffered media without reserving another slot", async () => {
  options.autoDownloadScriptMedia = true;
  vi.spyOn(media, "automaticScriptMediaForTab").mockResolvedValue([
    { ...source("movie"), at: 200 },
    { url: "blob:https://site.test/id", kind: "image", at: 201 },
  ]);
  vi.spyOn(session, "getSession").mockResolvedValue({
    [AUTOMATIC_SAVE_BUDGET_SESSION_KEY]: {
      [automaticBudgetKey(tab)]: { count: 6, start: Date.now(), previous: 0, logged: false },
    },
  });
  expect((await request(target)).preview).toMatchObject({
    remaining: 0,
    nextAt: expect.any(Number),
    rows: [{ reason: "budget" }],
  });
  options.filenamePatterns = "";
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue(
    scan(...Array.from({ length: PREVIEW_LIMIT }, (_, index) => source(String(index)))),
  );
  const { preview } = await request(target);
  expect(preview.truncated).toBe(true);
  expect(preview.rows).toHaveLength(PREVIEW_LIMIT);
  expect(preview.rows[0].reason).toBe("unmatched");
});
test("keeps inline data out of displayed addresses", async () => {
  options.autoDownloadDataUrls = true;
  options.appendMimeExtension = true;
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue(
    scan({ ...source("one"), url: "data:image/png;base64,c2VjcmV0" }),
  );
  const { preview } = await request(target);
  expect(preview.rows).toMatchObject([{ reason: "save", path: "pics/download.png" }]);
  expect(JSON.stringify(preview)).not.toContain("c2VjcmV0");
});

test("refuses an empty fetch host and accepts an unchanged address", async () => {
  options.appendMimeExtension = false;
  configure(
    "sourceurl: /(z?)small[.]png$\ncapturegroups: sourceurl\nfetch: https://:$1:/orig.png\ninto: full/",
    "sourceurl: same\nfetch: https://cdn.test/same.png\ninto: kept/",
  );
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue(
    scan(source("small.png"), source("same.png")),
  );
  expect((await request(target)).preview.rows).toMatchObject([
    { reason: "invalid" },
    { reason: "save", path: "kept/same.png" },
  ]);
});

test("keeps unsupported addresses visible as skipped without sending inline bytes to Options", async () => {
  options.autoDownloadDataUrls = false;
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue(
    scan({ ...source("one"), url: "data:image/png;base64,c2VjcmV0" }),
  );
  const { preview } = await request(target);
  expect(preview.rows).toMatchObject([{ reason: "disabled" }]);
  expect(JSON.stringify(preview)).not.toContain("c2VjcmV0");
});

test("a buffered video cannot borrow CSS evidence from an image at the same address", async () => {
  options.autoDownloadScriptMedia = true;
  configure("sourcekind: video\ncss: img\ninto: incorrect/", "sourcekind: image\ninto: gallery/");
  const image = { ...source("asset.mp4"), css: [["img"]] };
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue(scan(image));
  vi.spyOn(media, "automaticScriptMediaForTab").mockResolvedValue([
    { url: image.url, kind: "video", at: 110 },
  ]);
  expect((await request(target)).preview.rows).toMatchObject([
    { reason: "save", path: "gallery/asset.mp4" },
  ]);
});

test("replays buffered media after page matches without using their CSS or spending their slots", async () => {
  options.autoDownloadScriptMedia = true;
  options.autoDownloadMaxPerPage = 1;
  configure(
    "sourcekind: video\ncss: img\ninto: incorrect/",
    "sourcekind: video\ninto: video/",
    "sourceurl: still\ninto: gallery/",
  );
  const image = { ...source("asset.mp4"), css: [["img"]] };
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue(scan(image, source("still.png")));
  vi.spyOn(media, "automaticScriptMediaForTab").mockResolvedValue([
    { url: image.url, kind: "video", at: 110 },
  ]);
  expect((await request(target)).preview.rows).toMatchObject([
    { reason: "save", path: "gallery/still.png" },
    { reason: "visit", path: "video/asset.mp4" },
  ]);
});

test("requires the declared page title before rechecking the browser's tab title", async () => {
  configure("sourcekind: image\npagetitle: Gallery\ninto: gallery/");
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({
    ...scan(source("photo.jpg")),
    pageTitle: "",
  });
  expect((await request(target)).preview.rows).toMatchObject([{ reason: "unmatched" }]);
  configure("sourcekind: image\npagetitle: Original\ninto: gallery/");
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({
    ...scan(source("photo.jpg")),
    pageTitle: "Original",
  });
  expect((await request(target)).preview.rows).toMatchObject([{ reason: "unmatched" }]);
});

test("a disabled origin cannot move a later eligible source ahead of the visit limit", async () => {
  options.autoDownloadMaxPerPage = 1;
  options.autoDownloadBackgrounds = true;
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue(
    scan({ ...source("later.png"), channel: "anchor" }, source("first.png"), {
      ...source("later.png"),
      channel: "background",
    }),
  );
  expect((await request(target)).preview.rows).toMatchObject([
    { reason: "save", path: "pics/first.png" },
    { reason: "visit", path: "pics/later.png" },
  ]);
});
