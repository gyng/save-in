// Shared because the background names where a notification click should land and
// the options page, which it cannot import, goes there.

// Element IDs in options.html.
export const OPTIONS_TARGETS = Object.freeze({
  HISTORY: "section-history",
  RULES: "filenamePatterns",
  PREFER_LINKS: "preferLinks",
  PREFER_LINKS_FILTER: "preferLinksFilter",
  EXTERNAL_REQUESTS: "external-download-rejections",
  BROWSER_LAST_USED: "browserDownloadsUpdateLastUsed",
});

export type OptionsTarget = (typeof OPTIONS_TARGETS)[keyof typeof OPTIONS_TARGETS];

export const isOptionsTarget = (value: unknown): value is OptionsTarget =>
  Object.values(OPTIONS_TARGETS).some((target) => target === value);
