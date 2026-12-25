import {
  ActiveTransfers,
  Download,
  makeState,
  Notifier,
  OffscreenClient,
  options,
  router,
  routingRule,
  SaveHistory,
  setCurrentBrowser,
  Variable,
} from "./download-flow.fixture.ts";
import * as RefererRules from "../../src/downloads/referer-rules.ts";
import { resolveObjectURL } from "node:buffer";
import {
  convertAcquiredImage,
  plannedImageConversion,
} from "../../src/downloads/image-conversion.ts";

const IMAGE_URL = "https://example.com/photo.webp";
const downloadCall = () => vi.mocked(global.browser.downloads.download).mock.calls.at(-1)?.[0];
const imageState = (info = {}) => makeState({ info: { url: IMAGE_URL, ...info } });

beforeEach(() => {
  setCurrentBrowser("CHROME");
  options.convertImages = "png";
  options.convertImagesQuality = 92;
  vi.mocked(global.browser.downloads.download).mockClear();
  vi.spyOn(OffscreenClient, "canUse").mockReturnValue(true);
  vi.spyOn(OffscreenClient, "fetchContent").mockResolvedValue({
    sha256: "",
    downloadUrl: "blob:original",
    offscreenRequestId: "r1",
  });
  vi.spyOn(OffscreenClient, "convertImage").mockResolvedValue({
    blobUrl: "blob:converted",
    extension: "png",
  });
  vi.spyOn(OffscreenClient, "release").mockResolvedValue(undefined);
  vi.spyOn(OffscreenClient, "cancel").mockResolvedValue(undefined);
});

test("saves the converted bytes under the converted name", async () => {
  await Download.renameAndDownload(imageState());

  expect(OffscreenClient.convertImage).toHaveBeenCalledWith("r1", { format: "png", quality: 92 });
  expect(downloadCall()).toMatchObject({
    url: "blob:converted",
    filename: "downloads/photo.png",
  });
  expect(SaveHistory.patchHistoryEntry).toHaveBeenCalledWith("h-test", {
    finalFullPath: "downloads/photo.png",
  });
  // Re-requesting the address would put WebP bytes under the .png name.
  expect(Notifier.expectDownload).toHaveBeenCalledWith(
    "blob:converted",
    expect.objectContaining({ allowOriginalUrlFallback: false }),
  );
});

test.each([
  ["keeps the original", () => Promise.resolve(null)],
  ["fails", () => Promise.reject(new Error("decode failed"))],
])("downloads normally when the converter %s", async (_name, convert) => {
  vi.mocked(OffscreenClient.convertImage).mockImplementation(convert);
  const state = imageState();

  await Download.renameAndDownload(state);

  expect(OffscreenClient.release).toHaveBeenCalledWith("r1");
  expect(downloadCall()?.url).toBe(IMAGE_URL);
  expect(state.scratch.convertedExtension).toBeUndefined();
});

test("downloads normally when the image cannot be fetched", async () => {
  vi.mocked(OffscreenClient.fetchContent).mockRejectedValue(new Error("HTTP 403"));

  await Download.renameAndDownload(imageState());

  expect(OffscreenClient.convertImage).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe(IMAGE_URL);
});

test("keeps an unconverted copy that Save In had to fetch anyway", async () => {
  options.fetchViaFetch = true;
  vi.mocked(OffscreenClient.convertImage).mockResolvedValue(null);

  await Download.renameAndDownload(imageState());

  expect(OffscreenClient.fetchContent).toHaveBeenCalledOnce();
  expect(OffscreenClient.release).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe("blob:original");
});

test("still saves the converted image when History cannot record its name", async () => {
  vi.mocked(SaveHistory.patchHistoryEntry).mockRejectedValue(new Error("storage full"));
  await Download.renameAndDownload(imageState());
  expect(downloadCall()?.filename).toBe("downloads/photo.png");
});

describe("in Firefox, which holds the bytes itself", () => {
  const held = (body: string) => URL.createObjectURL(new Blob([body]));
  const convert = (ownedObjectUrl?: string) =>
    convertAcquiredImage(
      imageState(),
      { url: "blob:any", source: "fetched", ...(ownedObjectUrl ? { ownedObjectUrl } : {}) },
      { format: "png", quality: 92 },
    );

  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation((url) =>
      Promise.resolve(new Response(resolveObjectURL(String(url)) as Blob)),
    );
    vi.stubGlobal("createImageBitmap", () =>
      Promise.resolve({ width: 1, height: 1, close: vi.fn() }),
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

  test("replaces the object URL and frees the original", async () => {
    const original = held("RIFF0000WEBPVP8 ");
    const result = await convert(original);
    const url = result!.acquired.url;
    expect(result).toEqual({
      acquired: { url, source: "fetched", ownedObjectUrl: url },
      extension: "png",
    });
    expect(await resolveObjectURL(url)?.text()).toBe("png");
    expect(resolveObjectURL(original)).toBeUndefined();
    URL.revokeObjectURL(url);
  });

  test("keeps the original when its bytes are something else", async () => {
    const original = held("GIF89a");
    await expect(convert(original)).resolves.toBeNull();
    expect(resolveObjectURL(original)).toBeDefined();
    URL.revokeObjectURL(original);
    await expect(convert()).resolves.toBeNull();
  });
});

test("asks for the type only when a save is known to be an image", async () => {
  const resolveMime = vi.spyOn(Variable, "resolveMime").mockResolvedValue("image/webp");

  await Download.renameAndDownload(makeState({ info: { url: "https://example.com/a.zip" } }));
  expect(resolveMime).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe("https://example.com/a.zip");

  await Download.renameAndDownload(
    makeState({ info: { url: "https://example.com/a.jpg", mediaType: "image" } }),
  );
  expect(downloadCall()).toMatchObject({ url: "blob:converted", filename: "downloads/a.png" });
});

test.each([
  ["turns conversion on", "off", { format: "jpeg" }, { format: "jpeg", quality: 92 }],
  ["sets its own quality", "png", { format: "jpeg", quality: 60 }, { format: "jpeg", quality: 60 }],
  ["turns conversion off", "png", { format: "off" }, null],
] as const)("a matched rule %s", async (_name, option, conversion, target) => {
  options.convertImages = option;
  options.filenamePatterns = [routingRule()];
  vi.mocked(router.matchRulesDetailed).mockReturnValue({
    outcome: "route",
    rule: options.filenamePatterns[0]!,
    destination: "images/",
    fetch: null,
    rename: null,
    tabAction: null,
    conversion,
  });

  await Download.renameAndDownload(imageState());

  if (target) expect(OffscreenClient.convertImage).toHaveBeenCalledWith("r1", target);
  else expect(OffscreenClient.fetchContent).not.toHaveBeenCalled();
});

test("leaves saves alone while the option is off", async () => {
  options.convertImages = "off";
  await Download.renameAndDownload(imageState());
  expect(OffscreenClient.fetchContent).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe(IMAGE_URL);
});

test("releases the original when the save is canceled as conversion finds nothing", async () => {
  vi.mocked(OffscreenClient.convertImage).mockImplementation(() => {
    ActiveTransfers.cancelActiveTransfer("h-test");
    return Promise.resolve(null);
  });

  await expect(Download.renameAndDownload(imageState())).resolves.toEqual({ status: "skipped" });

  expect(OffscreenClient.release).toHaveBeenCalledWith("r1");
});

test("leaves an image alone when its request needs headers a fetch cannot carry", async () => {
  // Firefox sends the Referer itself, but here no rule can add it to a fetch.
  setCurrentBrowser("FIREFOX");
  options.setRefererHeader = true;
  options.setRefererHeaderFilter = "*://example.com/*";
  vi.spyOn(RefererRules, "canUseRefererRules").mockReturnValue(false);
  const state = imageState({ pageUrl: "https://gallery.example/view" });

  await Download.renameAndDownload(state);

  expect(state.info.contentFetchDisabled).toBe(true);
  expect(OffscreenClient.convertImage).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe(IMAGE_URL);
});

test.each([
  ["an inline WebP", { url: "data:image/webp;base64,UklGRg==" }, true],
  ["an inline PNG", { url: "data:image/png;base64,iVBORw0KGgo=" }, false],
  ["a generated text file", { url: "blob:generated", filename: "note.webp" }, false],
  ["a save with no address yet", { url: undefined, filename: "photo.webp" }, false],
  ["an image the server says is a JPEG", { mediaType: "image", url: "https://x.example/a" }, false],
])("decides whether %s qualifies", async (_name, info, qualifies) => {
  vi.spyOn(Variable, "resolveMime").mockResolvedValue("image/jpeg");
  const state = makeState({ info: { mime: undefined, filename: undefined, ...info } });
  expect(Boolean(await plannedImageConversion(state))).toBe(qualifies);
});

test("releases the converted image when the save is canceled meanwhile", async () => {
  vi.mocked(OffscreenClient.convertImage).mockImplementation(() => {
    ActiveTransfers.cancelActiveTransfer("h-test");
    return Promise.resolve({ blobUrl: "blob:converted", extension: "png" });
  });

  await expect(Download.renameAndDownload(imageState())).resolves.toEqual({ status: "skipped" });

  expect(OffscreenClient.release).toHaveBeenCalledWith("r1");
  expect(global.browser.downloads.download).not.toHaveBeenCalled();
});
