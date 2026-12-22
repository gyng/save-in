import { webExtensionApi } from "../platform/web-extension-api.ts";
import {
  FRAME_SOURCES_COLLECT,
  FRAME_SOURCES_FOUND,
  normalizeFrameSources,
  type FrameSourcesRequest,
} from "../shared/frame-sources.ts";
import type { MessageSender } from "./messaging/protocol.ts";

const isWebUrl = (url: string | undefined): url is string =>
  url !== undefined && /^https?:/.test(url);

// A script in a frame costs the browser close to a megabyte whatever the script
// does, and pages full of advertisements have dozens of frames. So the manifest
// leaves this one out, and it is added only for a page that shows Page Sources.
const addFrameScript = async (tabId: number): Promise<void> => {
  try {
    await webExtensionApi.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content-frame.js"],
      // Otherwise one frame that never finishes loading would hold up the rest.
      injectImmediately: true,
    });
  } catch {
    // The browser refuses the whole request when the tab navigates or shows a
    // page no extension may touch.
  }
};

const send = async (tabId: number, message: object, frameId?: number): Promise<void> => {
  try {
    await webExtensionApi.tabs.sendMessage(
      tabId,
      message,
      frameId === undefined ? undefined : { frameId },
    );
  } catch {
    // The tab closed, or nothing in it listens.
  }
};

// Adding the script takes a moment, and a panel can close, reopen, or ask again
// meanwhile. Tokens only grow, so whichever request has the highest one is the
// page's current wish, however the messages overtake each other.
const latestTokens = new Map<number, number>();

// The browser names no frames without another permission, so the request goes
// to all of them and each one with media answers for itself.
export const requestFrameSources = async (
  request: FrameSourcesRequest,
  sender: MessageSender,
): Promise<void> => {
  const tabId = sender.tab?.id;
  if (tabId === undefined || sender.frameId !== 0) return;
  if (request.token < (latestTokens.get(tabId) ?? 0)) return;
  latestTokens.set(tabId, request.token);
  // Frames that already run the script ignore a second copy of it.
  if (request.active) await addFrameScript(tabId);
  if (latestTokens.get(tabId) !== request.token) return;
  await send(tabId, { type: FRAME_SOURCES_COLLECT, body: request });
};

export const relayFrameSources = async (
  report: { token: number; sources: unknown; embeds?: boolean | undefined },
  sender: MessageSender,
): Promise<void> => {
  if (sender.tab?.id === undefined || !sender.frameId) return;
  // A frame written into the page (srcdoc) has no address to come back to.
  const frameUrl = isWebUrl(sender.url) ? sender.url : sender.tab.url;
  if (!frameUrl) return;
  await send(
    sender.tab.id,
    {
      type: FRAME_SOURCES_FOUND,
      body: {
        frameId: sender.frameId,
        frameUrl,
        token: report.token,
        sources: normalizeFrameSources(report.sources),
        embeds: report.embeds === true,
      },
    },
    0,
  );
};
