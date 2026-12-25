import {
  convertImageBlob,
  formatImageConversionRule,
  IMAGE_INPUTS,
  imageInputOfMime,
  imageInputOfName,
  parseImageConversionRule,
  withConvertedImageExtension,
} from "../../src/shared/image-conversion.ts";

const PNG = { format: "png", quality: 92, from: IMAGE_INPUTS } as const;
const JPEG = { format: "jpeg", quality: 80, from: IMAGE_INPUTS } as const;
const text = (value: string) => [...value].map((character) => character.charCodeAt(0));
const u16 = (value: number) => [(value >> 8) & 255, value & 255];
const u32 = (value: number) => [...u16(value >>> 16), ...u16(value)];
const little = (bytes: number[]) => bytes.toReversed();
const webp = (chunk = "VP8 ", flags = 0, width = 4, height = 2) => {
  const size = {
    VP8X: [flags, 0, 0, 0, ...little(u32(width - 1)).slice(0, 3), ...little(u32(height - 1))],
    VP8L: [0x2f, ...little(u32((width - 1) | ((height - 1) << 14))), 0, 0, 0, 0, 0],
  }[chunk] ?? [0, 0, 0, 0, 0, 0, ...little(u16(width)), ...little(u16(height))];
  return new Uint8Array([
    ...text("RIFF"),
    0,
    0,
    0,
    0,
    ...text("WEBP"),
    ...text(chunk),
    0,
    0,
    0,
    0,
    ...size,
  ]);
};
const ispe = (width: number, height: number) => [
  ...text("ispe"),
  ...u32(0),
  ...u32(width),
  ...u32(height),
];
const isobmff = (major: string, compatible: string[], ...sizes: number[][]) => {
  const size = 16 + compatible.length * 4;
  return new Uint8Array([
    0,
    0,
    0,
    size,
    ...text(`ftyp${major}`),
    0,
    0,
    0,
    0,
    ...text(compatible.join("")),
    // Past the box: must not be read as a brand.
    ...text("avis"),
    ...sizes.flat(),
  ]);
};

const chunk = (type: string, length = 0) => [
  0,
  0,
  0,
  length,
  ...text(type),
  ...Array.from({ length: length + 4 }, () => 0),
];
const sizedPng = (width: number, height: number, ...chunks: number[][]) =>
  new Uint8Array([
    137,
    ...text("PNG\r\n"),
    26,
    10,
    0,
    0,
    0,
    13,
    ...text("IHDR"),
    ...u32(width),
    ...u32(height),
    8,
    6,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    ...chunks.flat(),
  ]);
const png = (...chunks: number[][]) => sizedPng(4, 2, ...chunks);
const segment = (marker: number, ...body: number[]) => [
  0xff,
  marker,
  ...u16(body.length + 2),
  ...body,
];
const frame = (width: number, height: number) =>
  segment(0xc2, 8, ...u16(height), ...u16(width), 3, 0, 0);
const sizedJpeg = (...segments: number[][]) => new Uint8Array([0xff, 0xd8, ...segments.flat()]);
// A Huffman table sits among the frame markers, and a marker may be padded.
const jpeg = sizedJpeg(segment(0xe1, 1, 2, 3), segment(0xc4, 9, 9), [0xff], frame(4, 2));
const bmpHeader = [...text("BM"), 9, 9, 9, 9, 0, 0, 0, 0, 54, 0, 0, 0];
const sizedBmp = (width: number, height: number) =>
  new Uint8Array([
    ...bmpHeader,
    40,
    0,
    0,
    0,
    ...little(u32(width)),
    ...little(u32(height)),
    0,
    0,
    0,
    0,
  ]);
const bmp = sizedBmp(4, -2);
const oldBmp = new Uint8Array([...bmpHeader, 12, 0, 0, 0, 4, 0, 2, 0, 0, 0, 0, 0]);

const bitmap = { width: 4, height: 2, close: vi.fn() };
const context = { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
let encodedType: string | undefined;
let encodedQuality: number | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  context.fillStyle = "";
  encodedType = undefined;
  Object.assign(bitmap, { width: 4, height: 2 });
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(() => Promise.resolve(bitmap)),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext() {
        return context;
      }
      convertToBlob({ type, quality }: { type: string; quality: number }) {
        encodedQuality = quality;
        return Promise.resolve(new Blob(["out"], { type: encodedType ?? type }));
      }
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("convertImageBlob", () => {
  test.each([
    ["simple WebP", webp(), "image/webp"],
    ["extended still WebP", webp("VP8X", 0x10), "image/webp"],
    ["lossless WebP", webp("VP8L"), "image/webp"],
    ["AVIF", isobmff("avif", ["mif1"], ispe(4, 2)), "image/avif"],
    [
      "AVIF named only as compatible",
      isobmff("mif1", ["avif"], ispe(4, 2), ispe(1, 1)),
      "image/avif",
    ],
  ])("converts %s by its bytes, whatever the server called it", async (_name, bytes, type) => {
    const result = await convertImageBlob(new Blob([bytes], { type: "image/jpeg" }), PNG);

    expect(result?.extension).toBe("png");
    expect(result?.blob.type).toBe("image/png");
    expect(vi.mocked(createImageBitmap).mock.calls[0]![0]).toMatchObject({ type });
    expect(context.fillRect).not.toHaveBeenCalled();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  test.each([
    ["animated WebP", webp("VP8X", 0x02)],
    ["animated AVIF", isobmff("avis", ["avif"])],
    ["HEIC", isobmff("heic", ["mif1"])],
    ["animated PNG", png(chunk("acTL", 8), chunk("IDAT"))],
    ["a PNG cut off before its pixels", png()],
    ["a PNG of endless metadata", png(...Array.from({ length: 1001 }, () => chunk("tEXt")))],
    ["an AVIF that never states its size", isobmff("avif", [])],
    ["a JPEG with no frame", sizedJpeg(segment(0xe1), [0, 0, 0, 0, 0, 0, 0, 0, 0])],
    [
      "a JPEG of endless metadata",
      sizedJpeg(...Array.from({ length: 1001 }, () => segment(0xe1)), frame(4, 2)),
    ],
    // Small files whose pixels would not fit in memory.
    ["a huge WebP", webp("VP8 ", 0, 16_383, 16_383)],
    ["a huge lossless WebP", webp("VP8L", 0, 16_383, 16_383)],
    ["a huge extended WebP", webp("VP8X", 0, 100_000, 100_000)],
    ["a huge AVIF", isobmff("avif", [], ispe(1, 1), ispe(30_000, 30_000))],
    ["a huge PNG", sizedPng(30_000, 30_000, chunk("IDAT"))],
    ["a huge JPEG", sizedJpeg(frame(60_000, 60_000))],
    ["a huge BMP", sizedBmp(30_000, -30_000)],
    ["text that opens like a BMP", new Uint8Array(text("BM is not always a bitmap"))],
    ["an HTML sign-in page", new Uint8Array(text("<!doctype html><title>Sign in"))],
    ["an empty body", new Uint8Array()],
  ])("keeps %s without decoding it", async (name, bytes) => {
    const blob = new Blob([bytes], { type: "image/webp" });
    const outcomes = await Promise.all(
      [PNG, JPEG].map((target) => convertImageBlob(blob, target).catch(String)),
    );
    // Only an image that was asked for and could not be converted is a failure.
    const fails = /huge|never states|no frame|JPEG of endless/.test(name);
    expect(outcomes.some((outcome) => outcome !== null)).toBe(fails);
    outcomes.forEach((outcome) =>
      expect(outcome ?? "too large").toMatch(/too large|could not be read/),
    );
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  test.each([
    ["PNG", png(chunk("iCCP", 40), chunk("IDAT")), "webp", "image/webp", "webp", 0.92],
    ["PNG", png(chunk("IDAT")), "webp-lossless", "image/webp", "webp", 1],
    ["JPEG", jpeg, "png", "image/png", "png", 0.92],
    ["BMP", bmp, "jpeg", "image/jpeg", "jpg", 0.92],
    ["OS/2 BMP", oldBmp, "png", "image/png", "png", 0.92],
  ] as const)("converts %s", async (_name, bytes, format, type, extension, quality) => {
    const result = await convertImageBlob(new Blob([bytes]), { ...PNG, format });
    expect(result).toMatchObject({ extension, blob: { type } });
    expect(encodedQuality).toBe(quality);
  });

  test.each([
    ["not asked for", jpeg, { ...PNG, from: ["webp"] }],
    ["already in the output format", jpeg, JPEG],
    ["already WebP, when lossless WebP is asked for", webp(), { ...PNG, format: "webp-lossless" }],
  ] as const)("keeps an image %s", async (_name, bytes, target) => {
    expect(await convertImageBlob(new Blob([bytes]), target)).toBeNull();
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  test("fills transparency and applies the quality for JPEG", async () => {
    const result = await convertImageBlob(new Blob([webp()]), JPEG);

    expect(result?.extension).toBe("jpg");
    expect(encodedQuality).toBe(0.8);
    expect(context.fillStyle).toBe("#fff");
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 4, 2);
    expect(context.fillRect.mock.invocationCallOrder[0]).toBeLessThan(
      context.drawImage.mock.invocationCallOrder[0]!,
    );
  });

  test("keeps an image larger than its header said and still frees its bitmap", async () => {
    Object.assign(bitmap, { width: 16_383, height: 16_383 });
    await expect(convertImageBlob(new Blob([webp()]), PNG)).rejects.toThrow("too large");
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  test("keeps a strip too tall for WebP, which Chrome would cut short", async () => {
    const strip = new Blob([sizedPng(8, 16_384, chunk("IDAT"))]);
    await expect(convertImageBlob(strip, { ...PNG, format: "webp" })).rejects.toThrow("too large");
    expect(await convertImageBlob(strip, JPEG)).not.toBeNull();
  });

  test("decodes one image at a time, and carries on after a failure", async () => {
    let fail: (error: Error) => void = () => {};
    vi.mocked(createImageBitmap).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const first = convertImageBlob(new Blob([webp()]), PNG);
    const second = convertImageBlob(new Blob([webp()]), PNG);
    await vi.waitFor(() => expect(createImageBitmap).toHaveBeenCalledOnce());
    fail(new Error("corrupt"));
    await expect(first).rejects.toThrow("corrupt");
    await expect(second).resolves.not.toBeNull();
    expect(createImageBitmap).toHaveBeenCalledTimes(2);
  });

  test("fails a WebP cut off before its size without decoding it", async () => {
    await expect(convertImageBlob(new Blob([webp("VP8X").slice(0, 20)]), PNG)).rejects.toThrow();
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  test("keeps the original when no drawing surface is available", async () => {
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext = () => null;
      },
    );
    await expect(convertImageBlob(new Blob([webp()]), PNG)).rejects.toThrow("canvas");
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  test("refuses output the encoder labelled as another format", async () => {
    encodedType = "image/png";
    await expect(convertImageBlob(new Blob([webp()]), JPEG)).rejects.toThrow("cannot encode");
  });
});

test.each([
  ["photo.webp", "png", "photo.png"],
  ["photo.AVIF", "jpg", "photo.jpg"],
  ["mislabelled.jpg", "png", "mislabelled.png"],
  ["photo.JPEG", "jpg", "photo.JPEG"],
  ["photo", "png", "photo.png"],
  ["image.php", "png", "image.php.png"],
  ["v1.2", "jpg", "v1.2.jpg"],
  ["scan.bmp", "webp", "scan.webp"],
  ["scan.WEBP", "webp", "scan.WEBP"],
] as const)("names %s as %s: %s", (name, extension, expected) => {
  expect(withConvertedImageExtension(name, extension)).toBe(expected);
});

test("reads declared formats by type or by name", () => {
  expect(["image/JPEG", "image/x-ms-bmp", "image/gif", null].map(imageInputOfMime)).toEqual([
    "jpeg",
    "bmp",
    undefined,
    undefined,
  ]);
  expect(["a.JFIF", "a.avif", "a.gif", "png", undefined].map(imageInputOfName)).toEqual([
    "jpeg",
    "avif",
    undefined,
    undefined,
    undefined,
  ]);
});

describe("convert: values", () => {
  test.each([
    ["off", { format: "off" }],
    ["webp-lossless", { format: "webp-lossless" }],
    ["webp 80", { format: "webp", quality: 80 }],
    ["png, bmp -> webp", { format: "webp", from: ["png", "bmp"] }],
    ["webp, jpeg -> jpeg 70", { format: "jpeg", quality: 70, from: ["webp", "jpeg"] }],
  ])("reads and writes %s", (raw, rule) => {
    expect(parseImageConversionRule(raw)).toEqual(rule);
    expect(formatImageConversionRule(rule as Parameters<typeof formatImageConversionRule>[0])).toBe(
      raw,
    );
  });

  test("tolerates spacing and case", () => {
    expect(parseImageConversionRule(" PNG,BMP->WebP  90 ")).toEqual({
      format: "webp",
      quality: 90,
      from: ["png", "bmp"],
    });
  });

  test.each([
    "",
    "avif",
    "toString",
    "off 80",
    "webp -> off",
    "webp-lossless 80",
    "gif -> png",
    "-> png",
    "png, -> webp",
    "png -> png",
    "webp -> webp-lossless",
    "png -> webp -> jpeg",
    "webp 80 90",
  ])("rejects %j", (raw) => expect(parseImageConversionRule(raw)).toBeNull());

  test("drops a quality the format cannot use", () => {
    expect(formatImageConversionRule({ format: "png", quality: 80 })).toBe("png");
  });
});
