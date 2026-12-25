// Re-encodes a still image in another format. Shared because Chrome's
// worker owns no object URLs, so its offscreen document converts there, while
// Firefox's event page converts in the background; neither may import the other.

export const IMAGE_CONVERSION = {
  OFF: "off",
  PNG: "png",
  WEBP_LOSSLESS: "webp-lossless",
  WEBP: "webp",
  JPEG: "jpeg",
} as const;
export type ImageConversion = (typeof IMAGE_CONVERSION)[keyof typeof IMAGE_CONVERSION];
export type ImageConversionFormat = Exclude<ImageConversion, "off">;

// Formats both browsers decode at their minimum versions. GIF is absent because
// it is nearly always animated; HEIC and JPEG XL because neither browser can
// be relied on to read them.
export const IMAGE_INPUTS = ["webp", "avif", "png", "jpeg", "bmp"] as const;
export type ImageInput = (typeof IMAGE_INPUTS)[number];

// Quality is a percentage; formatUsesQuality says which formats read it.
export type ImageConversionTarget = {
  format: ImageConversionFormat;
  quality: number;
  from: readonly ImageInput[];
};
// A rule's convert: clause. What it omits is left to the options.
export type ImageConversionRule = {
  format: ImageConversion;
  quality?: number;
  from?: readonly ImageInput[];
};
export type ConvertedImageExtension = "png" | "jpg" | "webp";

const OUTPUTS = {
  png: { type: "image/png", extension: "png", input: "png" },
  "webp-lossless": { type: "image/webp", extension: "webp", input: "webp" },
  webp: { type: "image/webp", extension: "webp", input: "webp" },
  jpeg: { type: "image/jpeg", extension: "jpg", input: "jpeg" },
} as const satisfies Record<
  ImageConversionFormat,
  { type: string; extension: ConvertedImageExtension; input: ImageInput }
>;

export const isImageConversionFormat = (value: unknown): value is ImageConversionFormat =>
  typeof value === "string" && Object.hasOwn(OUTPUTS, value);

export const isImageInput = (value: unknown): value is ImageInput =>
  IMAGE_INPUTS.some((input) => input === value);

export const formatUsesQuality = (format: string): boolean =>
  format === IMAGE_CONVERSION.JPEG || format === IMAGE_CONVERSION.WEBP;

// Rewriting an image in the format it already has could only lose quality.
export const convertibleInputs = ({
  format,
  from,
}: Pick<ImageConversionTarget, "format" | "from">): ImageInput[] =>
  from.filter((input) => input !== OUTPUTS[format].input);

export const isConvertedImageExtension = (value: unknown): value is ConvertedImageExtension =>
  value === "png" || value === "jpg" || value === "webp";

export const DEFAULT_IMAGE_QUALITY = 92;

export const isImageQuality = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;

const INPUT_SEPARATOR = "->";

// "off", "png", "jpeg 80", or "png, bmp -> webp-lossless".
export const parseImageConversionRule = (raw: string): ImageConversionRule | null => {
  const text = raw.toLowerCase();
  const separator = text.lastIndexOf(INPUT_SEPARATOR);
  const inputs = separator < 0 ? undefined : text.slice(0, separator);
  const output = separator < 0 ? text : text.slice(separator + INPUT_SEPARATOR.length);
  const [format, quality, ...rest] = output.trim().split(/\s+/);
  if (rest.length) return null;
  if (format === IMAGE_CONVERSION.OFF) {
    return inputs !== undefined || quality !== undefined ? null : { format };
  }
  if (!isImageConversionFormat(format)) return null;

  const from = inputs?.split(",").map((input) => input.trim());
  if (from && !from.every(isImageInput)) return null;
  // A list naming only the output's own format would never convert anything.
  if (from && !convertibleInputs({ format, from }).length) return null;

  if (quality !== undefined) {
    const parsed = /^\d{1,3}$/.test(quality) ? Number(quality) : NaN;
    if (!formatUsesQuality(format) || !isImageQuality(parsed)) return null;
    return { format, quality: parsed, ...(from ? { from } : {}) };
  }
  return { format, ...(from ? { from } : {}) };
};

export const formatImageConversionRule = ({
  format,
  quality,
  from,
}: ImageConversionRule): string => {
  if (format === IMAGE_CONVERSION.OFF) return format;
  const output = quality && formatUsesQuality(format) ? `${format} ${quality}` : format;
  return from ? `${from.join(", ")} ${INPUT_SEPARATOR} ${output}` : output;
};

const HEADER_BYTES = 4096;
// Four bytes per pixel, held twice while drawing. Past this the original is
// worth more than the risk of the browser killing the background.
const MAX_PIXELS = 100_000_000;

// APNG control chunks come before the pixels; a file that hides them behind more
// chunks than this is not worth walking.
const MAX_PNG_CHUNKS = 1000;

const IMAGE_EXTENSION = /\.(?:webp|avif|jpe?g|jfif|png|gif|bmp|tiff?|heic|heif|jxl)$/i;

const MIME_INPUTS: Readonly<Record<string, ImageInput>> = {
  "image/webp": "webp",
  "image/avif": "avif",
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/bmp": "bmp",
  "image/x-ms-bmp": "bmp",
};
const EXTENSION_INPUTS: Readonly<Record<string, ImageInput>> = {
  webp: "webp",
  avif: "avif",
  png: "png",
  jpg: "jpeg",
  jpeg: "jpeg",
  jfif: "jpeg",
  bmp: "bmp",
};

export const imageInputOfMime = (mime: string | null | undefined): ImageInput | undefined =>
  typeof mime === "string" ? MIME_INPUTS[mime.toLowerCase()] : undefined;

export const imageInputOfName = (name: string | null | undefined): ImageInput | undefined =>
  typeof name === "string"
    ? EXTENSION_INPUTS[/\.([a-z]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ""]
    : undefined;

// The name must describe the new bytes, including when the server (or a rule)
// had already called the WebP file .jpg.
export const withConvertedImageExtension = (
  filename: string,
  extension: ConvertedImageExtension,
): string => {
  const matches = extension === "jpg" ? /\.jpe?g$/i : new RegExp(`\\.${extension}$`, "i");
  return matches.test(filename)
    ? filename
    : `${filename.replace(IMAGE_EXTENSION, "")}.${extension}`;
};

const ascii = (bytes: Uint8Array, start: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(start, start + length));

const view = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const uint32 = (bytes: Uint8Array): number => view(bytes).getUint32(0);

const readBytes = async (blob: Blob, start: number, length: number): Promise<Uint8Array> =>
  new Uint8Array(await blob.slice(start, start + length).arrayBuffer());

const isStillPng = async (blob: Blob): Promise<boolean> => {
  let offset = 8;
  for (let index = 0; index < MAX_PNG_CHUNKS; index += 1) {
    const chunk = await readBytes(blob, offset, 8);
    const type = ascii(chunk, 4, 4);
    if (type === "IDAT") return true;
    if (type.length < 4 || type === "acTL") return false;
    offset += uint32(chunk) + 12;
  }
  return false;
};

// Decided from the bytes, because servers label these formats unreliably.
// Animation answers null: a canvas would keep only its first frame.
const stillImageInput = async (blob: Blob): Promise<ImageInput | null> => {
  const header = await readBytes(blob, 0, HEADER_BYTES);
  if (ascii(header, 0, 4) === "RIFF" && ascii(header, 8, 4) === "WEBP") {
    const animated = ascii(header, 12, 4) === "VP8X" && ((header[20] ?? 0) & 0x02) !== 0;
    return animated ? null : "webp";
  }
  if (ascii(header, 0, 8) === "\x89PNG\r\n\x1a\n") return (await isStillPng(blob)) ? "png" : null;
  if (ascii(header, 0, 3) === "\xff\xd8\xff") return "jpeg";
  // "BM" alone could open a text file; the four reserved bytes are always zero.
  if (ascii(header, 0, 2) === "BM" && ascii(header, 6, 4) === "\0\0\0\0") return "bmp";
  if (ascii(header, 4, 4) !== "ftyp") return null;
  const boxSize = uint32(header);
  const brands = [ascii(header, 8, 4)];
  for (let offset = 16; offset + 4 <= Math.min(boxSize, header.length); offset += 4) {
    brands.push(ascii(header, offset, 4));
  }
  return brands.includes("avif") && !brands.includes("avis") ? "avif" : null;
};

const TOO_LARGE = "image is too large to convert";

type ImageSize = [width: number, height: number];

// The longest side each format can store. Measured in Chrome 159: asked for a
// taller WebP it returns a valid file with the bottom cut off.
const fits = ([width, height]: ImageSize, format: ImageConversionFormat): boolean =>
  width * height <= MAX_PIXELS &&
  Math.max(width, height) <= (OUTPUTS[format].input === "webp" ? 16_383 : 65_535);

// JPEG stores its size in the frame header, after any metadata segments.
const MAX_JPEG_SEGMENTS = 1000;
const jpegSize = async (blob: Blob): Promise<ImageSize | null> => {
  let offset = 2;
  for (let index = 0; index < MAX_JPEG_SEGMENTS; index += 1) {
    const segment = view(await readBytes(blob, offset, 9));
    const marker = segment.getUint16(0);
    if (marker < 0xff01) return null;
    if (marker === 0xffff) {
      // Padding before the real marker.
      offset += 1;
      continue;
    }
    // C4, C8, and CC sit among the frame headers but are tables.
    if (marker >= 0xffc0 && marker <= 0xffcf && ![0xffc4, 0xffc8, 0xffcc].includes(marker)) {
      return [segment.getUint16(7), segment.getUint16(5)];
    }
    offset += 2 + segment.getUint16(2);
  }
  return null;
};

// AVIF lists a size for the image and for every tile or alpha plane in it; the
// largest is the image. The boxes come before the pixels.
const AVIF_BOX_BYTES = 65_536;
const avifSize = async (blob: Blob): Promise<ImageSize | null> => {
  const boxes = await readBytes(blob, 0, AVIF_BOX_BYTES);
  const names = new TextDecoder("latin1").decode(boxes);
  let largest: ImageSize | null = null;
  for (let at = names.indexOf("ispe"); at >= 0; at = names.indexOf("ispe", at + 4)) {
    const size = view(boxes.subarray(at + 8));
    const [width, height] = [size.getUint32(0), size.getUint32(4)];
    if (!largest || width * height > largest[0] * largest[1]) largest = [width, height];
  }
  return largest;
};

// Decoding allocates every pixel at once, so a small file that claims a huge
// size has to be refused from its header.
const declaredSize = async (blob: Blob, input: ImageInput): Promise<ImageSize | null> => {
  if (input === "jpeg") return jpegSize(blob);
  if (input === "avif") return avifSize(blob);
  const bytes = await readBytes(blob, 0, 30);
  const header = view(bytes);
  if (input === "png") return [header.getUint32(16), header.getUint32(20)];
  if (input === "bmp") {
    return header.getUint32(14, true) === 12
      ? [header.getUint16(18, true), header.getUint16(20, true)]
      : // A negative height only means the rows run top to bottom.
        [Math.abs(header.getInt32(18, true)), Math.abs(header.getInt32(22, true))];
  }
  const chunk = ascii(bytes, 12, 4);
  if (chunk === "VP8X") {
    return [(header.getUint32(24, true) & 0xffffff) + 1, (header.getUint32(26, true) >>> 8) + 1];
  }
  if (chunk === "VP8L") {
    const size = header.getUint32(21, true);
    return [(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1];
  }
  return [header.getUint16(26, true) & 0x3fff, header.getUint16(28, true) & 0x3fff];
};

// Null means there was nothing to convert: not a still image in a format asked
// for. Anything that stops a requested conversion rejects, so the user can be
// told; callers keep the original either way.
const convertOne = async (
  blob: Blob,
  { format, quality, from }: ImageConversionTarget,
): Promise<{ blob: Blob; extension: ConvertedImageExtension } | null> => {
  const input = await stillImageInput(blob);
  if (!input || !convertibleInputs({ format, from }).includes(input)) return null;
  const size = await declaredSize(blob, input);
  if (!size) throw new Error("image size could not be read");
  if (!fits(size, format)) throw new Error(TOO_LARGE);
  const bitmap = await createImageBitmap(blob.slice(0, blob.size, `image/${input}`));
  try {
    const { width, height } = bitmap;
    // The header may have lied.
    if (!fits([width, height], format)) throw new Error(TOO_LARGE);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no canvas context");
    if (format === IMAGE_CONVERSION.JPEG) {
      // JPEG has no transparency; without this it would turn black.
      context.fillStyle = "#fff";
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(bitmap, 0, 0);
    const output = OUTPUTS[format];
    const converted = await canvas.convertToBlob({
      type: output.type,
      // Both browsers' WebP encoders switch to lossless at exactly 1.
      quality: format === IMAGE_CONVERSION.WEBP_LOSSLESS ? 1 : quality / 100,
    });
    // An encoder that lacks the format answers with PNG instead of failing.
    if (converted.type !== output.type) throw new Error(`cannot encode ${output.type}`);
    return { blob: converted, extension: output.extension };
  } finally {
    bitmap.close();
  }
};

let previous: Promise<unknown> = Promise.resolve();

// One at a time: each decoded image can take hundreds of megabytes, and running
// out ends every other download this context is holding.
export const convertImageBlob = (
  blob: Blob,
  target: ImageConversionTarget,
): ReturnType<typeof convertOne> => {
  const result = previous.then(() => convertOne(blob, target));
  previous = result.catch(() => {});
  return result;
};
