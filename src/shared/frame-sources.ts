// Media found in an embedded frame crosses three contexts: the frame's own
// script finds it, the background relays it, and the top page's Page Sources
// lists it. None may import another, so their shared terms live here.
import { isStringKeyedRecord } from "./util.ts";

/** Background to every frame of a tab: report media, or stop. */
export const FRAME_SOURCES_COLLECT = "SAVE_IN_FRAME_SOURCES_COLLECT";
/** Background to the top page: what one frame reported. */
export const FRAME_SOURCES_FOUND = "SAVE_IN_FRAME_SOURCES_FOUND";

export type FrameSourcesRequest = {
  active: boolean;
  // Every answer repeats it, so answers to an earlier request can be dropped.
  token: number;
  live?: boolean | undefined;
  resourceHints?: boolean | undefined;
};

const FRAME_SOURCE_KINDS = ["video", "audio", "stream"] as const;
export type FrameSource = {
  url: string;
  kind: (typeof FRAME_SOURCE_KINDS)[number];
  bytes?: number | undefined;
  /** A player's live MediaSource, which no download can read. */
  streaming?: boolean | undefined;
};
export type FrameSourcesReport = {
  frameId: number;
  frameUrl: string;
  token: number;
  sources: FrameSource[];
  /** The frame embedded another one, which has not been asked yet. */
  embeds: boolean;
};

// A frame can hold any site, advertisements included. These bound what one can
// add to the list of the page around it.
export const FRAME_SOURCE_LIMIT = 50;
const FRAME_SOURCE_URL_LIMIT = 4096;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const isFrameSourceKind = (value: unknown): value is FrameSource["kind"] =>
  FRAME_SOURCE_KINDS.some((kind) => kind === value);

export const isFrameSourcesRequest = (value: unknown): value is FrameSourcesRequest =>
  isStringKeyedRecord(value) &&
  typeof value.active === "boolean" &&
  isCount(value.token) &&
  ["live", "resourceHints"].every(
    (key) => value[key] === undefined || typeof value[key] === "boolean",
  );

export const normalizeFrameSources = (value: unknown): FrameSource[] => {
  if (!Array.isArray(value)) return [];
  return value.slice(0, FRAME_SOURCE_LIMIT).flatMap((source: unknown): FrameSource[] => {
    if (
      !isStringKeyedRecord(source) ||
      typeof source.url !== "string" ||
      source.url.length > FRAME_SOURCE_URL_LIMIT ||
      !/^(?:https?|blob):/.test(source.url) ||
      !isFrameSourceKind(source.kind)
    )
      return [];
    return [
      {
        url: source.url,
        kind: source.kind,
        ...(isCount(source.bytes) && source.bytes > 0 ? { bytes: source.bytes } : {}),
        ...(source.streaming === true ? { streaming: true } : {}),
      },
    ];
  });
};

export const parseFrameSourcesReport = (value: unknown): FrameSourcesReport | null =>
  isStringKeyedRecord(value) &&
  isCount(value.frameId) &&
  isCount(value.token) &&
  typeof value.frameUrl === "string"
    ? {
        frameId: value.frameId,
        frameUrl: value.frameUrl,
        token: value.token,
        sources: normalizeFrameSources(value.sources),
        embeds: value.embeds === true,
      }
    : null;
