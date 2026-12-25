// The offscreen document's message contract: HTTP failures carry the status
// and redirected final URL so the background can extend Referer protection
// and retry (#193).
import { resolveObjectURL } from "node:buffer";
import "../../src/offscreen/offscreen.ts";

type OffscreenListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
) => boolean;

const capturedListener = (): OffscreenListener =>
  vi.mocked(chrome.runtime.onMessage.addListener).mock.calls[0]![0] as OffscreenListener;

const dispatchFetch = async (requestId: string): Promise<ReturnType<typeof vi.fn>> => {
  const sendResponse = vi.fn();
  const handled = capturedListener()(
    { type: "OFFSCREEN_FETCH", url: "https://cdn.example/file", requestId },
    {} as chrome.runtime.MessageSender,
    sendResponse,
  );
  expect(handled).toBe(true);
  await vi.waitFor(() => expect(sendResponse).toHaveBeenCalled());
  return sendResponse;
};

test("reports HTTP failure status and final URL for Referer extension", async () => {
  const failed = new Response("denied", { status: 403 });
  Object.defineProperty(failed, "url", { value: "https://s3.example/file?sig=1" });
  const cancel = vi.spyOn(failed.body!, "cancel");
  vi.spyOn(globalThis, "fetch").mockResolvedValue(failed);

  const sendResponse = await dispatchFetch("failure-detail");

  expect(sendResponse).toHaveBeenCalledWith({
    error: "HTTP 403",
    status: 403,
    finalUrl: "https://s3.example/file?sig=1",
  });
  // The failure body must not keep its connection alive across a retry.
  expect(cancel).toHaveBeenCalled();
});

const dispatch = (message: object): unknown => {
  const sendResponse = vi.fn();
  capturedListener()(message, {} as chrome.runtime.MessageSender, sendResponse);
  return sendResponse.mock.calls[0]![0] as unknown;
};

test("assembles relayed page-blob chunks into one releasable object URL", async () => {
  dispatch({ type: "OFFSCREEN_BLOB_APPEND", requestId: "blob", data: btoa("ab") });
  dispatch({ type: "OFFSCREEN_BLOB_APPEND", requestId: "blob", data: btoa("c") });
  dispatch({ type: "OFFSCREEN_BLOB_APPEND", requestId: "dropped", data: btoa("x") });
  expect(dispatch({ type: "OFFSCREEN_FETCH_CANCEL", requestId: "dropped" })).toEqual({
    canceled: true,
  });

  const { blobUrl } = dispatch({
    type: "OFFSCREEN_BLOB_COMPLETE",
    requestId: "blob",
    mime: "image/png",
  }) as { blobUrl: string };
  expect(dispatch({ type: "OFFSCREEN_BLOB_COMPLETE", requestId: "dropped", mime: "" })).toEqual({
    error: "offscreen blob assembly canceled",
  });

  const blob = resolveObjectURL(blobUrl);
  expect(blob?.type).toBe("image/png");
  expect(await blob?.text()).toBe("abc");
  expect(dispatch({ type: "OFFSCREEN_BLOB_RELEASE", requestId: "blob" })).toEqual({
    canceled: true,
  });
  expect(resolveObjectURL(blobUrl)).toBeUndefined();
});

// The worker awaits the offscreen document before each append, so a save
// canceled during that await delivers its chunk after the cancel.
test("drops a page-blob chunk that arrives after its assembly was canceled", () => {
  dispatch({ type: "OFFSCREEN_BLOB_APPEND", requestId: "late", data: btoa("a") });
  dispatch({ type: "OFFSCREEN_FETCH_CANCEL", requestId: "late" });

  expect(dispatch({ type: "OFFSCREEN_BLOB_APPEND", requestId: "late", data: btoa("b") })).toEqual({
    canceled: true,
  });
  expect(dispatch({ type: "OFFSCREEN_FETCH_CANCEL", requestId: "late" })).toEqual({
    canceled: false,
  });
});

test("forgets the oldest canceled assembly once the bound is reached", () => {
  dispatch({ type: "OFFSCREEN_FETCH_CANCEL", requestId: "oldest" });
  for (let index = 0; index < 256; index += 1) {
    dispatch({ type: "OFFSCREEN_FETCH_CANCEL", requestId: `newer-${index}` });
  }

  expect(dispatch({ type: "OFFSCREEN_BLOB_APPEND", requestId: "oldest", data: btoa("a") })).toEqual(
    { canceled: false },
  );
  expect(
    dispatch({ type: "OFFSCREEN_BLOB_APPEND", requestId: "newer-255", data: btoa("a") }),
  ).toEqual({ canceled: true });
  dispatch({ type: "OFFSCREEN_FETCH_CANCEL", requestId: "oldest" });
});

test("omits an empty final URL and keeps plain errors unchanged", async () => {
  const failed = new Response("denied", { status: 500 });
  Object.defineProperty(failed, "url", { value: "" });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(failed);
  const failureResponse = await dispatchFetch("no-final-url");
  expect(failureResponse).toHaveBeenCalledWith({ error: "HTTP 500", status: 500 });

  vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const networkResponse = await dispatchFetch("network-error");
  expect(networkResponse).toHaveBeenCalledWith({ error: "Failed to fetch" });
});

describe("image conversion", () => {
  const holdImage = (requestId: string, bytes: string): string => {
    dispatch({ type: "OFFSCREEN_BLOB_APPEND", requestId, data: btoa(bytes) });
    const held = dispatch({ type: "OFFSCREEN_BLOB_COMPLETE", requestId, mime: "image/webp" });
    return (held as { blobUrl: string }).blobUrl;
  };
  const convert = async (requestId: string): Promise<unknown> => {
    const sendResponse = vi.fn();
    const message = {
      type: "OFFSCREEN_IMAGE_CONVERT",
      requestId,
      format: "png",
      quality: 92,
      from: ["webp"],
    };
    expect(capturedListener()(message, {} as chrome.runtime.MessageSender, sendResponse)).toBe(
      true,
    );
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalled());
    return sendResponse.mock.calls[0]![0] as unknown;
  };
  const release = (requestId: string) => dispatch({ type: "OFFSCREEN_BLOB_RELEASE", requestId });

  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation((url) =>
      Promise.resolve({
        blob: () => Promise.resolve(resolveObjectURL(String(url))),
      } as unknown as Response),
    );
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() => Promise.resolve({ width: 1, height: 1, close: vi.fn() })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext = () => ({ drawImage: vi.fn() });
        convertToBlob = () => Promise.resolve(new Blob(["png"], { type: "image/png" }));
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  test("replaces the held image under the same releasable request", async () => {
    const original = holdImage("convert", "RIFF0000WEBPVP8 0000000000\u0001\0\u0001\0");

    const response = (await convert("convert")) as { blobUrl: string };

    expect(response).toEqual({ blobUrl: expect.any(String), converted: "png" });
    expect(resolveObjectURL(original)).toBeUndefined();
    expect(await resolveObjectURL(response.blobUrl)?.text()).toBe("png");
    expect(release("convert")).toEqual({ canceled: true });
    expect(resolveObjectURL(response.blobUrl)).toBeUndefined();
  });

  test("keeps the original when there is nothing to convert or decoding fails", async () => {
    const other = holdImage("other", "GIF89a");
    expect(await convert("other")).toEqual({});
    expect(resolveObjectURL(other)).toBeDefined();

    vi.mocked(createImageBitmap).mockRejectedValue(new Error("corrupt"));
    const corrupt = holdImage("corrupt", "RIFF0000WEBPVP8 0000000000\u0001\0\u0001\0");
    expect(await convert("corrupt")).toEqual({ error: "Error: corrupt" });
    expect(resolveObjectURL(corrupt)).toBeDefined();
    release("other");
    release("corrupt");
  });

  test("stores nothing for a save canceled during the conversion", async () => {
    holdImage("canceled", "RIFF0000WEBPVP8 0000000000\u0001\0\u0001\0");
    vi.mocked(createImageBitmap).mockImplementation(() => {
      dispatch({ type: "OFFSCREEN_FETCH_CANCEL", requestId: "canceled" });
      return Promise.resolve({ width: 1, height: 1, close: vi.fn() } as unknown as ImageBitmap);
    });

    expect(await convert("canceled")).toEqual({ error: "offscreen conversion canceled" });
    expect(release("canceled")).toEqual({ canceled: false });
    expect(await convert("canceled")).toEqual({ error: "offscreen image is no longer held" });
  });
});
