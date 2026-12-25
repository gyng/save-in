import type { ImageConversionRule } from "../shared/image-conversion.ts";
import { RULE_TYPES } from "../shared/constants.ts";
import type { RenameTransform } from "./rename.ts";
import type {
  CaptureClause,
  FetchClause,
  MatcherAttempt,
  MatcherClause,
  MatcherResult,
  CssMatcherClause,
  PageTextMatcherClause,
  RenameClause,
  RoutingInfo,
  RoutingRule,
} from "./rule-types.ts";
import { isCssMatcherClause, isPageTextMatcherClause, isRegexMatcherClause } from "./rule-types.ts";
import { isSafeRelativeDestination } from "./destination-safety.ts";
import { substituteFetchCaptures } from "./fetch-url.ts";

export type EvaluatedMatcherClause = {
  clause: MatcherClause;
  result: MatcherResult;
  attempts: MatcherAttempt[];
};

export type RuleEvaluation = {
  outcome: "route" | "exclude" | null;
  destination: string | false;
  // Capture-substituted fetch template and rename replacement; routing
  // variables stay unexpanded because their resolution is async and happens
  // in the download pipeline.
  fetch: string | false;
  rename: RenameTransform | false;
  tabAction: "close" | false;
  // Present only when the rule has a convert: clause.
  conversion?: ImageConversionRule;
  // The page text the rule's pagetext: clause captured. It stays out of the
  // templates above: only the :pagetext: variable may place it, as one
  // sanitized path component.
  pageText: string | false;
  clauses: EvaluatedMatcherClause[];
};

export type RuleMatch =
  | {
      outcome: "route";
      rule: RoutingRule;
      destination: string;
      fetch: string | null;
      rename: RenameTransform | null;
      tabAction: "close" | null;
      conversion?: ImageConversionRule;
      // Present only when the rule's pagetext: clause captured page text.
      pageText?: string | undefined;
    }
  | {
      outcome: "exclude";
      rule: RoutingRule;
      destination: null;
      fetch: null;
      rename: null;
      tabAction: null;
    };

export const findFetchClause = (rule: RoutingRule): FetchClause | undefined =>
  rule.find((clause): clause is FetchClause => clause.type === RULE_TYPES.FETCH);

export const findRenameClause = (rule: RoutingRule): RenameClause | undefined =>
  rule.find((clause): clause is RenameClause => clause.type === RULE_TYPES.RENAME);

const CONTENT_HASH_VARIABLE = /:sha256(?:full)?:/;

const needsContentHash = (rule: RoutingRule): boolean =>
  rule.some(
    (clause) =>
      (clause.type === RULE_TYPES.DESTINATION && CONTENT_HASH_VARIABLE.test(clause.value)) ||
      (clause.type === RULE_TYPES.RENAME && CONTENT_HASH_VARIABLE.test(clause.replacement)),
  );

export const isRenameOnlyEligibleMatch = (match: RuleMatch): boolean =>
  match.outcome === "exclude" ||
  (!CONTENT_HASH_VARIABLE.test(match.destination) &&
    !(match.rename && CONTENT_HASH_VARIABLE.test(match.rename.replacement)));

// Ordinary browser downloads can only be renamed, never re-requested. A
// content hash would re-fetch and buffer the browser-owned download merely to
// name it, so URL rewrites and content-dependent rules are both invisible to
// this seam; ordered matching can continue at the next eligible rule.
export const isRenameOnlyEligibleRule = (rule: RoutingRule): boolean =>
  !findFetchClause(rule) && !needsContentHash(rule);

type CaptureMatcherResults = {
  declaration: CaptureClause;
  matches: RegExpMatchArray[];
};

export const evaluateMatcherClause = (
  clause: MatcherClause,
  info: RoutingInfo,
  explain = true,
): EvaluatedMatcherClause => {
  if (typeof clause.matcher !== "function") return { clause, result: false, attempts: [] };
  const explained = explain && clause.matcher.explain?.(info, info);
  if (explained) return { clause, result: explained.result, attempts: explained.attempts };
  return { clause, result: clause.matcher(info, info), attempts: [] };
};

const cssClauseEvaluator = (
  clauses: CssMatcherClause[],
  info: RoutingInfo,
  explain: boolean,
): ((clause: CssMatcherClause) => EvaluatedMatcherClause) => {
  const groups = info.matchedCssSelectorsByOrigin ?? [];
  const matched = groups.some((group) => clauses.every(({ value }) => group.includes(value)));
  return (clause) => {
    const attempts: MatcherAttempt[] = [];
    if (explain) {
      if (!groups.length) attempts.push({ source: "pageElement", value: null, status: "missing" });
      groups.forEach((group, index) => {
        const source = `pageElement[${index}]`;
        const value = clause.value;
        attempts.push(
          group.includes(value)
            ? { source, value, status: "matched", matchedText: value, captures: [] }
            : { source, value, status: "not-matched" },
        );
      });
    }
    return { clause, result: matched ? /^([\s\S]*)$/.exec(clause.value) : null, attempts };
  };
};

// The text the page reported for one pagetext: selector, if any.
export const capturedPageTextFor = (
  info: Pick<RoutingInfo, "capturedPageText">,
  selector: string,
): string | undefined =>
  info.capturedPageText?.find(([capturedSelector]) => capturedSelector === selector)?.[1];

// A pagetext: clause matches when the page reported non-empty text for its
// selector. Without a capture — a save the page could not answer for, or one
// with no page at all — it stays unmatched, exactly as css: does without an
// attestation.
const evaluatePageTextClause = (
  clause: PageTextMatcherClause,
  info: RoutingInfo,
  explain: boolean,
): EvaluatedMatcherClause => {
  const text = capturedPageTextFor(info, clause.value);
  const attempts: MatcherAttempt[] = [];
  if (explain)
    attempts.push(
      text
        ? { source: "pageText", value: text, status: "matched", matchedText: text, captures: [] }
        : { source: "pageText", value: null, status: "missing" },
    );
  return { clause, result: text ? /^([\s\S]*)$/.exec(text) : null, attempts };
};

const evaluateMatcherClauses = (
  rule: RoutingRule,
  info: RoutingInfo,
  explain: boolean,
): EvaluatedMatcherClause[] => {
  const evaluated: EvaluatedMatcherClause[] = [];
  let evaluateCss: ReturnType<typeof cssClauseEvaluator> | undefined;
  for (const clause of rule) {
    if (clause.type !== RULE_TYPES.MATCHER) continue;
    let entry: EvaluatedMatcherClause;
    if (isCssMatcherClause(clause)) {
      // All CSS clauses must hold on one origin, even when separated by
      // other conditions. Only collect them when we reach the first one.
      evaluateCss ??= cssClauseEvaluator(
        rule.filter(
          (item): item is CssMatcherClause =>
            item.type === RULE_TYPES.MATCHER && isCssMatcherClause(item),
        ),
        info,
        explain,
      );
      entry = evaluateCss(clause);
    } else if (isPageTextMatcherClause(clause))
      entry = evaluatePageTextClause(clause, info, explain);
    else entry = evaluateMatcherClause(clause, info, explain);
    evaluated.push(entry);
    if (!explain && !entry.result) break;
  }
  return evaluated;
};

const capturedPageText = (clauses: EvaluatedMatcherClause[]): string | false => {
  const evaluated = clauses.find(({ clause }) => isPageTextMatcherClause(clause));
  return (evaluated?.result && evaluated.result[0]) || false;
};

const getCaptureMatcherResults = (
  rule: RoutingRule,
  evaluatedClauses: EvaluatedMatcherClause[],
): CaptureMatcherResults | null => {
  const declaration = rule.find((clause) => clause.type === RULE_TYPES.CAPTURE);
  if (!declaration) return null;
  if (typeof declaration.value !== "string") return null;
  const names = declaration.value.split(",").map((name) => name.trim().toLowerCase());
  const captured: RegExpMatchArray[] = [];
  for (const name of names) {
    const clause = rule.find(
      (item) =>
        item.type === RULE_TYPES.MATCHER && item.name === name && isRegexMatcherClause(item),
    );
    const result = evaluatedClauses.find((evaluated) => evaluated.clause === clause)?.result;
    if (result) captured.push(result);
  }
  return captured.length === names.length ? { declaration, matches: captured } : null;
};

const flattenCaptureGroups = (matches: RegExpMatchArray[]): (string | undefined)[] => [
  matches[0]?.[0],
  ...matches.flatMap((match) => match.slice(1)),
];

const captureValues = ({ declaration, matches }: CaptureMatcherResults): (string | undefined)[] =>
  declaration.name === "capturegroups" ? flattenCaptureGroups(matches) : matches.flat();

export const getCaptureMatches = (
  rule: RoutingRule,
  info: RoutingInfo,
): (string | undefined)[] | null => {
  const capture = getCaptureMatcherResults(rule, evaluateMatcherClauses(rule, info, true));
  return capture ? captureValues(capture) : null;
};

const substituteCaptures = (template: string, captured: (string | undefined)[] | null): string =>
  captured
    ? template.replace(/:\$(\d+):/g, (_token, index: string) => captured[Number(index)] ?? "")
    : template;

const withoutDestination = (
  clauses: EvaluatedMatcherClause[],
  outcome: "exclude" | null = null,
): RuleEvaluation => ({
  outcome,
  destination: false,
  fetch: false,
  rename: false,
  tabAction: false,
  pageText: false,
  clauses,
});

const runRule = (rule: RoutingRule, info: RoutingInfo, explain: boolean): RuleEvaluation => {
  const clauses = evaluateMatcherClauses(rule, info, explain);
  if (clauses.some(({ result }) => !result)) return withoutDestination(clauses);
  if (rule.some((clause) => clause.type === RULE_TYPES.ACTION && clause.name === "exclude"))
    return withoutDestination(clauses, "exclude");
  const destinationClause = rule.find((clause) => clause.type === RULE_TYPES.DESTINATION);
  if (!destinationClause || typeof destinationClause.value !== "string")
    return withoutDestination(clauses);
  const capture = getCaptureMatcherResults(rule, clauses);
  const captured = capture ? captureValues(capture) : null;
  const fetchClause = findFetchClause(rule);
  const renameClause = findRenameClause(rule);
  const convertClause = rule.find((clause) => clause.name === "convert");
  const destination = substituteCaptures(destinationClause.value, captured);
  if (!destination || !isSafeRelativeDestination(destination)) return withoutDestination(clauses);
  return {
    outcome: "route",
    destination,
    fetch: fetchClause ? substituteFetchCaptures(fetchClause.value, captured) : false,
    rename: renameClause
      ? {
          find: renameClause.find.source,
          flags: renameClause.find.flags,
          replacement: substituteCaptures(renameClause.replacement, captured),
        }
      : false,
    tabAction: rule.some(
      (clause) =>
        clause.type === RULE_TYPES.ACTION &&
        clause.name === "after" &&
        clause.value === "close-tab",
    )
      ? "close"
      : false,
    ...(convertClause && "conversion" in convertClause
      ? { conversion: convertClause.conversion }
      : {}),
    pageText: capturedPageText(clauses),
    clauses,
  };
};

export const evaluateRule = (rule: RoutingRule, info: RoutingInfo): RuleEvaluation =>
  runRule(rule, info, true);

export const matchRule = (rule: RoutingRule, info: RoutingInfo): string | false =>
  runRule(rule, info, false).destination;

export const matchRulesDetailed = (
  rules: readonly RoutingRule[],
  info: RoutingInfo,
  isEligible: (rule: RoutingRule) => boolean = () => true,
  isMatchEligible: (match: RuleMatch) => boolean = () => true,
): RuleMatch | null => {
  // Routing is ordered and intentionally non-chaining: the first complete
  // match owns the destination, and later rules never inspect its output.
  // Ineligible rules are skipped, not match-consuming, so a later rule can
  // still win on pipelines that exclude some rules.
  for (const rule of rules) {
    if (!isEligible(rule)) continue;
    const evaluation = runRule(rule, info, false);
    if (evaluation.outcome === "exclude") {
      return {
        outcome: "exclude",
        rule,
        destination: null,
        fetch: null,
        rename: null,
        tabAction: null,
      };
    }
    if (evaluation.outcome === "route" && evaluation.destination) {
      const match = {
        outcome: "route" as const,
        rule,
        destination: evaluation.destination,
        fetch: evaluation.fetch || null,
        rename: evaluation.rename || null,
        tabAction: evaluation.tabAction || null,
        ...(evaluation.conversion ? { conversion: evaluation.conversion } : {}),
        ...(evaluation.pageText ? { pageText: evaluation.pageText } : {}),
      };
      if (isMatchEligible(match)) return match;
    }
  }
  return null;
};

export const matchRules = (
  rules: readonly RoutingRule[],
  info: RoutingInfo,
  isEligible?: (rule: RoutingRule) => boolean,
  isMatchEligible?: (match: RuleMatch) => boolean,
): string | null =>
  matchRulesDetailed(rules, info, isEligible, isMatchEligible)?.destination ?? null;
