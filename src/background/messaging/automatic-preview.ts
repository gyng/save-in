import { automaticScanGates } from "./auto-download.ts";
import {
  isOwnExtensionPageSender,
  type MessageSender,
  type ProtocolSendResponse,
} from "./protocol.ts";
import { automaticScriptMediaForTab } from "../script-media-collector.ts";
import { completedHistoryUrl, getHistoryEntries } from "../history.ts";
import { options } from "../../config/options-data.ts";
import { normalizeContentOption } from "../../config/content-options.ts";
import { webExtensionApi } from "../../platform/web-extension-api.ts";
import { extensionSessionStorage } from "../../platform/storage-areas.ts";
import { getSession } from "../../shared/session-state.ts";
import { AUTOMATIC_SAVE_BUDGET_SESSION_KEY } from "../../shared/storage-keys.ts";
import {
  AUTOMATIC_SCAN_REQUEST,
  PREVIEW_LIMIT,
  isPreviewScan,
  type PreviewScan,
  type PreviewTab,
  type PreviewSource,
  type PreviewRow,
  type AutomaticPreview,
} from "../../shared/automatic-preview.ts";
import {
  automaticSeenKey,
  isDataUrl,
  parseDataUrlMediaType,
  truncateDataUrlForDisplay,
} from "../../shared/data-url.ts";
import { DOWNLOAD_TYPES, MESSAGE_TYPES, SKIP_SAVED_SOURCES } from "../../shared/constants.ts";
import type { MessageOf } from "../../shared/message-protocol.ts";
import { matchesAnyPatternOrUnreadable } from "../../shared/match-pattern.ts";
import {
  automaticAllowance,
  automaticBudgetKey,
  automaticBudgetLimit,
} from "../../automation/automatic-save-budget.ts";
import {
  isAdmittedAutomaticSource,
  normalizeAutomaticSourceUrl,
  matchAutomaticRoutingRule,
  type AutomaticRoutingMatch,
} from "../../automation/automatic-routing.ts";
import { finalizeFullPath } from "../../downloads/download-disposition.ts";
import type { DownloadInfo } from "../../downloads/download-types.ts";
import {
  canonicalFetchRewrite,
  expandFetchUrl,
  retargetDownloadInfo,
} from "../../routing/fetch-url.ts";
import { deriveUrlFilenames } from "../../routing/filename.ts";
import { Path, ROUTES_TO_FOLDER_REGEX } from "../../routing/path.ts";
import { applyVariables, mimeToExtension } from "../../routing/variable.ts";
import { expandRenameTransform } from "../../routing/router.ts";

// Use the normal template expansion and finalizer without entering the download
// pipeline. Preview variables never fetch metadata, hash content or spend counters.
const project = async (
  tab: PreviewTab,
  url: string,
  source: PreviewSource,
  match: Extract<AutomaticRoutingMatch, { outcome: "route" }>,
) => {
  const names = deriveUrlFilenames(url, isDataUrl(url) ? "download" : undefined);
  let info: DownloadInfo = {
    ...names,
    filename: names.initialFilename,
    preview: true,
    currentTab: tab,
    now: new Date(),
    context: DOWNLOAD_TYPES.AUTO,
    pageUrl: tab.url,
    url,
    sourceUrl: url,
    selectedUrl: url,
    sourceKind: source.kind,
    pageText: match.pageText,
    ...(isDataUrl(url) ? { suggestedFilename: "download", mime: parseDataUrlMediaType(url) } : {}),
  };
  if (match.fetch) {
    const rewritten = canonicalFetchRewrite(await expandFetchUrl(match.fetch, info));
    if (!rewritten) return null;
    if (rewritten !== url) info = retargetDownloadInfo(info, rewritten);
  }
  const path = finalizeFullPath({
    path: new Path("."),
    info,
    routeIsFolder: ROUTES_TO_FOLDER_REGEX.test(match.destination),
    route: await applyVariables(new Path(match.destination), info),
    scratch: {
      mimeExtension: options.appendMimeExtension === false ? undefined : mimeToExtension(info.mime),
      ...(match.rename ? { renameResolved: await expandRenameTransform(match.rename, info) } : {}),
    },
  });
  return { path, url: info.url };
};

const preview = async (tab: PreviewTab, scan: PreviewScan): Promise<AutomaticPreview> => {
  const gates = automaticScanGates();
  if (gates.includeScriptMedia) {
    for (const { url, kind } of await automaticScriptMediaForTab(tab.id, {
      start: scan.visitStart,
    })) {
      if (scan.sources.length === PREVIEW_LIMIT) {
        scan.truncated = true;
        break;
      }
      scan.sources.push({ url, kind, channel: "script-media", css: [] });
    }
  }
  const groups = new Map<string, PreviewSource[]>();
  for (const source of scan.sources) {
    const url = normalizeAutomaticSourceUrl(source.url, gates);
    const key = url ?? source.url;
    const group = groups.get(key) ?? [];
    if (url && isAdmittedAutomaticSource(source.kind, source.channel, gates)) group.push(source);
    groups.set(key, group);
  }
  const saved = new Map<string, string | undefined>();
  if (
    options.skipSavedSources === SKIP_SAVED_SOURCES.AUTOMATIC ||
    options.skipSavedSources === SKIP_SAVED_SOURCES.ALL
  ) {
    for (const entry of await getHistoryEntries()) {
      const url = completedHistoryUrl(entry);
      if (url) saved.set(url, entry.id);
    }
  }
  const seen = new Set(scan.seen);
  const visitLimit = normalizeContentOption(
    "autoDownloadMaxPerPage",
    options.autoDownloadMaxPerPage,
  );
  const visitRemaining = Math.max(0, visitLimit - seen.size);
  const stored = await getSession(extensionSessionStorage, AUTOMATIC_SAVE_BUDGET_SESSION_KEY);
  const allowance = automaticAllowance(
    stored[AUTOMATIC_SAVE_BUDGET_SESSION_KEY],
    automaticBudgetKey(tab),
    automaticBudgetLimit(visitLimit),
    Date.now(),
  );
  const rules = Array.isArray(options.filenamePatterns) ? options.filenamePatterns : [];
  let planned = 0;
  const describe = async (url: string, group: PreviewSource[]): Promise<PreviewRow> => {
    const row: PreviewRow = {
      url: truncateDataUrlForDisplay(url),
      reason: group.length ? "unmatched" : "disabled",
    };
    const css = group.flatMap((item) => item.css);
    // Rule order wins across all eligible origins of the same address.
    for (const rule of rules) {
      for (const source of group) {
        const match = matchAutomaticRoutingRule([rule], {
          pageUrl: tab.url,
          currentTab: tab,
          sourceUrl: url,
          sourceKind: source.kind,
          matchedCssSelectorsByOrigin: css,
          capturedPageText: scan.text,
        });
        if (!match) continue;
        if (match.outcome === "exclude") return { ...row, reason: "excluded" };
        const result = await project(tab, url, source, match);
        if (!result) return { ...row, reason: "invalid" };
        row.path = result.path;
        if (result.url && saved.has(result.url)) {
          const id = saved.get(result.url);
          if (id) row.historyId = id;
          row.reason = "duplicate";
        } else if (seen.has(automaticSeenKey(url))) row.reason = "seen";
        else if (planned >= visitRemaining) row.reason = "visit";
        else if (planned >= allowance.remaining) row.reason = "budget";
        else {
          row.reason = "save";
          planned++;
        }
        return row;
      }
    }
    return row;
  };
  const rows: PreviewRow[] = [];
  for (const [url, group] of groups) rows.push(await describe(url, group));
  return {
    ...allowance,
    rows,
    visitLimit,
    visitRemaining,
    truncated: scan.truncated,
    enabled: options.autoDownloadEnabled === true,
    paused: matchesAnyPatternOrUnreadable(
      tab.url,
      normalizeContentOption("autoDownloadPausedSites", options.autoDownloadPausedSites),
    ),
  };
};

type Request = MessageOf<typeof MESSAGE_TYPES.AUTOMATIC_PREVIEW>;
export const handleAutomaticPreview = async (
  request: Request,
  sender: MessageSender,
  sendResponse: ProtocolSendResponse<Request>,
): Promise<void> => {
  const type = MESSAGE_TYPES.AUTOMATIC_PREVIEW;
  const unavailable = () => sendResponse({ type, body: { preview: null } });
  if (!isOwnExtensionPageSender(sender)) return unavailable();
  try {
    const tabs: PreviewTab[] = [];
    for (const { id, url, title, incognito } of await webExtensionApi.tabs.query({})) {
      if (
        typeof id === "number" &&
        !incognito &&
        url &&
        /^https?:\/\//i.test(url) &&
        !matchesAnyPatternOrUnreadable(
          url,
          normalizeContentOption("perSiteDisableList", options.perSiteDisableList),
        )
      )
        tabs.push({ id, url, title: title ?? "" });
    }
    const target = request.body;
    if (!target) return sendResponse({ type, body: { tabs } });
    const tab = tabs.find((t) => t.id === target.tabId && t.url === target.pageUrl);
    if (!tab) return unavailable();
    const scan: unknown = await webExtensionApi.tabs.sendMessage(
      tab.id,
      { type: AUTOMATIC_SCAN_REQUEST },
      { frameId: 0 },
    );
    if (!isPreviewScan(scan) || scan.pageUrl !== tab.url) return unavailable();
    sendResponse({ type, body: { preview: await preview(tab, scan) } });
  } catch {
    unavailable();
  }
};
