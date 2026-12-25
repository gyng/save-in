// Pure history-table helpers extracted from options.ts (history-model.ts).
import { AUTOMATIC_CONTEXT } from "../../../src/routing/automatic-rule.ts";
import { historyTypeLabel } from "../../../src/options/history/history-messages.ts";
import {
  formatBytes,
  formatHistoryDisplayTime,
  formatHistoryTime,
  relativeHistoryTime,
  historyFilename,
  historyFolder,
  historyCsv,
  historyTsv,
  HISTORY_COLUMNS,
  localizeHistoryColumns,
  historyRow,
  historyDebuggerState,
  historyStatus,
  historyType,
  paginateHistory,
  historyDateRange,
  localHistoryDate,
  progressCell,
  statusClass,
  statusLabel,
} from "../../../src/options/history/history-model.ts";
import { normalizeHistoryEntry } from "../../../src/shared/history-normalization.ts";
import { parseRulesCollecting } from "../../../src/routing/rule-parser.ts";
import { traceRules } from "../../../src/routing/router.ts";
import { MAX_CSS_SELECTOR_LENGTH } from "../../../src/shared/css-selector-attestation.ts";

test("missing legacy timestamps render as blank", () => {
  expect(formatHistoryDisplayTime()).toBe("");
  expect(formatHistoryDisplayTime("not-a-date")).toBe("not-a-date");
  expect(formatHistoryTime()).toBe("");
  expect(formatHistoryTime("not-a-date")).toBe("not-a-date");
  expect(relativeHistoryTime()).toBe("");
  expect(relativeHistoryTime("not-a-date")).toBe("");
  expect(localHistoryDate()).toBe("");
  expect(localHistoryDate("not-a-date")).toBe("");
});

test("date-only legacy timestamps retain their calendar date in every timezone", () => {
  expect(localHistoryDate("2024-01-02")).toBe("2024-01-02");
  expect(localHistoryDate("2024-02-30")).toBe("");
  expect(localHistoryDate("2000-02-29")).toBe("2000-02-29");
  expect(localHistoryDate("1900-02-29")).toBe("");
  expect(localHistoryDate("2024-13-01")).toBe("");
});

test("history timestamps use ISO text and relative labels", () => {
  const instant = new Date("2024-01-01T00:00:00Z");
  const offsetMinutes = -instant.getTimezoneOffset();
  const offsetSign = offsetMinutes >= 0 ? "+" : "-";
  const offsetHours = String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, "0");
  const offsetRemainder = String(Math.abs(offsetMinutes) % 60).padStart(2, "0");
  const expectedPrefix = [
    instant.getFullYear(),
    String(instant.getMonth() + 1).padStart(2, "0"),
    String(instant.getDate()).padStart(2, "0"),
  ].join("-");
  const expected = `${expectedPrefix}T${String(instant.getHours()).padStart(2, "0")}:${String(instant.getMinutes()).padStart(2, "0")}:${String(instant.getSeconds()).padStart(2, "0")}.000${offsetSign}${offsetHours}:${offsetRemainder}`;
  expect(formatHistoryTime(instant.toISOString())).toBe(expected);
  expect(formatHistoryDisplayTime(instant.toISOString())).not.toContain("T00:00:00");
  expect(relativeHistoryTime("2024-01-01T11:59:00Z", Date.parse("2024-01-01T12:00:00Z"))).toContain(
    "minute",
  );
  const noon = Date.parse("2024-01-01T12:00:00Z");
  expect(relativeHistoryTime("2024-01-01T11:59:45Z", noon)).toContain("second");
  expect(relativeHistoryTime("2024-01-01T09:00:00Z", noon)).toContain("hour");
  expect(relativeHistoryTime("2023-12-29T00:00:00Z", noon)).toContain("day");
});

test("history timestamps preserve negative timezone offsets", () => {
  const timezone = vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(90);
  expect(formatHistoryTime("2024-01-01T00:00:00Z").endsWith("-01:30")).toBe(true);
  timezone.mockRestore();
});

test("reconstructs a compact route-debugger input from current and legacy History fields", () => {
  expect(
    historyDebuggerState({
      timestamp: "2024-01-01T00:00:00Z",
      initiatedAt: "2024-01-02T03:04:05Z",
      finalFullPath: "saved/fallback.jpg",
      url: "https://download.test/final.jpg",
      info: {
        sourceUrl: "https://cdn.test/original.jpg",
        pageUrl: "https://page.test/gallery",
        context: "LINK",
      },
      private: true,
      variables: {
        initialfilename: "original.jpg",
        pagetitle: "Gallery",
        frameurl: "https://page.test/frame",
        referrerurl: "https://page.test/previous",
        linktext: "Original image",
        linktitle: "View original",
        linkdownload: "original.jpg",
        alttext: "original.jpg",
        pagetext: "example_author",
        selection: "legacy selection",
        mediatype: "image",
        sourcekind: "image",
        mime: "image/jpeg",
        gesture: "double-left-click",
        keys: "Shift+Ctrl",
        menuindex: "2",
        comment: "Pictures",
        counter: "7",
        sha256: "abc123",
      },
    }),
  ).toEqual({
    info: {
      filename: "original.jpg",
      sourceUrl: "https://cdn.test/original.jpg",
      pageUrl: "https://page.test/gallery",
      context: "LINK",
      frameUrl: "https://page.test/frame",
      referrerUrl: "https://page.test/previous",
      linkText: "Original image",
      linkTitle: "View original",
      linkDownload: "original.jpg",
      altText: "original.jpg",
      pageText: "example_author",
      selectionText: "legacy selection",
      mediaType: "image",
      mime: "image/jpeg",
      menuIndex: "2",
      comment: "Pictures",
      sha256: "abc123",
      sourceKind: "image",
      gesture: "double-left-click",
      clickKeys: "ctrl+shift",
      counter: 7,
      now: "2024-01-02T03:04:05Z",
      currentTab: {
        title: "Gallery",
        url: "https://page.test/gallery",
        incognito: true,
      },
    },
  });

  expect(
    historyDebuggerState({
      finalFullPath: "legacy/report.pdf",
      variables: { counter: "not-a-counter", sourcekind: "unknown" },
    }),
  ).toEqual({ info: { filename: "report.pdf" } });

  expect(historyDebuggerState({ private: true })).toEqual({
    info: { currentTab: { incognito: true } },
  });
  expect(historyDebuggerState({ variables: { pagetitle: "Title only" } })).toEqual({
    info: { currentTab: { title: "Title only" } },
  });
  expect(historyDebuggerState({})).toEqual({ info: {} });
});

describe("Debug this save replays page text against the selector that captured it", () => {
  // R1 names saves by .author, R2 by .title. The page had a .title but no
  // .author, so the save went to R2; the replay must not hand R1 the title.
  const rules = parseRulesCollecting(
    "pagetext: .author\ninto: authors/:pagetext:/:filename:\n\npagetext: .title\ninto: titles/:pagetext:/:filename:",
  ).rules;
  const replay = (variables: Record<string, string>) => {
    const { info } = historyDebuggerState({
      finalFullPath: "titles/A title/cat.jpg",
      info: { pageUrl: "https://page.test/post", context: "LINK" },
      variables: { filename: "cat.jpg", pagetext: "A title", ...variables },
    });
    // Undated, so the wire's ISO string never reaches the trace's Date field.
    return { info, trace: traceRules(rules, { ...info, now: undefined }) };
  };

  test("a recorded selector traces the rule that saved the file", async () => {
    const { info, trace } = replay({ pagetextselector: ".title" });
    expect(info.pageTextSelector).toBe(".title");
    await expect(trace).resolves.toMatchObject({
      selectedRule: 2,
      finalPath: "titles/A title/cat.jpg",
    });
  });

  test("a row recorded before the selector keeps offering its text to every rule", async () => {
    const { info, trace } = replay({});
    expect(info).not.toHaveProperty("pageTextSelector");
    await expect(trace).resolves.toMatchObject({ selectedRule: 1 });
  });

  test("a selector without text, or one too long to be a selector, is not replayed", () => {
    expect(
      historyDebuggerState({ variables: { pagetextselector: ".title" } }).info,
    ).not.toHaveProperty("pageTextSelector");
    expect(
      replay({ pagetextselector: "x".repeat(MAX_CSS_SELECTOR_LENGTH + 1) }).info,
    ).not.toHaveProperty("pageTextSelector");
  });
});

test("CSV export includes all flattened history fields and escapes values", () => {
  const csv = historyCsv([
    {
      timestamp: "2024-01-01",
      finalFullPath: 'docs/a,"b".txt',
      info: { context: "PAGE", sourceUrl: "https://example.test/a" },
      downloadId: 7,
    },
  ]);

  expect(csv).toContain('"Started","File","Folder","Status"');
  expect(csv).toContain('"a,""b"".txt"');
  expect(csv).toContain('"7"');
});

test("TSV export includes every flattened field and strips embedded tabs/newlines", () => {
  const tsv = historyTsv([{ finalFullPath: "docs/a\tb\r\n.txt", variables: { title: "x" } }]);
  expect(tsv.split("\n")[0]).toContain("Variables");
  expect(tsv).not.toContain("a\tb");
  expect(tsv).not.toContain("b\r");
  expect(tsv).toContain("title=x");
});

test("spreadsheet exports neutralize formula-leading history values", () => {
  const entries = [
    { finalFullPath: "downloads/=2+2.csv" },
    { finalFullPath: "downloads/@SUM(1,1).csv" },
    { finalFullPath: "downloads/＝2+2.csv" },
  ];

  const csv = historyCsv(entries);
  const tsv = historyTsv(entries);

  expect(csv).toContain('"\'=2+2.csv"');
  expect(csv).toContain('"\'@SUM(1,1).csv"');
  expect(csv).toContain('"\'＝2+2.csv"');
  expect(tsv).toContain("\t'=2+2.csv\t");
  expect(tsv).toContain("\t'@SUM(1,1).csv\t");
  expect(tsv).toContain("\t'＝2+2.csv\t");
});

test("history columns prioritize user outcomes over implementation metadata", () => {
  expect(HISTORY_COLUMNS.slice(0, 4).map(({ key }) => key)).toEqual([
    "time",
    "file",
    "folder",
    "status",
  ]);
  expect(HISTORY_COLUMNS.find(({ key }) => key === "index")?.defaultVisible).toBe(false);
  expect(HISTORY_COLUMNS.find(({ key }) => key === "source")?.defaultVisible).toBe(true);
  expect(HISTORY_COLUMNS.find(({ key }) => key === "mechanism")?.defaultVisible).toBe(false);
  expect(HISTORY_COLUMNS.map(({ key }) => key)).toContain("fullPath");
  expect(HISTORY_COLUMNS.map(({ key }) => key)).toContain("downloadId");
  expect(HISTORY_COLUMNS.find(({ key }) => key === "menuItem")?.defaultVisible).toBe(false);
  expect(HISTORY_COLUMNS.find(({ key }) => key === "variables")?.defaultVisible).toBe(false);
});

test("history column localization falls back field by field", () => {
  const localized = localizeHistoryColumns((key) =>
    key === "historyColumnFile" ? "Localized file" : "",
  );
  const fallback = localizeHistoryColumns(() => "");
  expect(localized.find(({ key }) => key === "file")?.label).toBe("Localized file");
  expect(localized.find(({ key }) => key === "time")?.label).toBe("Started");
  expect(fallback.find(({ key }) => key === "file")?.label).toBe("File");
  expect(fallback.find(({ key }) => key === "index")?.label).toBe("#");
});

describe("history row flatteners", () => {
  test("filename / folder split a full path", () => {
    expect(historyFilename("a/b/c.png")).toBe("c.png");
    expect(historyFilename("a/b/")).toBe("a/b/");
    expect(historyFilename("")).toBe("(unnamed)");
    expect(historyFolder("a/b/c.png")).toBe("a/b");
    expect(historyFolder("c.png")).toBe(".");
    expect(historyFolder("")).toBe("");
  });

  // A tracked browser download stores the browser's absolute on-disk path,
  // which is backslash-separated on Windows.
  test("filename / folder split a Windows path", () => {
    expect(historyFilename("C:\\Users\\me\\Downloads\\cat.png")).toBe("cat.png");
    expect(historyFolder("C:\\Users\\me\\Downloads\\cat.png")).toBe("C:\\Users\\me\\Downloads");
    expect(historyFilename("C:\\Downloads\\")).toBe("C:\\Downloads\\");
  });

  test("type maps media->image and lowercases, defaults empty", () => {
    expect(historyType({ info: { context: "MEDIA" } })).toBe("image");
    expect(historyType({ info: { context: "LINK" } })).toBe("link");
    expect(historyType({ info: { context: "browser" } })).toBe("");
    expect(historyType({})).toBe("");
    // legacy entries kept the whole state
    expect(historyType({ state: { info: { context: "PAGE" } } })).toBe("page");
  });

  // An unlabelled type falls through to its raw lowercase context, so every
  // type historyType can produce needs an entry.
  test("labels every type it can produce, including automatic saves", () => {
    const automatic = historyType({ info: { context: AUTOMATIC_CONTEXT } });
    expect(automatic).toBe("auto");
    expect(historyTypeLabel(automatic)).not.toBe(automatic);
    // The routing badge already names this concept in every locale.
    expect(historyTypeLabel(automatic)).toBe("Translated<autoDownloadRoutingBadge>");
  });

  test("status defaults legacy entries to complete; labels/classes", () => {
    expect(historyStatus({})).toBe("complete");
    expect(statusLabel("complete")).toBe("Saved");
    expect(statusLabel("pending")).toBe("Saving…");
    expect(statusLabel("failed")).toBe("Failed");
    expect(statusLabel("NETWORK_FAILED")).toBe("Network failed");
    expect(statusLabel("CRASH")).toBe("Download failed");
    expect(statusLabel("RULE_EXCLUDED", (key) => `Translated<${key}>`)).toBe(
      "Translated<routeActionExcluded>",
    );
    expect(statusLabel("FILE_NO_SPACE")).toBe("Not enough disk space");
    expect(statusLabel("OTHER_THING")).toBe("other thing");
    expect(
      statusLabel("USER_CANCELED", (key) => (key === "historyStatusCanceled" ? "Stopped" : "")),
    ).toBe("Stopped");
    expect(statusClass("complete")).toBe("status-ok");
    expect(statusClass("pending")).toBe("status-pending");
    expect(statusClass("SERVER_FORBIDDEN")).toBe("status-fail");
    expect(statusLabel("undone")).toBe("Undone");
    expect(statusClass("undone")).toBe("status-undone");
    expect(statusLabel("moved")).toBe("Moved");
    expect(statusClass("moved")).toBe("status-moved");
    expect(statusClass("RULE_EXCLUDED")).toBe("status-excluded");
    // Skipping an existing file is the user's choice, not a failure.
    expect(statusLabel("CONFLICT_SKIPPED")).toBe("Already exists");
    expect(statusClass("CONFLICT_SKIPPED")).toBe("status-excluded");
    // So is closing a Save As dialog or stopping a save.
    expect(statusClass("USER_CANCELED")).toBe("status-canceled");
  });

  test("deliberate outcomes filter on their own, not as failures", () => {
    const entries = [
      { id: "a", status: "undone", timestamp: "2024-01-01T00:00:00Z" },
      { id: "m", status: "moved", timestamp: "2024-01-01T00:00:00Z" },
      { id: "x", status: "RULE_EXCLUDED", timestamp: "2024-01-01T00:00:00Z" },
      { id: "s", status: "CONFLICT_SKIPPED", timestamp: "2024-01-01T00:00:00Z" },
      { id: "c", status: "USER_CANCELED", timestamp: "2024-01-01T00:00:00Z" },
      { id: "b", status: "SERVER_FORBIDDEN", timestamp: "2024-01-01T00:00:00Z" },
    ];
    expect(paginateHistory(entries, { statusFilter: "failed" }).matchCount).toBe(1);
    expect(paginateHistory(entries, { statusFilter: "undone" }).matchCount).toBe(1);
    expect(paginateHistory(entries, { statusFilter: "moved" }).matchCount).toBe(1);
    expect(paginateHistory(entries, { statusFilter: "RULE_EXCLUDED" }).matchCount).toBe(1);
    expect(paginateHistory(entries, { statusFilter: "CONFLICT_SKIPPED" }).matchCount).toBe(1);
    expect(paginateHistory(entries, { statusFilter: "USER_CANCELED" }).matchCount).toBe(1);
  });

  test("row flattens an entry to its table fields", () => {
    const row = historyRow({
      timestamp: "2024-01-01T00:00:00Z",
      finalFullPath: "cats/kitten.png",
      routed: true,
      info: { context: "MEDIA", sourceUrl: "https://x/k.png" },
      downloadId: 7,
      fileSize: 2048,
      mechanism: "fetch-downloads-api",
    });
    expect(row).toMatchObject({
      time: "2024-01-01T00:00:00Z",
      status: "complete",
      routed: "routed",
      type: "image",
      file: "kitten.png",
      folder: "cats",
      source: "Save In",
      url: "https://x/k.png",
      reroutable: false,
      downloadId: 7,
      size: 2048,
      mechanism: "Fetch + downloads API",
    });
  });

  test("a truncated data: URL round-trips through normalization and gates actions on downloadId, not the URL", () => {
    const displayUrl = `data:image/png;base64,${"A".repeat(100 - "data:image/png;base64,".length)}…`;
    const stored = {
      id: "h-data-1",
      status: "complete",
      finalFullPath: "inline/pic.png",
      downloadId: 12,
      url: displayUrl,
      info: { context: "AUTO", sourceUrl: displayUrl },
    };
    // Persisted, reloaded, then flattened for the table: the truncated form is a
    // plain string and survives unchanged.
    const normalized = normalizeHistoryEntry(stored);
    expect(normalized).not.toBeNull();
    const row = historyRow(normalized!);
    expect(row.url).toBe(displayUrl);
    // Undo and Show in folder gate on status === "complete" && downloadId (see
    // history-panel.ts); the URL is only ever a display/copy value, never used
    // to re-fetch. There is no re-download-by-URL action, so the truncated,
    // non-fetchable data: string cannot trigger a save.
    expect(row.status).toBe("complete");
    expect(row.downloadId).toBe(12);
    expect(row.url.endsWith("…")).toBe(true);
  });

  test("prefers initiation time and formats menu and variable details", () => {
    const row = historyRow({
      timestamp: "2024-01-01T00:00:01Z",
      initiatedAt: "2024-01-01T00:00:00Z",
      menu: { id: "save-2", title: "Research", path: "docs/research" },
      variables: { filename: "paper.pdf", pagetitle: "Example", empty: "" },
    });
    expect(row.time).toBe("2024-01-01T00:00:00Z");
    expect(row.menuItem).toBe("Research");
    expect(row.variables).toBe("filename=paper.pdf · pagetitle=Example");
  });

  test("labels opted-in private entries in the shared history", () => {
    const normalized = normalizeHistoryEntry({
      id: "private-1",
      private: true,
      url: "https://private.example/file.png",
    });

    expect(normalized?.private).toBe(true);
    expect(historyRow(normalized!)).toMatchObject({ source: "Save In", private: true });
    expect(historyCsv([normalized!])).toContain('"Save In (private)"');
  });

  test("normalizes legacy and browser-owned row fallbacks", () => {
    expect(
      historyRow({
        id: "history-1",
        url: "https://download.test/file",
        observedBrowserDownload: true,
        mechanism: "unknown" as never,
        menu: { path: "fallback/path" },
      }),
    ).toMatchObject({
      historyId: "history-1",
      source: "Browser",
      mechanism: "Browser download",
      url: "https://download.test/file",
      downloadId: null,
      size: null,
      menuItem: "fallback/path",
    });
    expect(
      historyRow({
        id: 2 as never,
        info: { context: "browser", pageUrl: "https://page.test" },
        menu: {},
      }),
    ).toMatchObject({
      historyId: null,
      source: "Browser",
      mechanism: "Browser download",
      url: "https://page.test",
      menuItem: "",
    });
    expect(
      historyRow({ mechanism: "firefox-replacement", menu: { id: "fallback-id" } }),
    ).toMatchObject({
      mechanism: "Firefox replacement",
      menuItem: "fallback-id",
    });
  });

  test("uses one reroute gate for legacy sources and display-only data URLs", () => {
    expect(
      historyRow({
        id: "legacy",
        status: "complete",
        downloadId: 8,
        info: { context: "CLICK" },
        state: { info: { sourceUrl: "https://legacy.test/file.png" } },
      }),
    ).toMatchObject({ url: "https://legacy.test/file.png", reroutable: true });
    expect(
      historyRow({
        id: "auto-data",
        status: "complete",
        downloadId: 9,
        url: "data:image/png;base64,AAAA…",
        info: { context: "CLICK" },
      }),
    ).toMatchObject({ reroutable: false });
    expect(
      historyRow({
        id: "short-auto-data",
        status: "complete",
        downloadId: 10,
        url: "data:text/plain,ok",
        info: { context: "AUTO" },
      }),
    ).toMatchObject({ reroutable: true });
  });

  test("formatBytes uses SI units", () => {
    expect(formatBytes(null)).toBe("");
    expect(formatBytes(-1)).toBe("");
    expect(formatBytes(Number.NaN)).toBe("");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1500)).toBe("1.5 KB");
    expect(formatBytes(2_500_000)).toBe("2.5 MB");
    expect(formatBytes(3_000_000_000)).toBe("3.00 GB");
  });

  test("progressCell shows a percentage when the total is known", () => {
    expect(progressCell({ bytesReceived: 512_000, totalBytes: 1_000_000 })).toEqual({
      label: "51%",
      title: "512.0 KB / 1.0 MB",
    });
  });

  test("progressCell falls back to the running byte count without a total", () => {
    expect(progressCell({ bytesReceived: 1500, totalBytes: 0 })).toEqual({
      label: "1.5 KB",
      title: "",
    });
  });

  test("progressCell tolerates a missing item", () => {
    expect(progressCell(undefined)).toEqual({ label: "0 B", title: "" });
  });
});

describe("paginateHistory", () => {
  const entries = [
    {
      timestamp: "2024-01-03",
      finalFullPath: "photos/one.png",
      info: { context: "MEDIA" },
      fileSize: 10,
    },
    {
      timestamp: "2024-01-02",
      finalFullPath: "docs/two.txt",
      status: "failed",
      info: { context: "PAGE" },
    },
    {
      timestamp: "2024-01-01",
      finalFullPath: "photos/three.png",
      info: { sourceUrl: "https://ex/3" },
    },
  ];

  test("returns all rows and total for an empty filter", () => {
    const { pageRows, matchCount, total } = paginateHistory(entries, {});
    expect(total).toBe(3);
    expect(matchCount).toBe(3);
    expect(pageRows).toHaveLength(3);
  });

  test("filters on file/folder/type/status/source substrings", () => {
    expect(paginateHistory(entries, { filter: "one" }).matchCount).toBe(1); // file
    expect(paginateHistory(entries, { filter: "photos" }).matchCount).toBe(2); // folder
    expect(paginateHistory(entries, { filter: "failed" }).matchCount).toBe(1); // status
    expect(paginateHistory(entries, { filter: "nope" }).matchCount).toBe(0);
  });

  test("facets filter by download source, status group, and type", () => {
    const browserEntry = {
      timestamp: "2024-01-04",
      finalFullPath: "browser.zip",
      status: "NETWORK_FAILED",
      info: { context: "browser" },
      observedBrowserDownload: true,
    };
    const privateEntry = {
      timestamp: "2024-01-05",
      finalFullPath: "private.png",
      private: true,
    };
    const faceted = [...entries, browserEntry, privateEntry];
    expect(paginateHistory(faceted, { sourceFilter: "browser" }).matchCount).toBe(1);
    expect(paginateHistory(faceted, { sourceFilter: "save-in" }).matchCount).toBe(4);
    expect(paginateHistory(faceted, { filter: "private" }).matchCount).toBe(1);
    expect(paginateHistory(faceted, { filter: "private-other" }).matchCount).toBe(0);
    expect(paginateHistory(faceted, { statusFilter: "failed" }).matchCount).toBe(2);
    expect(paginateHistory(faceted, { statusFilter: "pending" }).matchCount).toBe(0);
    expect(paginateHistory(faceted, { typeFilter: "image" }).matchCount).toBe(1);
  });

  test("filters inclusively by ISO calendar date", () => {
    expect(
      paginateHistory(entries, { dateFrom: "2024-01-02", dateTo: "2024-01-03" }).matchCount,
    ).toBe(2);
  });

  test("excludes timestamp-less entries from bounded date ranges", () => {
    const entry = { finalFullPath: "undated.txt" };

    expect(paginateHistory([entry], { dateFrom: "2024-01-01" }).matchCount).toBe(0);
    expect(paginateHistory([entry], { dateTo: "2024-01-01" }).matchCount).toBe(1);
  });

  test("filters by the user's local calendar day instead of the UTC date", () => {
    const timestamp = "2024-01-02T00:30:00.000Z";
    const expected = localHistoryDate(timestamp);
    expect(
      paginateHistory([{ timestamp, finalFullPath: "edge.png" }], {
        dateFrom: expected,
        dateTo: expected,
      }).matchCount,
    ).toBe(1);
  });

  test("builds inclusive local ranges for the common date presets", () => {
    const now = new Date(2024, 6, 12, 15, 30).getTime();
    expect(historyDateRange("today", now)).toEqual({ from: "2024-07-12", to: "2024-07-12" });
    expect(historyDateRange("7-days", now)).toEqual({ from: "2024-07-06", to: "2024-07-12" });
    expect(historyDateRange("30-days", now)).toEqual({ from: "2024-06-13", to: "2024-07-12" });
    expect(historyDateRange("any", now)).toEqual({ from: "", to: "" });
  });

  test("sorts by the given key/direction", () => {
    const asc = paginateHistory(entries, { sort: { key: "file", dir: "asc" } });
    expect(asc.pageRows.map((r) => r.file)).toEqual(["one.png", "three.png", "two.txt"]);
    const desc = paginateHistory(entries, { sort: { key: "file", dir: "desc" } });
    expect(desc.pageRows.map((r) => r.file)).toEqual(["two.txt", "three.png", "one.png"]);
  });

  test("sorting by a numeric column does not throw (size)", () => {
    expect(() => paginateHistory(entries, { sort: { key: "size", dir: "asc" } })).not.toThrow();
  });

  test("paginates and clamps an out-of-range page", () => {
    const first = paginateHistory(entries, { pageSize: 2, page: 0 });
    expect(first.pageRows).toHaveLength(2);
    expect(first.pageCount).toBe(2);

    const clamped = paginateHistory(entries, { pageSize: 2, page: 99 });
    expect(clamped.page).toBe(1);
    expect(clamped.pageRows).toHaveLength(1);
  });

  test("flattens only the visible page for the default newest-first view", () => {
    const outsidePage = {
      timestamp: "2024-01-01",
      finalFullPath: "outside.png",
      get variables(): Record<string, string> {
        throw new Error("off-page entry was flattened");
      },
    };
    const newestFirst = [entries[0]!, entries[1]!, outsidePage];
    const result = paginateHistory(newestFirst, { pageSize: 2, page: 0 });

    expect(result.pageRows).toHaveLength(2);
  });

  test("flattens only the visible filtered page when filters preserve newest-first order", () => {
    const outsidePage = {
      timestamp: "2024-01-01",
      finalFullPath: "outside.png",
      get variables(): Record<string, string> {
        throw new Error("off-page filtered entry was flattened");
      },
    };
    const newestFirst = [entries[0]!, entries[1]!, outsidePage];
    const result = paginateHistory(newestFirst, {
      sourceFilter: "save-in",
      pageSize: 2,
      page: 0,
    });

    expect(result.matchCount).toBe(3);
    expect(result.pageRows).toHaveLength(2);
  });

  test("sorts malformed legacy entries when stored order is not chronological", () => {
    const malformed = [
      { finalFullPath: "missing-time.txt" },
      { initiatedAt: "2024-07-01T00:00:00.000Z", finalFullPath: "dated.txt" },
    ];
    const rows = paginateHistory(malformed).pageRows;

    expect(rows.map(({ file }) => file)).toEqual(["dated.txt", "missing-time.txt"]);
    expect(paginateHistory(malformed, { statusFilter: "complete" }).pageRows).toEqual(rows);
  });

  test("filters compact entries before flattening display-only fields", () => {
    const excluded = {
      status: "complete",
      finalFullPath: "excluded.png",
      get variables(): Record<string, string> {
        throw new Error("excluded entry was flattened");
      },
    };

    expect(
      paginateHistory([excluded, { status: "NETWORK_FAILED", finalFullPath: "failed.png" }], {
        statusFilter: "failed",
      }).pageRows.map(({ file }) => file),
    ).toEqual(["failed.png"]);
  });
});
