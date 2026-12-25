import type { ImageConversionRule } from "../shared/image-conversion.ts";
import { RULE_TYPES } from "../shared/constants.ts";
import { options } from "../config/options-data.ts";
import { getFilenameDiagnostics, Path, ROUTES_TO_FOLDER_REGEX } from "./path.ts";
import { parseRulesCollecting } from "./rule-parser.ts";
import { evaluateRule } from "./rule-matcher.ts";
import type {
  MatcherAttempt,
  RoutingDownloadInfo,
  RoutingInfo,
  RoutingRule,
} from "./rule-types.ts";
import { routingPorts } from "./ports.ts";
import { canonicalFetchRewrite, expandFetchUrl, retargetDownloadInfo } from "./fetch-url.ts";
import { applyVariables } from "./variable.ts";
import { applyRenameTransform, expandRenameTransform, type RenameTransform } from "./rename.ts";
import { isStringKeyedRecord } from "../shared/util.ts";
import { replayedPageTextCapture } from "./page-text.ts";

export type * from "./rule-types.ts";
export { matcherFunctions } from "./matchers.ts";
export {
  evaluateRule,
  findFetchClause,
  findRenameClause,
  getCaptureMatches,
  isRenameOnlyEligibleMatch,
  isRenameOnlyEligibleRule,
  matchRule,
  matchRules,
  matchRulesDetailed,
  type RuleMatch,
} from "./rule-matcher.ts";
export {
  applyRenameTransform,
  expandRenameTransform,
  isRenameTransform,
  RENAME_SEPARATOR,
  splitRenameValue,
  type RenameTransform,
} from "./rename.ts";
export { parseRulesCollecting } from "./rule-parser.ts";
export {
  parseRoutingRuleAst,
  ROUTING_RULE_GRAMMAR,
  serializeRoutingDocument,
  validateRoutingRuleSyntax,
} from "./rule-syntax.ts";
export type {
  ParsedRoutingAst,
  RoutingClauseCst,
  RoutingClauseNode,
  RoutingDocumentNode,
  RoutingInvalidCst,
  RoutingLineEnvelopeCst,
  RoutingRuleNode,
  RoutingTriviaCst,
} from "./rule-syntax.ts";

export const parseRules = (raw: string): RoutingRule[] => {
  const { rules, errors } = parseRulesCollecting(raw);
  routingPorts.recordRuleErrors(errors);
  if (routingPorts.isDebug()) routingPorts.logDebug("parsedRules", rules);
  return rules;
};

export type RuleTrace = {
  initialFilename?: string | undefined;
  actualFilename?: string | undefined;
  selectedRule: number | null;
  selectedOutcome: "route" | "exclude" | null;
  selectedTabAction: "close" | null;
  // The winning rule's convert: clause; null leaves conversion to the options.
  selectedConversion: ImageConversionRule | null;
  // Capture-substituted fetch template of the winning rule, then the fully
  // expanded URL it rewrites the download to. Destination expansion below
  // runs against the rewritten URL so the preview matches the pipeline.
  selectedFetchTemplate: string | null;
  rewrittenUrl: string | null;
  // Capture-substituted rename transform of the winning rule and the final
  // filename component before/after it applied, mirroring the pipeline seam
  // (after expansion and disposition resolution, before sanitization).
  selectedRename: RenameTransform | null;
  renamedFrom: string | null;
  renamedTo: string | null;
  destination: string | null;
  expandedDestination: string | null;
  sanitizedDestination: string | null;
  finalPath: string | null;
  filenameDiagnostics: ReturnType<typeof getFilenameDiagnostics> | null;
  rules: Array<{
    index: number;
    matched: boolean;
    outcome: "route" | "exclude" | null;
    destination: string;
    fetch: string;
    rename: string;
    clauses: Array<{
      name: string;
      pattern: string;
      matched: boolean;
      attempts: MatcherAttempt[];
    }>;
  }>;
};

const normalizeTraceCurrentTab = (value: unknown): RoutingDownloadInfo["currentTab"] => {
  if (value === null) return null;
  if (!isStringKeyedRecord(value)) return undefined;
  return {
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.incognito === "boolean" ? { incognito: value.incognito } : {}),
  };
};

export const traceRules = async (
  rules: RoutingRule[],
  suppliedInfo: RoutingInfo,
  isEligible: (rule: RoutingRule) => boolean = () => true,
): Promise<RuleTrace> => {
  // A trace is offline: the debugger's typed text or a History row's recorded
  // text is all it has. A History row also names the selector that captured
  // it, and then only that selector may answer with it while a rule uses it.
  const replayedCapture = suppliedInfo.capturedPageText
    ? undefined
    : replayedPageTextCapture(rules, suppliedInfo.pageText, suppliedInfo.pageTextSelector);
  const info: RoutingInfo = replayedCapture
    ? { ...suppliedInfo, capturedPageText: replayedCapture }
    : suppliedInfo;
  const evaluatedRules = rules.map((rule) => {
    const eligible = isEligible(rule);
    return {
      rule,
      eligible,
      evaluation: eligible
        ? evaluateRule(rule, info)
        : {
            outcome: null,
            destination: false as const,
            fetch: false as const,
            rename: false as const,
            tabAction: false as const,
            pageText: false as const,
            clauses: [],
          },
    };
  });
  const matchedOutcomes = evaluatedRules.map(({ evaluation }) => evaluation.outcome);
  const traced = evaluatedRules.map(({ rule, eligible, evaluation }, index) => {
    const clauses = rule
      .filter((clause) => clause.type === RULE_TYPES.MATCHER)
      .map((clause) => {
        const evaluated = evaluation.clauses.find((item) => item.clause === clause);
        return {
          name: clause.name,
          pattern: String(clause.value),
          matched: eligible ? Boolean(evaluated?.result) : false,
          attempts: evaluated?.attempts ?? [],
        };
      });
    const destination = rule.find((clause) => clause.type === RULE_TYPES.DESTINATION)?.value ?? "";
    const fetch = rule.find((clause) => clause.type === RULE_TYPES.FETCH)?.value ?? "";
    const rename = rule.find((clause) => clause.type === RULE_TYPES.RENAME)?.value ?? "";
    return {
      index: index + 1,
      matched: evaluation.outcome !== null,
      outcome: evaluation.outcome,
      destination,
      fetch,
      rename,
      clauses,
    };
  });
  const selectedIndex = matchedOutcomes.findIndex((outcome) => outcome !== null);
  const selectedRule = selectedIndex >= 0 ? selectedIndex + 1 : null;
  const selectedEvaluation =
    selectedIndex >= 0 ? evaluatedRules[selectedIndex]?.evaluation : undefined;
  const selectedOutcome = selectedEvaluation?.outcome ?? null;
  const selectedTabAction = selectedEvaluation?.tabAction || null;
  const selectedConversion = selectedEvaluation?.conversion ?? null;
  const destination = selectedEvaluation?.destination || null;
  const selectedFetchTemplate = selectedEvaluation ? selectedEvaluation.fetch || null : null;
  const actualFilename = info.filename || "";
  const sourceUrl = info.sourceUrl || info.srcUrl;
  const downloadUrl = info.url || sourceUrl || info.linkUrl || info.pageUrl;
  const traceInfo: RoutingDownloadInfo = {
    ...info,
    currentTab: normalizeTraceCurrentTab(info.currentTab),
    url: downloadUrl,
    sourceUrl,
    now: info.now instanceof Date ? info.now : new Date(),
    preview: true,
    // Only the winning rule's own capture expands :pagetext:, as in the pipeline.
    pageText: selectedEvaluation?.pageText || undefined,
  };
  const expandedFetchUrl = selectedFetchTemplate
    ? await expandFetchUrl(selectedFetchTemplate, traceInfo)
    : null;
  // Mirror the pipeline exactly: an unusable expansion drops the rewrite, and
  // a usable one retargets both the URL and the URL-derived names — in the
  // pipeline's canonical spelling — before the destination expands
  // (applyFetchRewrite does the same for real downloads).
  const rewrittenUrl = expandedFetchUrl !== null ? canonicalFetchRewrite(expandedFetchUrl) : null;
  const fetchRewriteFailed = selectedFetchTemplate !== null && rewrittenUrl === null;
  const destinationInfo =
    rewrittenUrl && rewrittenUrl !== downloadUrl
      ? retargetDownloadInfo(traceInfo, rewrittenUrl)
      : traceInfo;
  const expandedPath =
    destination && !fetchRewriteFailed
      ? await applyVariables(new Path(destination), destinationInfo)
      : null;
  const expandedDestination = expandedPath?.toString() ?? null;
  const finalComponentIsFilename =
    typeof destination === "string" && !ROUTES_TO_FOLDER_REGEX.test(destination);
  const selectedRename = selectedEvaluation ? selectedEvaluation.rename || null : null;
  const expandedRename =
    selectedRename && !fetchRewriteFailed
      ? await expandRenameTransform(selectedRename, destinationInfo)
      : null;
  let renamedFrom: string | null = null;
  let renamedTo: string | null = null;
  const transformFinalComponent = expandedRename
    ? (value: string): string => {
        renamedFrom = value;
        renamedTo = applyRenameTransform(value, expandedRename);
        return renamedTo;
      }
    : undefined;
  const sanitizedDestination =
    expandedPath?.finalize({
      finalComponentIsFilename,
      ...(transformFinalComponent && finalComponentIsFilename ? { transformFinalComponent } : {}),
    }) ?? null;
  // A folder-only destination keeps the download's own resolved name, so the
  // rename applies to that name instead of a route component (§finalizeFullPath).
  if (expandedRename && destination && !finalComponentIsFilename) {
    renamedFrom = destinationInfo.filename ?? "";
    renamedTo = applyRenameTransform(renamedFrom, expandedRename);
  }
  return {
    initialFilename: info.initialFilename,
    actualFilename: info.filename,
    selectedRule,
    selectedOutcome,
    selectedTabAction,
    selectedConversion,
    selectedFetchTemplate,
    rewrittenUrl,
    selectedRename,
    renamedFrom,
    renamedTo,
    destination,
    expandedDestination: expandedDestination || null,
    sanitizedDestination,
    finalPath: sanitizedDestination,
    filenameDiagnostics: actualFilename
      ? getFilenameDiagnostics(actualFilename, options.truncateLength)
      : null,
    rules: traced,
  };
};
