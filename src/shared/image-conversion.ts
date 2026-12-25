// Re-encodes a still WebP or AVIF image as PNG or JPEG. Shared because Chrome's
// worker owns no object URLs, so its offscreen document converts there, while
// Firefox's event page converts in the background; neither may import the other.

export const IMAGE_CONVERSION = {
  OFF: "off",
  PNG: "png",
  JPEG: "jpeg",
} as const;
export type ImageConversion = (typeof IMAGE_CONVERSION)[keyof typeof IMAGE_CONVERSION];
export type ImageConversionFormat = Exclude<ImageConversion, "off">;
// Quality is a percentage and only JPEG reads it.
export type ImageConversionTarget = { format: ImageConversionFormat; quality: number };
// A rule's convert: clause. An omitted quality leaves the option's in force.
export type ImageConversionRule = { format: ImageConversion; quality?: number };
export type ConvertedImageExtension = "png" | "jpg";

export const isImageConversionFormat = (value: unknown): value is ImageConversionFormat =>
  value === IMAGE_CONVERSION.PNG || value === IMAGE_CONVERSION.JPEG;

export const isConvertedImageExtension = (value: unknown): value is ConvertedImageExtension =>
  value === "png" || value === "jpg";

export const DEFAULT_JPEG_QUALITY = 92;

export const isImageQuality = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;

// "off", "png", "jpeg", or "jpeg 80".
export const parseImageConversionRule = (raw: string): ImageConversionRule | null => {
  const [format, quality, ...rest] = raw.trim().toLowerCase().split(/\s+/);
  if (rest.length || (format !== IMAGE_CONVERSION.OFF && !isImageConversionFormat(format))) {
    return null;
  }
  if (quality === undefined) return { format };
  const parsed = /^\d{1,3}$/.test(quality) ? Number(quality) : NaN;
  return format === IMAGE_CONVERSION.JPEG && isImageQuality(parsed)
    ? { format, quality: parsed }
    : null;
};

const HEADER_BYTES = 4096;
// Four bytes per pixel, held twice while drawing. Past this the original is
// worth more than the risk of the browser killing the background.
const MAX_PIXELS = 100_000_000;

const CONVERTIBLE_MIME = /^image\/(?:webp|avif)$/;
const CONVERTIBLE_EXTENSION = /\.(?:webp|avif)$/i;
const IMAGE_EXTENSION = /\.(?:webp|avif|jpe?g|jfif|png|gif|bmp|tiff?|heic|heif|jxl)$/i;

export const isConvertibleImageMime = (mime: string | null | undefined): boolean =>
  typeof mime === "string" && CONVERTIBLE_MIME.test(mime);

export const isConvertibleImageName = (name: string | null | undefined): boolean =>
  typeof name === "string" && CONVERTIBLE_EXTENSION.test(name);

// The name must describe the new bytes, including when the server (or a rule)
// had already called the WebP file .jpg.
export const withConvertedImageExtension = (
  filename: string,
  extension: ConvertedImageExtension,
): string => {
  const matches = extension === "png" ? /\.png$/i : /\.jpe?g$/i;
  return matches.test(filename)
    ? filename
    : `${filename.replace(IMAGE_EXTENSION, "")}.${extension}`;
};

const ascii = (bytes: Uint8Array, start: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(start, start + length));

// Decided from the bytes, because servers label these formats unreliably.
// Animation answers null: a canvas would keep only its first frame.
const stillImageType = (header: Uint8Array): "image/webp" | "image/avif" | null => {
  if (ascii(header, 0, 4) === "RIFF" && ascii(header, 8, 4) === "WEBP") {
    const animated = ascii(header, 12, 4) === "VP8X" && ((header[20] ?? 0) & 0x02) !== 0;
    return animated ? null : "image/webp";
  }
  if (ascii(header, 4, 4) !== "ftyp") return null;
  const boxSize = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(0);
  const brands = [ascii(header, 8, 4)];
  for (let offset = 16; offset + 4 <= Math.min(boxSize, header.length); offset += 4) {
    brands.push(ascii(header, offset, 4));
  }
  return brands.includes("avif") && !brands.includes("avis") ? "image/avif" : null;
};

// Null means "keep the original": not a still WebP/AVIF, or too large. A
// decoder or encoder failure rejects, and callers treat it the same way.
export const convertImageBlob = async (
  blob: Blob,
  { format, quality }: ImageConversionTarget,
): Promise<{ blob: Blob; extension: ConvertedImageExtension } | null> => {
  const type = stillImageType(new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer()));
  if (!type) return null;
  const bitmap = await createImageBitmap(blob.slice(0, blob.size, type));
  try {
    const { width, height } = bitmap;
    if (width * height > MAX_PIXELS) return null;
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) return null;
    if (format === IMAGE_CONVERSION.JPEG) {
      // JPEG has no transparency; without this it would turn black.
      context.fillStyle = "#fff";
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(bitmap, 0, 0);
    const outputType = `image/${format}`;
    const converted = await canvas.convertToBlob({ type: outputType, quality: quality / 100 });
    if (converted.type !== outputType) return null;
    return { blob: converted, extension: format === IMAGE_CONVERSION.PNG ? "png" : "jpg" };
  } finally {
    bitmap.close();
  }
};
