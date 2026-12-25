import {
  ActiveTransfers,
  Download,
  getFilenameFromContentDispositionHeader,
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
import { OffscreenImageLostError } from "../../src/platform/offscreen-client.ts";
import type { RoutingRule } from "../../src/routing/rule-types.ts";
import {
  conversionNeedsServerFilename,
  convertAcquiredImage,
  plannedImageConversion,
} from "../../src/downloads/image-conversion.ts";

const IMAGE_URL = "https://example.com/photo.webp";
const downloadCall = () => vi.mocked(global.browser.downloads.download).mock.calls.at(-1)?.[0];
const serverType = (contentType: string) =>
  vi.spyOn(Variable, "resolveHead").mockResolvedValue({ contentType, finalUrl: "" });
const imageState = (info = {}) => makeState({ info: { url: IMAGE_URL, ...info } });

beforeEach(() => {
  setCurrentBrowser("CHROME");
  options.convertImages = "png";
  options.convertImagesQuality = 92;
  options.convertImagesFromWebp = true;
  options.convertImagesFromAvif = true;
  options.convertImagesFromPng = false;
  options.convertImagesFromJpeg = false;
  options.convertImagesFromBmp = false;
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

  expect(OffscreenClient.convertImage).toHaveBeenCalledWith("r1", {
    format: "png",
    quality: 92,
    from: ["webp", "avif"],
  });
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
      { format: "png", quality: 92, from: ["webp", "avif"] },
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
    const original = held("RIFF0000WEBPVP8 0000000000\u0001\0\u0001\0");
    const result = await convert(original);
    if (!result || result === "lost") throw new Error("not converted");
    const { url } = result.acquired;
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
  const resolveHead = serverType("image/webp");

  await Download.renameAndDownload(makeState({ info: { url: "https://example.com/a.zip" } }));
  expect(resolveHead).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe("https://example.com/a.zip");

  await Download.renameAndDownload(
    makeState({ info: { url: "https://example.com/a.jpg", mediaType: "image" } }),
  );
  expect(downloadCall()).toMatchObject({ url: "blob:converted", filename: "downloads/a.png" });
});

test.each([
  [
    "turns conversion on",
    "off",
    { format: "jpeg" },
    { format: "jpeg", quality: 92, from: ["webp", "avif"] },
  ],
  [
    "sets its own quality",
    "png",
    { format: "jpeg", quality: 60 },
    { format: "jpeg", quality: 60, from: ["webp", "avif"] },
  ],
  [
    "names its own inputs",
    "off",
    { format: "png", from: ["webp", "png"] },
    { format: "png", quality: 92, from: ["webp"] },
  ],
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

test("converts only the formats chosen in Options", async () => {
  const pngState = () => makeState({ info: { url: "https://example.com/a.png" } });
  options.convertImages = "webp-lossless";
  await Download.renameAndDownload(pngState());
  expect(OffscreenClient.fetchContent).not.toHaveBeenCalled();

  options.convertImagesFromPng = true;
  await Download.renameAndDownload(pngState());
  expect(OffscreenClient.convertImage).toHaveBeenCalledWith("r1", {
    format: "webp-lossless",
    quality: 92,
    from: ["avif", "png"],
  });
});

test("fetches nothing when every chosen format is already the output", async () => {
  options.convertImages = "webp";
  options.convertImagesFromAvif = false;
  await Download.renameAndDownload(imageState());
  expect(OffscreenClient.fetchContent).not.toHaveBeenCalled();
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
  serverType("image/jpeg");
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

test("leaves a private image to the browser, whose request is signed in", async () => {
  const privateState = () =>
    imageState({ currentTab: { id: 1, incognito: true } as unknown as browser.tabs.Tab });
  await Download.renameAndDownload(privateState());
  expect(OffscreenClient.fetchContent).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe(IMAGE_URL);

  // Already fetched without the sign-in, so converting changes nothing.
  options.fetchViaFetch = true;
  await Download.renameAndDownload(privateState());
  expect(downloadCall()?.url).toBe("blob:converted");
});

test("does not ask about a missing extension that conversion adds", async () => {
  options.promptIfNoExtension = true;
  serverType("image/webp");
  await Download.renameAndDownload(
    makeState({ info: { url: "https://example.com/photo", mediaType: "image" } }),
  );
  expect(downloadCall()).toMatchObject({ filename: "downloads/photo.png", saveAs: false });
});

describe("when Chrome's rules read the server's filename", () => {
  const converting = { name: "convert", type: "ACTION", conversion: { format: "png" } };
  const rule = (...clauses: object[]) => clauses as unknown as RoutingRule;
  const names = { name: "finalfilename", type: "MATCHER" };
  const mime = { name: "mime", type: "MATCHER" };
  const page = "https://example.com/view?id=1";

  test.each([
    ["the option converts an image", "png", [rule(names)], { mediaType: "image" }, true],
    ["the option converts a page source", "png", [rule(names)], { sourceKind: "image" }, true],
    ["the address names an image", "png", [rule(names)], { url: IMAGE_URL }, true],
    ["that rule converts an image", "off", [rule(names, converting)], { mediaType: "image" }, true],
    ["that rule converts but this is no image", "off", [rule(names, converting)], {}, false],
    [
      "another rule converts an image",
      "off",
      [rule(names), rule(converting)],
      { mediaType: "image" },
      true,
    ],
    ["the caller gave an image type", "png", [rule(names)], { mime: "image/webp" }, true],
    ["a rule will ask for the type", "off", [rule(names), rule(mime, converting)], {}, true],
    ["the save is not an image", "png", [rule(names)], {}, false],
    ["nothing converts", "off", [rule(names)], { mediaType: "image" }, false],
    ["no rule reads the name", "png", [rule(converting)], { mediaType: "image" }, false],
    ["there are no rules", "png", "", { mediaType: "image" }, false],
    ["the address is not HTTP", "png", [rule(names)], { mediaType: "image", url: "data:," }, false],
    ["there is no address", "png", [rule(names)], { mediaType: "image", url: undefined }, false],
    [
      "the window is private",
      "png",
      [rule(names)],
      { mediaType: "image", currentTab: { incognito: true } },
      false,
    ],
  ] as const)("%s", (_name, option, rules, info, expected) => {
    options.convertImages = option;
    options.filenamePatterns = rules as unknown as typeof options.filenamePatterns;
    const state = makeState({ info: { url: page, ...info } as object });
    expect(conversionNeedsServerFilename(state)).toBe(expected);
  });

  // What Chrome would call the file: the server's name, else the address it
  // redirected to, never the page's suggestion.
  test.each([
    ["the server's name", "server.webp", page, "server.webp"],
    ["the redirected address", "", "https://cdn.example/report-1.webp", "report-1.webp"],
    ["the address and type", "", "", "view.webp"],
    ["the host when the address names nothing", "", "https://localhost/?id=9", "localhost.webp"],
  ])("the plan matches on %s", async (_name, served, finalUrl, filename) => {
    options.filenamePatterns = [rule(names)];
    vi.mocked(getFilenameFromContentDispositionHeader).mockReturnValue(served);
    vi.spyOn(Variable, "resolveHead").mockResolvedValue({
      contentType: "image/webp",
      finalUrl,
      contentDisposition: "attachment",
    });
    const info = { url: page, mediaType: "image", suggestedFilename: "Page title (4×2)" };
    // Chrome settles this save from a filename event, which the fixture lacks.
    void Download.renameAndDownload(makeState({ info }));
    await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());

    expect(vi.mocked(router.matchRulesDetailed).mock.calls.at(-1)?.[1]).toMatchObject({
      filename,
      resolvedFilename: filename,
    });
    expect(downloadCall()?.filename).toBe(`downloads/${filename.replace(".webp", ".png")}`);
  });
});

test.each([
  ["a redirect", { contentType: "image/webp", finalUrl: "https://evil.example/cat.exe" }],
  [
    "its content type",
    { contentType: "application/x-msdownload", finalUrl: "https://e.example/a" },
  ],
])("does not let %s name a media save as a program", async (_name, head) => {
  options.filenamePatterns = [
    [{ name: "finalfilename", type: "MATCHER" }] as unknown as RoutingRule,
  ];
  vi.spyOn(Variable, "resolveHead").mockResolvedValue(head);
  const state = makeState({ info: { url: "https://a.example/cat.jpg", mediaType: "image" } });
  void Download.renameAndDownload(state);
  await vi.waitFor(() => expect(router.matchRulesDetailed).toHaveBeenCalled());
  expect(state.info).toMatchObject({ filename: "cat.jpg", resolvedFilename: "cat.jpg" });
});

test("asks the server when a caller's image type is only a guess", async () => {
  serverType("image/webp");
  const info = { url: "https://example.com/a.jpg", sourceKind: "image", mime: "image/jpeg" };
  await Download.renameAndDownload(makeState({ info: info as object }));
  expect(downloadCall()).toMatchObject({ url: "blob:converted", filename: "downloads/a.png" });
});

test("asks a site nothing about a private image it will not convert", async () => {
  const resolveHead = serverType("image/webp");
  const info = {
    url: "https://example.com/a",
    mediaType: "image",
    currentTab: { incognito: true },
  };
  expect(await plannedImageConversion(makeState({ info: info as object }))).toBeNull();
  expect(resolveHead).not.toHaveBeenCalled();
});

test("leaves the name to Chrome when the server refuses to describe the image", async () => {
  options.filenamePatterns = [
    [{ name: "finalfilename", type: "MATCHER" }] as unknown as RoutingRule,
  ];
  vi.spyOn(Variable, "resolveHead").mockResolvedValue({
    contentType: "text/html",
    finalUrl: "https://example.com/login.html",
    failed: true,
  });
  const state = makeState({ info: { url: "https://example.com/photo", mediaType: "image" } });
  void Download.renameAndDownload(state);
  await vi.waitFor(() => expect(global.browser.downloads.download).toHaveBeenCalled());
  expect(state.info.filename).toBe("photo");
  expect(state.info.resolvedFilename).toBeUndefined();
  // A converted copy could never learn the name the rule reads.
  expect(OffscreenClient.fetchContent).not.toHaveBeenCalled();
});

test("matches on the address when metadata cannot be requested at all", async () => {
  options.fetchViaFetch = true;
  options.filenamePatterns = [
    [{ name: "finalfilename", type: "MATCHER" }] as unknown as RoutingRule,
  ];
  const state = makeState({ info: { url: IMAGE_URL, contentFetchDisabled: true } });
  await Download.resolveDispositionFilename(state);
  expect(state.info.resolvedFilename).toBe("photo.webp");
});

test("fetches again when converting killed the document that held the image", async () => {
  options.fetchViaFetch = true;
  vi.mocked(OffscreenClient.convertImage).mockRejectedValue(new OffscreenImageLostError("gone"));
  vi.mocked(OffscreenClient.fetchContent)
    .mockResolvedValueOnce({ sha256: "", downloadUrl: "blob:dead", offscreenRequestId: "r1" })
    .mockResolvedValueOnce({ sha256: "", downloadUrl: "blob:again", offscreenRequestId: "r2" });
  await Download.renameAndDownload(imageState());
  expect(downloadCall()?.url).toBe("blob:again");
});

test("does not fetch a private image when its prepared copy turns out empty", async () => {
  const info = { currentTab: { id: 1, incognito: true }, contentPromise: Promise.resolve(null) };
  await Download.renameAndDownload(imageState(info as object));
  expect(OffscreenClient.fetchContent).not.toHaveBeenCalled();
  expect(downloadCall()?.url).toBe(IMAGE_URL);
});

test.each([
  ["cannot be converted", "convertImage"],
  ["cannot be fetched", "fetchContent"],
] as const)(
  "remembers that a requested conversion failed when the image %s",
  async (_name, step) => {
    vi.mocked(OffscreenClient[step]).mockRejectedValue(new Error("corrupt"));
    const state = imageState();
    await Download.renameAndDownload(state);
    expect(state.scratch.conversionFailed).toBe(true);
    expect(downloadCall()?.url).toBe(IMAGE_URL);
  },
);

test("remembers a failed conversion when Save In was already fetching the image", async () => {
  options.fetchViaFetch = true;
  vi.mocked(OffscreenClient.fetchContent).mockRejectedValue(new Error("HTTP 403"));
  const expected = vi.spyOn(Notifier, "expectDownload");
  await Download.renameAndDownload(imageState());
  expect(expected).toHaveBeenCalledWith(
    IMAGE_URL,
    expect.objectContaining({ conversionFailed: true }),
  );
});
