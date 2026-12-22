import { relayFrameSources, requestFrameSources } from "../../src/background/frame-sources.ts";

const scripting = {
  executeScript: vi.fn(),
};
const sendMessage = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  (global.browser as any).scripting = scripting;
  global.browser.tabs.sendMessage = sendMessage;
});

describe("frame sources relay", () => {
  // Tokens only grow for as long as the background lives.
  let token = 0;
  let request = { active: true, token };
  beforeEach(() => {
    request = { active: true, token: (token += 10) };
  });

  test("puts the script in the page's frames before asking them", async () => {
    scripting.executeScript.mockRejectedValue(new Error("tab navigated"));
    await requestFrameSources(request, { tab: { id: 3 }, frameId: 0 });
    expect(scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ target: { tabId: 3, allFrames: true } }),
    );
    expect(sendMessage).toHaveBeenCalledWith(
      3,
      { type: "SAVE_IN_FRAME_SOURCES_COLLECT", body: request },
      undefined,
    );
  });

  test("adds no script to tell frames to stop", async () => {
    await requestFrameSources({ ...request, active: false }, { tab: { id: 3 }, frameId: 0 });
    expect(scripting.executeScript).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  test("takes requests only from a page and reports only from its frames", async () => {
    await requestFrameSources(request, { tab: { id: 3 }, frameId: 4 });
    await requestFrameSources(request, { frameId: 0 });
    const report = { token: 5, sources: [] };
    await relayFrameSources(report, { tab: { id: 3 }, frameId: 0, url: "https://page.test/" });
    await relayFrameSources(report, { tab: { id: 3 }, frameId: 4 });
    await relayFrameSources(report, { tab: { id: 3 }, frameId: 4, url: "about:srcdoc" });
    await relayFrameSources(report, { frameId: 4, url: "https://f.test/" });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("hands a report to the page with the address the browser gives", async () => {
    sendMessage.mockRejectedValue(new Error("tab closed"));
    const source = { url: "https://f.test/a.mp4", kind: "video" };
    await relayFrameSources(
      { token: 5, sources: [source, { url: "file:///etc/passwd", kind: "video" }] },
      { tab: { id: 3 }, frameId: 4, url: "https://f.test/player" },
    );
    expect(sendMessage).toHaveBeenCalledWith(
      3,
      {
        type: "SAVE_IN_FRAME_SOURCES_FOUND",
        body: {
          frameId: 4,
          frameUrl: "https://f.test/player",
          token: 5,
          sources: [source],
          embeds: false,
        },
      },
      { frameId: 0 },
    );
  });

  test("a panel that closes while the script is being added leaves nothing running", async () => {
    const page = { tab: { id: 3 }, frameId: 0 };
    let added!: () => void;
    scripting.executeScript.mockReturnValueOnce(new Promise<void>((resolve) => (added = resolve)));
    const opening = requestFrameSources(request, page);
    const closed = { active: false, token: request.token + 1 };
    await requestFrameSources(closed, page);
    added();
    await opening;
    await requestFrameSources(request, page);
    expect(sendMessage.mock.calls.map(([, message]) => message.body)).toEqual([closed]);
  });

  test("a frame without an address of its own reports as the page around it", async () => {
    const tab = { id: 3, url: "https://page.test/" };
    await relayFrameSources(
      { token: 5, sources: [], embeds: true },
      { tab, frameId: 4, url: "about:srcdoc" },
    );
    expect(sendMessage.mock.calls[0]![1].body).toMatchObject({ frameUrl: tab.url, embeds: true });
  });
});
