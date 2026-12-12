import { collectPageSourceCandidates } from "./source-panel-model.ts";
import { matchedCssSelectorsByOrigin, sourceOriginElements } from "./css-routing.ts";
import { capturePageText } from "./page-text.ts";
import { pageTextSelectorsForPage } from "../routing/page-text.ts";
import { parseRulesCollecting } from "../routing/rule-parser.ts";
import { isAutomaticRuleClauses } from "../routing/automatic-rule.ts";
import { PREVIEW_LIMIT, type PreviewScan } from "../shared/automatic-preview.ts";
import { DATA_URL_COLLECTION_CHARACTER_BUDGET } from "../shared/data-url.ts";
import type { ResolvedContentOptions } from "../config/content-options.ts";

export const scanAutomaticPreview = (
  options: Pick<ResolvedContentOptions, "autoDownloadBackgrounds" | "autoDownloadManifests"> & {
    filenamePatterns: string;
  },
  seen: ReadonlySet<string>,
  visitStart: number,
): PreviewScan => {
  const pageUrl = String(window.location);
  const rules = parseRulesCollecting(options.filenamePatterns).rules.filter(isAutomaticRuleClauses);
  const scan: PreviewScan = {
    pageUrl,
    pageTitle: document.title,
    visitStart,
    seen: [...seen],
    text: capturePageText(document, pageTextSelectorsForPage(rules, pageUrl)),
    sources: [],
    truncated: false,
  };
  let remaining = DATA_URL_COLLECTION_CHARACTER_BUDGET;
  for (const source of collectPageSourceCandidates(document, {
    includeLinks: true,
    includeBackgrounds: options.autoDownloadBackgrounds,
    resourceHints: options.autoDownloadManifests,
  })) {
    if (source.previewable === false || source.kind === "link") continue;
    const css = matchedCssSelectorsByOrigin(sourceOriginElements(source), rules);
    remaining -= source.url.length + JSON.stringify(css).length;
    if (scan.sources.length === PREVIEW_LIMIT || remaining < 0) {
      scan.truncated = true;
      break;
    }
    scan.sources.push({ url: source.url, kind: source.kind, channel: source.channel, css });
  }
  return scan;
};
