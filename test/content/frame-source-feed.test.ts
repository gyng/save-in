// @vitest-environment jsdom
import { createFrameSourceFeed } from "../../src/content/frame-source-feed.ts";
import type { PageSourceCandidate } from "../../src/content/source-panel-model.ts";
import type { FrameSourcesReport } from "../../src/shared/frame-sources.ts";

const LIVE = { live: true, resourceHints: true };
let deliver: (report: FrameSourcesReport) => void;
const request = vi.fn();
const unsubscribe = vi.fn();
const onChange = vi.fn<(sources: PageSourceCandidate[]) => void>();
let feed: ReturnType<typeof createFrameSourceFeed>;

const token = (): number => request.mock.lastCall![0].token;
const report = (frameId: number, frameUrl: string, changes: Partial<FrameSourcesReport> = {}) =>
  deliver({
    frameId,
    frameUrl,
    embeds: false,
    token: token(),
    sources: [{ url: `https://cdn.test/${frameId}.mp4`, kind: "video" }],
    ...changes,
  });
const frame = (src: string) => {
  const element = document.createElement("iframe");
  element.setAttribute("src", src);
  document.body.append(element);
  return element;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  document.body.innerHTML = "";
  feed = createFrameSourceFeed(
    {
      request,
      subscribe: (listener) => {
        deliver = listener;
        return unsubscribe;
      },
    },
    onChange,
  );
});
afterEach(() => {
  feed.dispose();
  vi.useRealTimers();
});

test("asks nothing of a page without frames", () => {
  feed.refresh(LIVE);
  feed.dispose();
  expect(request).not.toHaveBeenCalled();
  expect(unsubscribe).toHaveBeenCalled();
});

test("lists what frames report, beside the frame it came from", () => {
  const player = frame("https://a.test/player");
  const moved = frame("https://b.test/start");
  frame("https://c.test/1");
  frame("https://c.test/2");
  frame("https://[bad");
  feed.refresh(LIVE);
  expect(request).toHaveBeenCalledWith({ active: true, token: token(), ...LIVE });
  report(1, "https://a.test/player");
  report(2, "https://b.test/later", {
    sources: [{ url: "blob:https://b.test/1", kind: "video", bytes: 5, streaming: true }],
  });
  report(3, "https://c.test/3");
  expect(onChange.mock.lastCall![0]).toMatchObject([
    { element: player, frameUrl: "https://a.test/player", kind: "video" },
    { element: moved, blobState: "stream", bytes: 5 },
    { element: document.body },
  ]);
});

test("ignores answers it did not ask for and bounds how many frames count", () => {
  const early = { frameId: 1, frameUrl: "https://a.test/", sources: [], embeds: false };
  deliver({ ...early, token: Date.now() });
  frame("https://a.test/");
  feed.refresh(LIVE);
  deliver({ ...early, token: token() - 1 });
  expect(onChange).not.toHaveBeenCalled();
  for (let id = 1; id <= 60; id += 1) report(id, "https://a.test/");
  expect(onChange.mock.lastCall![0]).toHaveLength(40);
});

test("frames without media leave room for those with it", () => {
  frame("https://a.test/");
  feed.refresh(LIVE);
  for (let id = 1; id <= 60; id += 1) report(id, "https://a.test/", { sources: [] });
  expect(onChange).not.toHaveBeenCalled();
  report(61, "https://a.test/");
  expect(onChange.mock.lastCall![0]).toHaveLength(1);
  report(61, "https://a.test/", { sources: [], embeds: true });
  expect(onChange.mock.lastCall![0]).toEqual([]);
  vi.advanceTimersByTime(2000);
  expect(request).toHaveBeenCalledTimes(2);
});

test("asks again when a frame loads, and drops frames that no longer answer", () => {
  const first = frame("https://a.test/");
  frame("https://b.test/");
  feed.refresh(LIVE);
  report(1, "https://a.test/");
  report(2, "https://b.test/");
  vi.advanceTimersByTime(1500);
  expect(onChange).toHaveBeenCalledTimes(2);

  document.body.append(document.createElement("img"));
  document.querySelector("img")!.dispatchEvent(new Event("load"));
  document.dispatchEvent(new Event("load"));
  vi.advanceTimersByTime(2000);
  expect(request).toHaveBeenCalledTimes(1);
  first.dispatchEvent(new Event("load"));
  vi.advanceTimersByTime(300);
  expect(request).toHaveBeenCalledTimes(2);
  report(2, "https://b.test/");
  vi.advanceTimersByTime(1500);
  expect(onChange.mock.lastCall![0]).toMatchObject([{ url: "https://cdn.test/2.mp4" }]);

  document.body.innerHTML = "";
  feed.refresh(LIVE);
  expect(onChange.mock.lastCall![0]).toEqual([]);
  feed.dispose();
  expect(request.mock.lastCall![0]).toMatchObject({ active: false });
});

test("does not follow frame loads when live updates are off", () => {
  const element = frame("https://a.test/");
  feed.refresh({ live: false, resourceHints: false });
  element.dispatchEvent(new Event("load"));
  vi.advanceTimersByTime(300);
  expect(request).toHaveBeenCalledTimes(1);
});

test("a page that keeps changing or reloading its frames is not asked every time", () => {
  const element = frame("https://a.test/");
  feed.refresh(LIVE);
  feed.refresh(LIVE);
  feed.prune();
  expect(request).toHaveBeenCalledTimes(1);
  for (let elapsed = 0; elapsed < 1900; elapsed += 100) {
    element.dispatchEvent(new Event("load"));
    vi.advanceTimersByTime(100);
  }
  expect(request).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(100);
  expect(request).toHaveBeenCalledTimes(2);

  feed.refresh({ ...LIVE, resourceHints: false });
  expect(request).toHaveBeenCalledTimes(3);
  frame("https://b.test/");
  feed.refresh({ ...LIVE, resourceHints: false });
  expect(request).toHaveBeenCalledTimes(4);
  element.replaceWith(document.createElement("iframe"));
  feed.refresh({ ...LIVE, resourceHints: false });
  expect(request).toHaveBeenCalledTimes(5);
});

test("a removed frame takes its media with it", () => {
  const element = frame("https://a.test/");
  feed.refresh(LIVE);
  report(1, "https://a.test/");
  element.remove();
  feed.prune();
  expect(onChange.mock.lastCall![0]).toEqual([]);
});

test("ignores what a removed frame had already sent", () => {
  const player = frame("https://a.test/");
  feed.refresh(LIVE);
  const asked = token();
  player.remove();
  feed.prune();
  report(1, "https://a.test/", { token: asked });
  expect(onChange).not.toHaveBeenCalled();
});

test("asks about frames in shadow roots and frames inside frames", () => {
  frame("https://a.test/");
  const host = document.body.appendChild(document.createElement("div"));
  const shadow = host.attachShadow({ mode: "open" });
  const player = shadow.appendChild(document.createElement("iframe"));
  feed.refresh(LIVE);
  vi.advanceTimersByTime(2000);
  feed.watch(shadow);
  player.dispatchEvent(new Event("load"));
  vi.advanceTimersByTime(300);
  expect(request).toHaveBeenCalledTimes(2);

  vi.advanceTimersByTime(2000);
  report(1, "https://a.test/", { sources: [], embeds: true });
  vi.advanceTimersByTime(300);
  expect(request).toHaveBeenCalledTimes(3);
});

test("a page the user goes back to outranks the page they left", () => {
  frame("https://a.test/");
  feed.refresh(LIVE);
  vi.advanceTimersByTime(60000);
  const other = Date.now();
  feed.refresh({ ...LIVE, live: false });
  expect(token()).toBeGreaterThanOrEqual(other);
});

test("stopping outranks the request before it", () => {
  frame("https://a.test/");
  feed.refresh(LIVE);
  const asked = token();
  // The clock can stand still between the two, or even go back.
  vi.setSystemTime(Date.now() - 5000);
  feed.dispose();
  expect(request.mock.lastCall![0]).toEqual({ active: false, token: asked + 1 });
});
