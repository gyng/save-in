import { FRAME_SOURCES_COLLECT, isFrameSourcesRequest } from "../shared/frame-sources.ts";
import { createFrameSourceReporter } from "./frame-source-reporter.ts";

// Loaded into embedded frames only while Page Sources is open on their page (see
// background/frame-sources.ts). It neither scans nor messages the background
// until it is asked. Automatic saves stay out of frames: a rule names the page
// the user trusts, not whichever advertiser that page embeds.
export const startFrameAgent = (): void => {
  const reporter = createFrameSourceReporter();
  try {
    chrome.runtime.onMessage.addListener((message) => {
      const body: unknown = message?.body;
      if (message?.type === FRAME_SOURCES_COLLECT && isFrameSourcesRequest(body)) {
        reporter.handle(body);
      }
    });
  } catch {
    // Extension context invalidated before the frame finished loading.
  }
};
