// The content script supplies bounded observations to the background. Only
// Options receives the resulting paths, History references and allowances.
import {
  isCssSelectorAttestation,
  type CssSelectorAttestation,
} from "./css-selector-attestation.ts";
import {
  isPageSourceKind,
  isPageSourceChannel,
  type PageSourceKind,
  type PageSourceChannel,
} from "./page-source.ts";
import { isPageTextCapture, type PageTextCapture } from "./page-text-capture.ts";
import { isStringKeyedRecord } from "./util.ts";

export const AUTOMATIC_SCAN_REQUEST = "SAVE_IN_AUTOMATIC_SCAN";
export const PREVIEW_LIMIT = 500;

export type PreviewSource = {
  url: string;
  kind: PageSourceKind;
  channel?: PageSourceChannel | undefined;
  css: CssSelectorAttestation;
};

export type PreviewScan = {
  pageUrl: string;
  pageTitle: string;
  visitStart: number;
  seen: string[];
  sources: PreviewSource[];
  text: PageTextCapture;
  truncated: boolean;
};

export const isPreviewScan = (value: unknown): value is PreviewScan =>
  isStringKeyedRecord(value) &&
  typeof value.pageUrl === "string" &&
  typeof value.pageTitle === "string" &&
  typeof value.visitStart === "number" &&
  Number.isFinite(value.visitStart) &&
  typeof value.truncated === "boolean" &&
  isPageTextCapture(value.text) &&
  Array.isArray(value.seen) &&
  value.seen.every((key: unknown) => typeof key === "string") &&
  Array.isArray(value.sources) &&
  value.sources.length <= PREVIEW_LIMIT &&
  value.sources.every(
    (item: unknown) =>
      isStringKeyedRecord(item) &&
      typeof item.url === "string" &&
      isPageSourceKind(item.kind) &&
      (item.channel === undefined || isPageSourceChannel(item.channel)) &&
      isCssSelectorAttestation(item.css),
  );

export type PreviewTab = { id: number; url: string; title: string };
export type PreviewRow = {
  url: string;
  path?: string;
  historyId?: string;
  reason:
    | "save"
    | "disabled"
    | "excluded"
    | "unmatched"
    | "duplicate"
    | "seen"
    | "visit"
    | "budget"
    | "invalid";
};

export type AutomaticPreview = {
  rows: PreviewRow[];
  enabled: boolean;
  paused: boolean;
  truncated: boolean;
  visitRemaining: number;
  visitLimit: number;
  remaining: number;
  limit: number;
  nextAt: number | null;
};
