// Firefox cannot rename a download in flight, and its background can neither
// fetch nor re-download a page's blob: URL. Only this page can read the bytes,
// so a click on a generated download link is taken over here and handed to the
// background as a Blob. Taking over a click makes this module responsible for
// the file: every outcome except a confirmed save replays the download natively.

// Long enough to wake a sleeping event page. Expiry may duplicate a file whose
// answer was merely late; the alternative is losing one.
const RESPONSE_TIMEOUT_MS = 15000;

type BlobDownloadPayload = { blob: Blob; url: string; filename: string };
type SendBlobDownload = (payload: BlobDownloadPayload) => Promise<boolean>;

const findBlobAnchor = (event: MouseEvent): HTMLAnchorElement | undefined => {
  const anchor = event
    .composedPath()
    .find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
  // An opaque-origin blob reads "blob:null/…" and never matches a page origin.
  return anchor?.download && anchor.href.startsWith(`blob:${window.location.origin}/`)
    ? anchor
    : undefined;
};

// The page's connect-src policy governs reads made here too. A refused read
// cannot be recovered once the page revokes its URL, so ask before cancelling
// the click. Only a synchronous request can answer inside the event; reading a
// one-byte blob of our own keeps it from ever waiting on the page's data.
const canReadBlobUrls = (): boolean => {
  const probeUrl = URL.createObjectURL(new Blob(["1"]));
  try {
    const request = new XMLHttpRequest();
    request.open("GET", probeUrl, false);
    request.send();
    return request.status === 200;
  } catch {
    return false;
  } finally {
    URL.revokeObjectURL(probeUrl);
  }
};

const sendBlobDownload: SendBlobDownload = (payload) =>
  new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(false), RESPONSE_TIMEOUT_MS);
    const finish = (started: boolean) => {
      window.clearTimeout(timer);
      resolve(started);
    };
    try {
      chrome.runtime.sendMessage({ type: "BLOB_DOWNLOAD", body: payload }, (response) => {
        finish(!chrome.runtime.lastError && response?.body?.status === "started");
      });
    } catch {
      // Extension context invalidated while the page remained alive.
      finish(false);
    }
  });

export const setupBlobDownloadRouting = (
  isDisabled: () => boolean,
  send: SendBlobDownload = sendBlobDownload,
): (() => void) => {
  const controller = new AbortController();
  // Probed at the first generated download: a refusal is reported to the page's
  // policy endpoint, so pages without such downloads must never trigger one.
  let readable: boolean | undefined;

  const replay = (url: string, filename: string) => {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    // Never attached, so neither the page nor the listener below sees this click.
    link.click();
  };

  const takeOver = async (url: string, filename: string) => {
    let blob: Blob;
    try {
      // fetch() resolves the blob before returning, so a page that revokes the
      // URL as soon as its click handler finishes cannot outrun this read.
      blob = await (await fetch(url)).blob();
    } catch {
      readable = false;
      replay(url, filename);
      return;
    }
    if (await send({ blob, url, filename })) return;
    const objectUrl = URL.createObjectURL(blob);
    replay(objectUrl, filename);
    // The browser opens the blob asynchronously after the click.
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
  };

  // Bubble phase: a page handler that cancels the click owns the outcome.
  window.addEventListener(
    "click",
    (event) => {
      if (readable === false || event.defaultPrevented || event.button !== 0) return;
      // Modified clicks mean "open elsewhere" or "save as" to the browser.
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      // Pages click generated links from script, so isTrusted alone would miss
      // the common case; require that a real gesture is behind the click.
      if (!event.isTrusted && navigator.userActivation?.isActive !== true) return;
      const anchor = findBlobAnchor(event);
      if (!anchor || isDisabled()) return;
      readable ??= canReadBlobUrls();
      if (!readable) return;
      event.preventDefault();
      void takeOver(anchor.href, anchor.download);
    },
    { signal: controller.signal },
  );

  return () => controller.abort();
};
