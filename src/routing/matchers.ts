import { EXTENSION_REGEX, getFilenameFromUrl } from "./filename.ts";
import { isDataUrl, truncateDataUrlForDisplay } from "../shared/data-url.ts";
import { routingPorts } from "./ports.ts";
import { urlHostname } from "../shared/domain.ts";
import { normalizeMimeType, toRootDomain } from "./variable.ts";
import type {
  MatcherAttempt,
  MatcherFactory,
  MatcherResult,
  RoutingDownloadInfo,
  RoutingInfo,
  RuleMatcher,
} from "./rule-types.ts";

type InfoStringKey = {
  [Key in keyof RoutingInfo]-?: RoutingInfo[Key] extends string | undefined ? Key : never;
}[keyof RoutingInfo];

const isPrivateInfo = (info: RoutingInfo | undefined): boolean => {
  const currentTab = info?.currentTab;
  return (
    currentTab != null &&
    typeof currentTab === "object" &&
    Reflect.get(currentTab, "incognito") === true
  );
};

// Debug consoles retain object graphs, so a page-controlled data: payload must
// never reach DevTools — the same rule the download pipeline applies to its own
// log entries. Only the URL-bearing fields can carry one.
const DATA_URL_INFO_KEYS = ["url", "sourceUrl", "selectedUrl", "pageUrl"] as const;

const withoutDataPayloads = (info: RoutingInfo): RoutingInfo => {
  const redacted: RoutingInfo = { ...info };
  for (const key of DATA_URL_INFO_KEYS) {
    const value = redacted[key];
    if (typeof value === "string" && isDataUrl(value)) {
      redacted[key] = truncateDataUrlForDisplay(value);
    }
  }
  return redacted;
};

const logMatch = (match: MatcherResult, regex: RegExp, info: RoutingInfo): void => {
  if (routingPorts.isDebug() && match && !isPrivateInfo(info))
    routingPorts.logDebug("matched", match, regex, withoutDataPayloads(info));
};

// Matched values are page-controlled and unbounded (a data: URL may be 2 MB),
// while an ordinary-looking pattern such as `.*\.(jpg|png)$` backtracks
// quadratically when it fails: over 20 s against a 100 KB data: URL. Matching
// only the first 4,096 characters bounds that to tens of milliseconds, yet leaves
// every value up to that length (ordinary URLs included) matched exactly.
export const MAX_MATCHED_CHARACTERS = 4_096;

const matchValue = (value: string, regex: RegExp): RegExpMatchArray | null => {
  // Only global and sticky expressions use lastIndex. Keep those isolated
  // even when a caller supplies a RegExp whose cursor is already advanced.
  const pattern = regex.global || regex.sticky ? new RegExp(regex.source, regex.flags) : regex;
  return pattern.exec(value.slice(0, MAX_MATCHED_CHARACTERS));
};

type MatcherCandidate = { source: string; value: string };
type Attempts = MatcherAttempt[] | undefined;
type MatcherEvaluator = (
  attempts: Attempts,
  info: RoutingInfo,
  metadata?: Partial<RoutingInfo>,
) => MatcherResult;

// Only the debugger needs per-source attempts and copies of captured groups.
const explainableMatcher = (evaluate: MatcherEvaluator): RuleMatcher =>
  Object.assign(
    (info: RoutingInfo, metadata?: Partial<RoutingInfo>) =>
      evaluate(undefined, info ?? {}, metadata),
    {
      explain(info: RoutingInfo, metadata?: Partial<RoutingInfo>) {
        const attempts: MatcherAttempt[] = [];
        return { result: evaluate(attempts, info ?? {}, metadata), attempts };
      },
    },
  );

const missingEvaluation = (attempts: Attempts, source: string, result: false | null = false) => {
  attempts?.push({ source, value: null, status: "missing" });
  return result;
};

const evaluateValue = (
  attempts: Attempts,
  regex: RegExp,
  info: RoutingInfo,
  source: string,
  value: string,
): RegExpMatchArray | null => {
  const result = matchValue(value, regex);
  if (result) {
    attempts?.push({
      source,
      value,
      status: "matched",
      matchedText: result[0],
      captures: result.slice(1).map((capture) => capture ?? null),
    });
    logMatch(result, regex, info);
  } else attempts?.push({ source, value, status: "not-matched" });
  return result;
};

const firstStringCandidate = (
  info: Partial<RoutingInfo>,
  propertyNames: InfoStringKey[],
  requireNonEmpty = false,
): MatcherCandidate | null => {
  for (const source of propertyNames) {
    const value = info[source];
    if (typeof value === "string" && (!requireNonEmpty || value)) return { source, value };
  }
  return null;
};

const makeInfoMatcherFactory =
  (propertyName: InfoStringKey, alternativePropertyName?: InfoStringKey): MatcherFactory =>
  (regex) =>
    explainableMatcher((attempts, info) => {
      const primary = info[propertyName];
      if (typeof primary === "string") {
        const match = evaluateValue(attempts, regex, info, propertyName, primary);
        if (match) return match;
      }
      if (alternativePropertyName) {
        const alternative = info[alternativePropertyName];
        if (typeof alternative === "string")
          return evaluateValue(attempts, regex, info, alternativePropertyName, alternative);
      }
      return typeof primary === "string" ? null : missingEvaluation(attempts, propertyName, null);
    });

const makeTabMatcherFactory =
  (propertyName: "title"): MatcherFactory =>
  (regex) =>
    explainableMatcher((attempts, info) => {
      const attachedTab = info.currentTab;
      const tab = Object.hasOwn(info, "currentTab") ? attachedTab : routingPorts.getCurrentTab();
      const value =
        tab != null && typeof tab === "object" ? Reflect.get(tab, propertyName) : undefined;
      return typeof value === "string"
        ? evaluateValue(attempts, regex, info, "currentTabTitle", value)
        : missingEvaluation(attempts, "currentTabTitle", null);
    });

const makeHostnameMatcherFactory =
  (
    propertyName: InfoStringKey,
    alternativePropertyName?: InfoStringKey,
    transform: (hostname: string) => string | undefined = (hostname) => hostname,
  ): MatcherFactory =>
  (regex) =>
    explainableMatcher((attempts, info) => {
      const candidate = firstStringCandidate(
        info,
        alternativePropertyName ? [propertyName, alternativePropertyName] : [propertyName],
      );
      if (!candidate) return missingEvaluation(attempts, propertyName, null);
      try {
        const hostname = transform(urlHostname(new URL(candidate.value)));
        if (!hostname) return missingEvaluation(attempts, candidate.source, null);
        return evaluateValue(attempts, regex, info, candidate.source, hostname);
      } catch (error) {
        if (routingPorts.isDebug() && !isPrivateInfo(info))
          routingPorts.logDebug("bad page domain in matcher", candidate.value, error);
        attempts?.push({ source: candidate.source, value: candidate.value, status: "invalid" });
        return null;
      }
    });

const EMPTY_INFO: Partial<RoutingDownloadInfo> = {};

const mimeMatcher: MatcherFactory = (regex) =>
  explainableMatcher((attempts, info) => {
    const source = info.mime ? "mime" : "resolvedContentType";
    const mime = normalizeMimeType(info.mime || info.resolvedHead?.contentType);
    return mime
      ? evaluateValue(attempts, regex, info, source, mime)
      : missingEvaluation(attempts, "mime");
  });

export const matcherFunctions = {
  context: (regex) =>
    explainableMatcher((attempts, info, { context } = EMPTY_INFO) =>
      typeof context === "string"
        ? evaluateValue(attempts, regex, info, "context", context.toLowerCase())
        : missingEvaluation(attempts, "context", null),
    ),
  gesture: makeInfoMatcherFactory("gesture"),
  // The keys of the click-to-save binding that fired (#15), spelled by
  // clickKeysForCombo. Every save that was not a click-to-save carries none,
  // so a keys: rule never matches a menu, Quick save, automatic or external
  // save.
  keys: makeInfoMatcherFactory("clickKeys"),
  // Browser context-menu saves report mediaType, while content-originated
  // saves report the more precise sourceKind. Treat mediaType as the legacy
  // host-boundary fallback so one rule can describe the same image in both
  // paths.
  sourcekind: (regex) =>
    explainableMatcher((attempts, info) => {
      const candidate = firstStringCandidate(info, ["sourceKind", "mediaType"]);
      return candidate
        ? evaluateValue(attempts, regex, info, candidate.source, candidate.value)
        : missingEvaluation(attempts, "sourceKind", null);
    }),
  menuindex: (regex) =>
    explainableMatcher((attempts, info, { menuIndex } = EMPTY_INFO) =>
      typeof menuIndex === "string"
        ? evaluateValue(attempts, regex, info, "menuIndex", menuIndex)
        : missingEvaluation(attempts, "menuIndex", null),
    ),
  comment: (regex) =>
    explainableMatcher((attempts, info, { comment } = EMPTY_INFO) =>
      typeof comment === "string"
        ? evaluateValue(attempts, regex, info, "comment", comment)
        : missingEvaluation(attempts, "comment", null),
    ),
  fileext: (regex) =>
    explainableMatcher((attempts, info) => {
      const candidate = firstStringCandidate(
        info,
        ["sourceUrl", "srcUrl", "linkUrl", "pageUrl"],
        true,
      );
      if (!candidate) return missingEvaluation(attempts, "sourceUrl");
      const suffix = candidate.value.match(EXTENSION_REGEX)?.[1];
      return suffix
        ? evaluateValue(attempts, regex, info, candidate.source, suffix)
        : missingEvaluation(attempts, candidate.source);
    }),
  urlfileext: (regex) =>
    explainableMatcher((attempts, info) => {
      const candidate = firstStringCandidate(
        info,
        ["url", "sourceUrl", "srcUrl", "linkUrl", "pageUrl"],
        true,
      );
      if (!candidate) return missingEvaluation(attempts, "url");
      const extension = getFilenameFromUrl(candidate.value).match(EXTENSION_REGEX)?.[1] ?? "";
      return evaluateValue(attempts, regex, info, candidate.source, extension);
    }),
  actualfileext: (regex) =>
    explainableMatcher((attempts, info) => {
      const filename = firstStringCandidate(info, ["resolvedFilename", "filename"], true);
      const extension = filename?.value.match(EXTENSION_REGEX)?.[1];
      const candidate = extension
        ? { source: filename.source, value: extension }
        : typeof info.mimeExtension === "string"
          ? { source: "mimeExtension", value: info.mimeExtension }
          : null;
      return candidate
        ? evaluateValue(attempts, regex, info, candidate.source, candidate.value)
        : missingEvaluation(attempts, filename?.source ?? "filename");
    }),
  filename: (regex) =>
    explainableMatcher((attempts, info, { filename } = EMPTY_INFO) => {
      const value = info.filename || filename;
      return typeof value === "string" && value
        ? evaluateValue(attempts, regex, info, "filename", value)
        : missingEvaluation(attempts, "filename");
    }),
  finalfilename: makeInfoMatcherFactory("resolvedFilename"),
  frameurl: makeInfoMatcherFactory("frameUrl"),
  // The folder chosen from the Save In menu (#50). It is an input, not the
  // routed output: menu-click sets menuItemPath before launchDownload, so a
  // rule can match it without the two-pass problem that matching the final
  // path would create. Empty for click-to-save and automatic saves, which
  // choose no folder — those simply do not match.
  directory: makeInfoMatcherFactory("menuItemPath"),
  linktext: makeInfoMatcherFactory("linkText"),
  linktitle: makeInfoMatcherFactory("linkTitle"),
  linkdownload: makeInfoMatcherFactory("linkDownload"),
  alttext: makeInfoMatcherFactory("altText"),
  mediatype: makeInfoMatcherFactory("mediaType"),
  mime: mimeMatcher,
  contenttype: mimeMatcher,
  naivefilename: (regex) =>
    explainableMatcher((attempts, info) => {
      const candidate = firstStringCandidate(
        info,
        ["url", "sourceUrl", "srcUrl", "linkUrl", "pageUrl"],
        true,
      );
      if (!candidate) return missingEvaluation(attempts, "url");
      const filename = getFilenameFromUrl(candidate.value);
      return filename
        ? evaluateValue(attempts, regex, info, candidate.source, filename)
        : missingEvaluation(attempts, candidate.source);
    }),
  pagedomain: makeHostnameMatcherFactory("pageUrl"),
  pagerootdomain: makeHostnameMatcherFactory("pageUrl", undefined, toRootDomain),
  referrerdomain: makeHostnameMatcherFactory("referrerUrl", "pageUrl"),
  referrerurl: makeInfoMatcherFactory("referrerUrl", "pageUrl"),
  sourcedomain: makeHostnameMatcherFactory("sourceUrl", "srcUrl"),
  sourcerootdomain: makeHostnameMatcherFactory("sourceUrl", "srcUrl", toRootDomain),
  pagetitle: makeTabMatcherFactory("title"),
  pageurl: makeInfoMatcherFactory("pageUrl"),
  selectiontext: makeInfoMatcherFactory("selectionText"),
  sourceurl: makeInfoMatcherFactory("sourceUrl", "srcUrl"),
} satisfies Record<string, MatcherFactory>;
