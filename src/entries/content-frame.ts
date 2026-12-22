import { startFrameAgent } from "../content/frame-agent.ts";

// Added each time Page Sources asks a page's frames for media, so one frame can
// receive it more than once. The mark lives in the extension's own view of
// the window, where the page can neither see nor set it.
const RUNNING = Symbol.for("save-in-frame-agent");

// An update or reload of the extension leaves the mark behind with an agent that
// can no longer reach the background, and calling into it may throw.
const isRunning = (): boolean => {
  try {
    return Reflect.get(window, RUNNING)?.() === true;
  } catch {
    return false;
  }
};

// content.ts serves the page itself.
if (window.top !== window && !isRunning()) {
  Reflect.defineProperty(window, RUNNING, {
    value: () => Boolean(chrome.runtime?.id),
    configurable: true,
  });
  startFrameAgent();
}
