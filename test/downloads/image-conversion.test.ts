import {
  ActiveTransfers,
  Download,
  makeState,
  Notifier,
  OffscreenClient,
  options,
  SaveHistory,
  setCurrentBrowser,
  Variable,
} from "./download-flow.fixture.ts";

const IMAGE_URL = "https://example.com/photo.webp";
const downloadCall = () => vi.mocked(global.browser.downloads.download).mock.calls.at(-1)?.[0];
const imageState = (info = {}) => makeState({ info: { url: IMAGE_URL, ...info } });

beforeEach(() => {
  setCurrentBrowser("CHROME");
  options.convertImages = "png";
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

  expect(OffscreenClient.convertImage).toHaveBeenCalledWith("r1", "png");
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

test("leaves saves alone while the option is off", async () => {
  options.convertImages = "off";
  await Download.renameAndDownload(imageState());
  expect(OffscreenClient.fetchContent).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe(IMAGE_URL);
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
