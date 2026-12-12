import { RULE_TYPES } from "../shared/constants.ts";
import type { RoutingRule } from "./rule-types.ts";

export const AUTOMATIC_CONTEXT = "AUTO";
export const AUTOMATIC_CONTEXT_PATTERN = "^auto$";

export const AUTOMATIC_PAGE_MATCHERS = ["pageurl", "pagedomain", "pagerootdomain"] as const;
export const AUTOMATIC_SOURCE_MATCHERS = [
  "css",
  "sourceurl",
  "sourcedomain",
  "sourcerootdomain",
  "sourcekind",
  "mediatype",
  "fileext",
  "urlfileext",
] as const;

type PatternClause = {
  name: string;
  value: string | RegExp;
  flags?: string | undefined;
};

const patternParts = (clause: PatternClause): { source: string; flags: string | undefined } =>
  clause.value instanceof RegExp
    ? { source: clause.value.source, flags: clause.value.flags }
    : { source: clause.value, flags: clause.flags };

const isAutomaticContextClause = (clause: PatternClause): boolean => {
  if (clause.name !== "context") return false;
  const { source, flags } = patternParts(clause);
  if (!/(^|[^a-z0-9_])auto([^a-z0-9_]|$)/i.test(source)) return false;
  try {
    const regex = new RegExp(source, flags);
    regex.lastIndex = 0;
    return regex.test(AUTOMATIC_CONTEXT.toLocaleLowerCase());
  } catch {
    return false;
  }
};

export const isAutomaticRuleClauses = (clauses: readonly PatternClause[]): boolean =>
  clauses.some(isAutomaticContextClause);

export type AutomaticRuleIssue = "page" | "source";

export const automaticRuleClauseIssues = (
  clauses: readonly PatternClause[],
): AutomaticRuleIssue[] => {
  if (!isAutomaticRuleClauses(clauses)) return [];
  const names = new Set(clauses.map(({ name }) => name));
  const issues: AutomaticRuleIssue[] = [];
  if (!AUTOMATIC_PAGE_MATCHERS.some((name) => names.has(name))) issues.push("page");
  if (!AUTOMATIC_SOURCE_MATCHERS.some((name) => names.has(name))) issues.push("source");
  return issues;
};

// Matchers that read the source URL itself, so capturing one on a data:
// candidate would carry page-controlled payload into $1 and out through the
// destination. This is the same payload DATA_PAYLOAD_OUTPUT_VARIABLE below
// blocks, named as matchers rather than variables: the two lists describe one
// boundary and have to grow together. `capture:` resolves against the full
// matcher set, not the narrower automatic-source vocabulary.
const DATA_PAYLOAD_CAPTURE_MATCHERS = new Set([
  "fileext",
  "naivefilename",
  "sourceurl",
  "urlfileext",
]);

const hasDataPayloadCapture = (rule: RoutingRule): boolean => {
  const capture = rule.find((clause) => clause.type === RULE_TYPES.CAPTURE);
  if (!capture) return false;
  return capture.value
    .split(",")
    .some((name) => DATA_PAYLOAD_CAPTURE_MATCHERS.has(name.trim().toLowerCase()));
};

const DATA_PAYLOAD_OUTPUT_VARIABLE =
  /:(?:sourceurl|sourcepath|naivefilename|naivefileext|urlfileext|finalurl|redirecturl):/;

const hasDataPayloadOutput = (rule: RoutingRule): boolean =>
  rule.some(
    (clause) =>
      (clause.type === RULE_TYPES.DESTINATION && DATA_PAYLOAD_OUTPUT_VARIABLE.test(clause.value)) ||
      (clause.type === RULE_TYPES.RENAME &&
        DATA_PAYLOAD_OUTPUT_VARIABLE.test(clause.replacement)) ||
      (clause.type === RULE_TYPES.FETCH && DATA_PAYLOAD_OUTPUT_VARIABLE.test(clause.value)),
  );

// The matcher and the shadow diagnostic must agree on which automatic
// rules can consume inline sources.
export const acceptsInlineSource = (rule: RoutingRule): boolean =>
  !hasDataPayloadCapture(rule) && !hasDataPayloadOutput(rule);
