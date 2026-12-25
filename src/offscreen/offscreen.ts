// Chrome offscreen document (Chrome-only). A service worker has no
// URL.createObjectURL, so fetched downloads would otherwise be base64-encoded
// into a data: URL in memory (1.33x size + Chrome's data-URL cap). This page
// has a DOM: it fetches the URL and returns a blob object URL the service
// worker can hand to chrome.downloads.download — no base64, no size cap.
//
// When message.hash is set (e.g. "SHA-256"), it also digests the SAME fetched
// bytes and returns the hex hash, so a :sha256: download is fetched once here
// for both the filename and the save rather than fetched again by the worker.

import {
  isOffscreenBlobAppendRequest,
  isOffscreenBlobCompleteRequest,
  isOffscreenFetchCancelRequest,
  isOffscreenBlobReleaseRequest,
  isOffscreenFetchRequest,
  isOffscreenImageConvertRequest,
  OFFSCREEN_IMAGE_NOT_HELD,
  type OffscreenImageConvertRequest,
  type OffscreenFetchResponse,
} from "../shared/content-fetch-types.ts";
import {
  DEFAULT_FETCH_RESPONSE_TIMEOUT_MS,
  fetchFollowingRedirects,
} from "../shared/redirect-fetch.ts";
import { readResponseContent } from "../shared/streaming-content.ts";
import { convertImageBlob } from "../shared/image-conversion.ts";

const activeFetches = new Map<string, AbortController>();
const blobUrls = new Map<string, string>();
const assemblingBlobs = new Map<string, Uint8Array<ArrayBuffer>[]>();
// The worker awaits this document before sending each chunk, so a save
// canceled during that await delivers its chunk after the cancel. Without a
// record of the cancel, that chunk would start an assembly nothing releases.
// Request IDs are random UUIDs, so the bound only has to outlast one append.
const CANCELED_ASSEMBLY_LIMIT = 256;
const canceledAssemblies = new Set<string>();

const rememberCanceled = (requestId: string): void => {
  canceledAssemblies.add(requestId);
  if (canceledAssemblies.size <= CANCELED_ASSEMBLY_LIMIT) return;
  const [oldest] = canceledAssemblies;
  if (oldest !== undefined) canceledAssemblies.delete(oldest);
};

// The service worker cannot observe redirect hops itself, so an HTTP failure
// reports the redirected final URL back for Referer-rule extension (#193).
class HttpFailure extends Error {
  status: number;
  finalUrl: string;
  constructor(status: number, finalUrl: string) {
    super(`HTTP ${status}`);
    this.status = status;
    this.finalUrl = finalUrl;
  }
}

const releaseBlob = (requestId: string): boolean => {
  const blobUrl = blobUrls.get(requestId);
  if (!blobUrl) return false;
  blobUrls.delete(requestId);
  URL.revokeObjectURL(blobUrl);
  return true;
};

const convertHeldImage = async ({
  requestId,
  format,
  quality,
  from,
}: OffscreenImageConvertRequest): Promise<OffscreenFetchResponse> => {
  const originalUrl = blobUrls.get(requestId);
  if (!originalUrl) return { error: OFFSCREEN_IMAGE_NOT_HELD };
  const converted = await convertImageBlob(await (await fetch(originalUrl)).blob(), {
    format,
    quality,
    from,
  });
  if (!converted) return {};
  // A cancel during the conversion already released the original; a new URL
  // stored now would have no owner left to release it.
  if (blobUrls.get(requestId) !== originalUrl) return { error: "offscreen conversion canceled" };
  URL.revokeObjectURL(originalUrl);
  const blobUrl = URL.createObjectURL(converted.blob);
  blobUrls.set(requestId, blobUrl);
  return { blobUrl, converted: converted.extension };
};

chrome.runtime.onMessage.addListener(
  (
    message: unknown,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: OffscreenFetchResponse | { canceled: boolean }) => void,
  ) => {
    if (isOffscreenFetchCancelRequest(message)) {
      const controller = activeFetches.get(message.requestId);
      controller?.abort();
      const assembling = assemblingBlobs.delete(message.requestId);
      rememberCanceled(message.requestId);
      sendResponse({
        canceled: Boolean(controller) || assembling || releaseBlob(message.requestId),
      });
      return false;
    }
    if (isOffscreenBlobReleaseRequest(message)) {
      sendResponse({ canceled: releaseBlob(message.requestId) });
      return false;
    }
    if (isOffscreenBlobAppendRequest(message)) {
      if (canceledAssemblies.has(message.requestId)) {
        sendResponse({ canceled: true });
        return false;
      }
      const parts = assemblingBlobs.get(message.requestId) ?? [];
      assemblingBlobs.set(message.requestId, parts);
      const binary = atob(message.data);
      parts.push(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
      sendResponse({ canceled: false });
      return false;
    }
    if (isOffscreenBlobCompleteRequest(message)) {
      if (canceledAssemblies.has(message.requestId)) {
        sendResponse({ error: "offscreen blob assembly canceled" });
        return false;
      }
      const parts = assemblingBlobs.get(message.requestId) ?? [];
      assemblingBlobs.delete(message.requestId);
      releaseBlob(message.requestId);
      const blobUrl = URL.createObjectURL(new Blob(parts, { type: message.mime }));
      blobUrls.set(message.requestId, blobUrl);
      sendResponse({ blobUrl });
      return false;
    }
    if (isOffscreenImageConvertRequest(message)) {
      convertHeldImage(message)
        .catch((error): OffscreenFetchResponse => ({ error: String(error) }))
        .then(sendResponse);
      return true;
    }
    if (!isOffscreenFetchRequest(message)) {
      return false;
    }

    const requestId = message.requestId;
    const controller = new AbortController();
    activeFetches.set(requestId, controller);

    // Missing credentials preserves compatibility with an older background
    // that survived an update long enough to message this document.
    fetchFollowingRedirects(
      message.url,
      { credentials: message.credentials ?? "include", signal: controller.signal },
      DEFAULT_FETCH_RESPONSE_TIMEOUT_MS,
    )
      .then(async (res) => {
        if (!res.ok) {
          // The failure body must not keep its connection alive across a retry.
          if (res.body) await res.body.cancel().catch(() => {});
          throw new HttpFailure(res.status, res.url || "");
        }
        return readResponseContent(res, Boolean(message.hash), controller.signal);
      })
      .then(({ blob, sha256 }) => {
        if (controller.signal.aborted) {
          throw (
            controller.signal.reason ?? new DOMException("The operation was aborted", "AbortError")
          );
        }
        const blobUrl = URL.createObjectURL(blob);
        // Ownership is explicit: the background releases this URL after a
        // terminal downloads event. A fixed timer can revoke a very large or
        // paused download while Chrome is still consuming it.
        blobUrls.set(requestId, blobUrl);

        sendResponse({ blobUrl, ...(message.hash ? { hash: sha256 } : {}) });
      })
      .catch((e) =>
        sendResponse(
          e instanceof HttpFailure
            ? {
                error: e.message,
                status: e.status,
                ...(e.finalUrl ? { finalUrl: e.finalUrl } : {}),
              }
            : { error: String((e && e.message) || e) },
        ),
      )
      .finally(() => activeFetches.delete(requestId));

    return true; // sendResponse is called asynchronously
  },
);
