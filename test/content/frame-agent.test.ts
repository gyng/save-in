// @vitest-environment jsdom
import { startFrameAgent } from "../../src/content/frame-agent.ts";

test("stays silent in a frame until Page Sources asks for its media", () => {
  document.body.innerHTML = '<video src="https://cdn.test/a.mp4"></video>';
  const addListener = vi.fn();
  const sendMessage = vi.fn();
  global.chrome.runtime.onMessage.addListener = addListener;
  (global.chrome.runtime as any).sendMessage = sendMessage;
  startFrameAgent();
  const tell = (message: unknown) => addListener.mock.calls[0]![0](message);
  tell(null);
  tell({ type: "WAKE_WARM" });
  tell({ type: "SAVE_IN_FRAME_SOURCES_COLLECT", body: { active: "yes" } });
  expect(sendMessage).not.toHaveBeenCalled();
  tell({ type: "SAVE_IN_FRAME_SOURCES_COLLECT", body: { active: true, token: 7 } });
  expect(sendMessage.mock.calls[0]![0]).toMatchObject({
    type: "FRAME_SOURCES",
    body: { token: 7, sources: [{ url: "https://cdn.test/a.mp4", kind: "video" }] },
  });
});

test("tolerates an extension context that is already gone", () => {
  global.chrome.runtime.onMessage.addListener = vi.fn(() => {
    throw new Error("Extension context invalidated");
  });
  expect(() => startFrameAgent()).not.toThrow();
});
