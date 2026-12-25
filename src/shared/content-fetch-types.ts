import { MESSAGE_TYPES } from "./constants.ts";
import {
  isImageConversionFormat,
  isImageInput,
  isImageQuality,
  type ImageConversionTarget,
} from "./image-conversion.ts";

// Which credentials an extension-owned fetch sends. The type is a fetch
// contract, so it lives here with the rest of them; config/fetch-credentials.ts
// keeps getExtensionFetchCredentials, which is the part that reads the option.
export type ExtensionFetchCredentials = "include" | "omit";

export type ContentFetchResult = {
  sha256: string;
  downloadUrl: string;
  ownedObjectUrl?: string;
  offscreenRequestId?: string;
};

export type BlobContent = Pick<Blob, "type" | "size" | "arrayBuffer">;

export type OffscreenFetchRequest = {
  type: typeof MESSAGE_TYPES.OFFSCREEN_FETCH;
  url: string;
  // Required: the response cannot carry it back, so a request the sender did
  // not name is a blob it can never release.
  requestId: string;
  hash?: string;
  // Accepted for compatibility with a background from an older extension
  // instance. Streaming hashing no longer applies this limit.
  maxBytes?: number;
  credentials?: "include" | "omit";
};

export type OffscreenFetchCancelRequest = {
  type: typeof MESSAGE_TYPES.OFFSCREEN_FETCH_CANCEL;
  requestId: string;
};

export type OffscreenBlobReleaseRequest = {
  type: typeof MESSAGE_TYPES.OFFSCREEN_BLOB_RELEASE;
  requestId: string;
};

// The worker relays base64 port chunks unchanged; the document decodes them.
export type OffscreenBlobAppendRequest = {
  type: typeof MESSAGE_TYPES.OFFSCREEN_BLOB_APPEND;
  requestId: string;
  data: string;
};

export type OffscreenBlobCompleteRequest = {
  type: typeof MESSAGE_TYPES.OFFSCREEN_BLOB_COMPLETE;
  requestId: string;
  mime: string;
};

export type OffscreenImageConvertRequest = ImageConversionTarget & {
  type: typeof MESSAGE_TYPES.OFFSCREEN_IMAGE_CONVERT;
  requestId: string;
};

export type OffscreenFetchResponse = {
  blobUrl?: string;
  hash?: string;
  error?: string;
  // HTTP failure detail lets the background extend Referer protection to the
  // redirected target and retry (#193). Optional so responses from an
  // offscreen document of an older extension instance stay valid.
  status?: number;
  finalUrl?: string;
  // The new file extension, present only when an image was converted.
  converted?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isOffscreenFetchRequest = (value: unknown): value is OffscreenFetchRequest =>
  isRecord(value) &&
  value.type === MESSAGE_TYPES.OFFSCREEN_FETCH &&
  typeof value.url === "string" &&
  typeof value.requestId === "string" &&
  (typeof value.hash === "undefined" || typeof value.hash === "string") &&
  (typeof value.credentials === "undefined" ||
    value.credentials === "include" ||
    value.credentials === "omit") &&
  (typeof value.maxBytes === "undefined" ||
    (typeof value.maxBytes === "number" &&
      Number.isSafeInteger(value.maxBytes) &&
      value.maxBytes >= 0));

export const isOffscreenFetchCancelRequest = (
  value: unknown,
): value is OffscreenFetchCancelRequest =>
  isRecord(value) &&
  value.type === MESSAGE_TYPES.OFFSCREEN_FETCH_CANCEL &&
  typeof value.requestId === "string";

export const isOffscreenBlobReleaseRequest = (
  value: unknown,
): value is OffscreenBlobReleaseRequest =>
  isRecord(value) &&
  value.type === MESSAGE_TYPES.OFFSCREEN_BLOB_RELEASE &&
  typeof value.requestId === "string";

export const isOffscreenBlobAppendRequest = (value: unknown): value is OffscreenBlobAppendRequest =>
  isRecord(value) &&
  value.type === MESSAGE_TYPES.OFFSCREEN_BLOB_APPEND &&
  typeof value.requestId === "string" &&
  typeof value.data === "string";

export const isOffscreenBlobCompleteRequest = (
  value: unknown,
): value is OffscreenBlobCompleteRequest =>
  isRecord(value) &&
  value.type === MESSAGE_TYPES.OFFSCREEN_BLOB_COMPLETE &&
  typeof value.requestId === "string" &&
  typeof value.mime === "string";

export const isOffscreenImageConvertRequest = (
  value: unknown,
): value is OffscreenImageConvertRequest =>
  isRecord(value) &&
  value.type === MESSAGE_TYPES.OFFSCREEN_IMAGE_CONVERT &&
  typeof value.requestId === "string" &&
  isImageConversionFormat(value.format) &&
  isImageQuality(value.quality) &&
  Array.isArray(value.from) &&
  value.from.every(isImageInput);

export const OFFSCREEN_IMAGE_NOT_HELD = "offscreen image is no longer held";

export const isOffscreenFetchResponse = (value: unknown): value is OffscreenFetchResponse =>
  isRecord(value) &&
  ["blobUrl", "hash", "error", "finalUrl", "converted"].every(
    (key) => typeof value[key] === "undefined" || typeof value[key] === "string",
  ) &&
  (typeof value.status === "undefined" || typeof value.status === "number");
