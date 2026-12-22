// The content reader and download acquisition live in separate execution
// contexts. Only this bounded, JSON-compatible transport contract is shared.
export const PAGE_BLOB_PORT = "SAVE_IN_PAGE_BLOB";
export const PAGE_BLOB_CHUNK_BYTES = 64 * 1024;
export const PAGE_BLOB_TIMEOUT_MS = 30_000;
// An "error" message's reason when the page's blob itself cannot be read.
export const PAGE_BLOB_UNAVAILABLE = "unavailable";

// A blob: URL stops working when its page closes, so anything that records an
// address to come back to has to point at the page instead.
export const lastingSourceUrl = (url: string, pageUrl: string | undefined): string =>
  url.startsWith("blob:") && pageUrl ? pageUrl : url;

export const isPageBlobUrl = (value: string, origin?: string): boolean => {
  try {
    const url = new URL(value);
    return (
      url.protocol === "blob:" &&
      /^https?:\/\//.test(url.origin) &&
      (origin === undefined || url.origin === origin)
    );
  } catch {
    return false;
  }
};
