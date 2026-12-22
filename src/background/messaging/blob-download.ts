import { saveBlobBrowserDownload } from "../../downloads/blob-browser-download.ts";
import { MESSAGE_TYPES } from "../../shared/constants.ts";
import type { MessageOf } from "../../shared/message-protocol.ts";
import { withUrl } from "../../shared/util.ts";
import type { MessageSender, ProtocolSendResponse } from "./protocol.ts";

type BlobDownloadMessage = MessageOf<typeof MESSAGE_TYPES.BLOB_DOWNLOAD>;

export const handleBlobDownload = async (
  request: BlobDownloadMessage,
  sender: MessageSender,
  sendResponse: ProtocolSendResponse<BlobDownloadMessage>,
): Promise<void> => {
  const { blob, url, filename } = request.body;
  const pageUrl = sender.tab?.url;
  // The claimed URL feeds the filters and rules, so it must name the page that
  // sent the bytes. Private downloads stay with the browser, as they do for the
  // other Firefox replacement path.
  const admitted =
    pageUrl !== undefined &&
    sender.tab?.incognito !== true &&
    withUrl(
      url,
      (source) => source.protocol === "blob:" && source.origin === new URL(pageUrl).origin,
      false,
    );
  sendResponse({
    type: MESSAGE_TYPES.BLOB_DOWNLOAD,
    body: {
      status: admitted
        ? await saveBlobBrowserDownload({ blob, url, filename, pageUrl })
        : "skipped",
    },
  });
};
