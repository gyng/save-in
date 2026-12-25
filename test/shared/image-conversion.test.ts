import {
  convertImageBlob,
  withConvertedImageExtension,
} from "../../src/shared/image-conversion.ts";

const PNG = { format: "png", quality: 92 } as const;
const JPEG = { format: "jpeg", quality: 80 } as const;
const text = (value: string) => [...value].map((character) => character.charCodeAt(0));
const webp = (chunk = "VP8 ", flags = 0) =>
  new Uint8Array([...text("RIFF"), 0, 0, 0, 0, ...text("WEBP"), ...text(chunk), 0, 0, 0, 0, flags]);
const isobmff = (major: string, ...compatible: string[]) => {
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
  ]);
};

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
    ["AVIF", isobmff("avif", "mif1"), "image/avif"],
    ["AVIF named only as compatible", isobmff("mif1", "avif"), "image/avif"],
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
    ["animated AVIF", isobmff("avis", "avif")],
    ["HEIC", isobmff("heic", "mif1")],
    ["an HTML sign-in page", new Uint8Array(text("<!doctype html><title>Sign in"))],
    ["an empty body", new Uint8Array()],
  ])("keeps %s without decoding it", async (_name, bytes) => {
    expect(await convertImageBlob(new Blob([bytes], { type: "image/webp" }), PNG)).toBeNull();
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

  test("keeps an oversized image and still frees its bitmap", async () => {
    Object.assign(bitmap, { width: 16_383, height: 16_383 });
    expect(await convertImageBlob(new Blob([webp()]), PNG)).toBeNull();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  test("treats a WebP cut off before its flags as still", async () => {
    expect(await convertImageBlob(new Blob([webp("VP8X").slice(0, 20)]), PNG)).not.toBeNull();
  });

  test("keeps the original when no drawing surface is available", async () => {
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext = () => null;
      },
    );
    expect(await convertImageBlob(new Blob([webp()]), PNG)).toBeNull();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  test("refuses output the encoder labelled as another format", async () => {
    encodedType = "image/png";
    expect(await convertImageBlob(new Blob([webp()]), JPEG)).toBeNull();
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
] as const)("names %s as %s: %s", (name, extension, expected) => {
  expect(withConvertedImageExtension(name, extension)).toBe(expected);
});
