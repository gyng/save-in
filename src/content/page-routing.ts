import { parseRulesForMatching } from "../routing/rule-parser.ts";
import { isEligibleAutomaticRoutingRule } from "../automation/automatic-routing.ts";
import { cssSelectorsForRules } from "./css-routing.ts";

const compile = (patterns: string) => {
  const rules = parseRulesForMatching(patterns);
  return {
    patterns,
    rules,
    automaticRules: rules.filter(isEligibleAutomaticRoutingRule),
    hasCssSelectors: cssSelectorsForRules(rules).length > 0,
  };
};

// Click gestures, Page Sources, previews and automatic discovery share one
// immutable ruleset per content script. Never retain older settings here.
let current: ReturnType<typeof compile> | undefined;
export const pageRouting = (patterns: string) => {
  if (current?.patterns !== patterns) current = compile(patterns);
  return current;
};
