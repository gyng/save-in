// @vitest-environment jsdom
import { createFrameSourceReporter } from "../../src/content/frame-source-reporter.ts";

let sendMessage: ReturnType<typeof vi.fn>;
let onResources: (list: { getEntries: () => Array<{ name: string }> }) => void;
const observe = vi.fn();
const reports = () => sendMessage.mock.calls.map(([message]) => message.body);
const settle = () => vi.advanceTimersByTimeAsync(600);

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  sendMessage = vi.fn((_message, callback) => callback?.());
  (global.chrome.runtime as any).sendMessage = sendMessage;
  observe.mockClear();
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      constructor(callback: typeof onResources) {
        onResources = callback;
      }
      observe = observe;
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("reports video and audio, and leaves images and links out", () => {
  document.body.innerHTML = `<video src="https://cdn.test/a.mp4"></video>
    <img src="https://cdn.test/a.png"><a href="https://cdn.test/b.mp4">b</a>`;
  createFrameSourceReporter().handle({ active: true, token: 7 });
  expect(reports()).toEqual([
    { token: 7, sources: [{ url: "https://cdn.test/a.mp4", kind: "video" }], embeds: false },
  ]);
  expect(observe).not.toHaveBeenCalled();
});

test("stays silent without media, then follows changes until told to stop", async () => {
  const reporter = createFrameSourceReporter();
  const host = document.createElement("div");
  host.attachShadow({ mode: "open" });
  document.body.append(host);
  reporter.handle({ active: true, token: 1, live: true, resourceHints: true });
  expect(sendMessage).not.toHaveBeenCalled();

  host.shadowRoot!.innerHTML = '<audio src="https://cdn.test/a.mp3"></audio>';
  await settle();
  expect(reports()).toHaveLength(1);
  document.body.append(document.createElement("p"));
  await settle();
  expect(reports()).toHaveLength(1);
  host.remove();
  await settle();
  expect(reports().at(-1)).toEqual({ token: 1, sources: [], embeds: false });

  document.body.innerHTML = '<video src="https://cdn.test/late.mp4"></video>';
  await Promise.resolve();
  reporter.handle({ active: false, token: 2 });
  await settle();
  expect(reports()).toHaveLength(2);
});

test("a fetched media file prompts another look, other requests do not", async () => {
  const reporter = createFrameSourceReporter();
  reporter.handle({ active: true, token: 1, live: true, resourceHints: true });
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([
    { name: "https://cdn.test/f.mp4", encodedBodySize: 900 },
  ] as unknown as PerformanceEntryList);
  onResources({ getEntries: () => [{ name: "https://cdn.test/app.js" }] });
  await settle();
  expect(sendMessage).not.toHaveBeenCalled();
  onResources({ getEntries: () => [{ name: "https://cdn.test/f.mp4" }] });
  await settle();
  expect(reports()[0].sources).toEqual([
    { url: "https://cdn.test/f.mp4", kind: "video", bytes: 900 },
  ]);
  reporter.handle({ active: false, token: 2 });
});

test("a stream's pieces stay hidden after the player clears its records", async () => {
  const pieces = (count: number) =>
    Array.from({ length: count }, (_value, index) => ({
      name: `https://cdn.test/film/${index}.mp4`,
    })) as unknown as PerformanceEntryList;
  const entries = vi.spyOn(performance, "getEntriesByType").mockReturnValue(pieces(13));
  const reporter = createFrameSourceReporter();
  reporter.handle({ active: true, token: 1, live: true, resourceHints: true });
  entries.mockReturnValue(pieces(3));
  onResources({ getEntries: () => [{ name: "https://cdn.test/film/2.mp4" }] });
  await settle();
  reporter.handle({ active: false, token: 2 });
  expect(sendMessage).not.toHaveBeenCalled();
});

test("marks a player's stream", async () => {
  document.body.innerHTML = "<video></video>";
  Object.defineProperties(document.querySelector("video"), {
    currentSrc: { value: "blob:http://localhost/mse" },
    readyState: { value: 1 },
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const probes: HTMLVideoElement[] = [];
  const create = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
    const element = create(tag);
    if (element instanceof HTMLVideoElement) probes.push(element);
    return element;
  });
  createFrameSourceReporter().handle({ active: true, token: 1 });
  probes[0]!.dispatchEvent(new Event("error"));
  await settle();
  expect(reports().at(-1).sources).toEqual([
    { url: "blob:http://localhost/mse", kind: "video", streaming: true },
  ]);
});

test("stops for good once the extension is gone", async () => {
  document.body.innerHTML = '<video src="https://cdn.test/a.mp4"></video>';
  sendMessage.mockImplementation(() => {
    throw new Error("Extension context invalidated");
  });
  createFrameSourceReporter().handle({ active: true, token: 1, live: true });
  document.body.innerHTML = '<video src="https://cdn.test/b.mp4"></video>';
  await settle();
  expect(sendMessage).toHaveBeenCalledTimes(1);
});

test("tells the page when it embeds a frame of its own, but only while followed", async () => {
  document.body.innerHTML = "<iframe></iframe><img>";
  const loaded = async (selector: string) => {
    document.querySelector(selector)!.dispatchEvent(new Event("load"));
    await settle();
  };
  const reporter = createFrameSourceReporter();
  reporter.handle({ active: true, token: 1, live: true });
  await loaded("img");
  document.dispatchEvent(new Event("load"));
  expect(sendMessage).not.toHaveBeenCalled();
  await loaded("iframe");
  expect(reports()).toEqual([{ token: 1, sources: [], embeds: true }]);
  reporter.handle({ active: false, token: 2 });
  await loaded("iframe");
  expect(reports()).toHaveLength(1);
});

test("stops following when live updates are turned off", async () => {
  const reporter = createFrameSourceReporter();
  reporter.handle({ active: true, token: 1, live: true });
  reporter.handle({ active: true, token: 2, live: false });
  document.body.innerHTML = '<video src="https://cdn.test/a.mp4"></video>';
  await settle();
  expect(sendMessage).not.toHaveBeenCalled();
});

test("never sends inline media, which can be of any size", () => {
  document.body.innerHTML = '<video src="data:video/mp4;base64,AAAA"></video>';
  createFrameSourceReporter().handle({ active: true, token: 1 });
  expect(sendMessage).not.toHaveBeenCalled();
});
