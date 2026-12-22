// @vitest-environment jsdom
import { setupBlobDownloadRouting } from "../../src/content/blob-download.ts";

const BLOB_URL = `blob:${window.location.origin}/id`;
let activation = true;
let probeStatus = 200;
let stop: () => void;
let replayed: Array<{ href: string; download: string }>;
const send = vi.fn<NonNullable<Parameters<typeof setupBlobDownloadRouting>[1]>>();
const fetchBlob = vi.fn();

beforeEach(() => {
  activation = true;
  probeStatus = 200;
  replayed = [];
  send.mockReset().mockResolvedValue(true);
  fetchBlob.mockReset().mockResolvedValue({ blob: async () => new Blob(["bytes"]) });
  vi.stubGlobal("fetch", fetchBlob);
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      status = 0;
      open() {}
      send() {
        if (probeStatus === 0) throw new Error("NetworkError");
        this.status = probeStatus;
      }
    },
  );
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    get: () => ({ isActive: activation }),
  });
  URL.createObjectURL = vi.fn(() => "blob:replayed");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    function (this: HTMLAnchorElement) {
      replayed.push({ href: this.href, download: this.download });
    },
  );
});

afterEach(() => {
  stop();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "userActivation");
});

// Returns true when the click was taken over from the browser.
const click = (href = BLOB_URL, init: MouseEventInit = {}, download = "report.txt"): boolean => {
  const link = document.createElement("a");
  link.href = href;
  link.download = download;
  document.body.append(link);
  return !link.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, ...init }),
  );
};
const mount = (isDisabled = () => false) => {
  stop = setupBlobDownloadRouting(isDisabled, send);
};

test("a confirmed save takes over the click and never replays it", async () => {
  mount();
  expect(click()).toBe(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]![0]).toMatchObject({ url: BLOB_URL, filename: "report.txt" });
  expect(replayed).toEqual([]);
});

test("a declined save replays the bytes, not the page's possibly revoked URL", async () => {
  send.mockResolvedValue(false);
  mount();
  expect(click()).toBe(true);
  await vi.waitFor(() =>
    expect(replayed).toEqual([{ href: "blob:replayed", download: "report.txt" }]),
  );
});

test("a page whose policy forbids the read keeps its click", () => {
  probeStatus = 0;
  mount();
  expect(click()).toBe(false);
  expect(fetchBlob).not.toHaveBeenCalled();
});

test("an unexpected read failure replays the original and stops taking over", async () => {
  fetchBlob.mockRejectedValue(new Error("gone"));
  mount();
  expect(click()).toBe(true);
  await vi.waitFor(() => expect(replayed).toEqual([{ href: BLOB_URL, download: "report.txt" }]));
  expect(click()).toBe(false);
});

test("leaves every other click to the browser", () => {
  mount();
  expect(click("https://example.test/file")).toBe(false);
  expect(click("blob:https://other.test/id")).toBe(false);
  expect(click("blob:null/id")).toBe(false);
  expect(click(BLOB_URL, {}, "")).toBe(false);
  expect(click(BLOB_URL, { button: 1 })).toBe(false);
  expect(click(BLOB_URL, { altKey: true })).toBe(false);
  activation = false;
  expect(click()).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

test("respects the per-site disable list and a removed option", () => {
  mount(() => true);
  expect(click()).toBe(false);
  stop();
  mount();
  stop();
  expect(click()).toBe(false);
});

test("only a started answer from the background counts as saved", async () => {
  let answer: unknown = { body: { status: "started" } };
  vi.mocked(chrome.runtime.sendMessage).mockImplementation(((
    _message: unknown,
    respond: (response: unknown) => void,
  ) => respond(answer)) as never);
  stop = setupBlobDownloadRouting(() => false);
  click();
  await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledOnce());
  expect(replayed).toEqual([]);
  answer = { body: { status: "failed" } };
  click();
  await vi.waitFor(() => expect(replayed).toHaveLength(1));
});

test("a background that never answers loses the click to a replay, not the file", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(chrome.runtime.sendMessage).mockImplementation((() => {}) as never);
    stop = setupBlobDownloadRouting(() => false);
    click();
    await vi.advanceTimersByTimeAsync(14000);
    expect(replayed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(replayed).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:replayed");
  } finally {
    vi.useRealTimers();
  }
});

test("an unreachable background reports no save", async () => {
  vi.mocked(chrome.runtime.sendMessage).mockImplementation(() => {
    throw new Error("Extension context invalidated");
  });
  stop = setupBlobDownloadRouting(() => false);
  expect(click()).toBe(true);
  await vi.waitFor(() => expect(replayed).toHaveLength(1));
});
