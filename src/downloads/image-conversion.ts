// The download pipeline's side of "Convert images to": which saves
// qualify, and turning bytes the extension already holds into the new format.
import { options } from "../config/options-data.ts";
import { OffscreenClient, OffscreenImageLostError } from "../platform/offscreen-client.ts";
import { resolveHead } from "../routing/variable.ts";
import { getFilenameFromUrl } from "../routing/filename.ts";
import { isDataUrl, parseDataUrlMediaType } from "../shared/data-url.ts";
import {
  convertImageBlob,
  IMAGE_INPUTS,
  convertibleInputs,
  imageInputOfMime,
  imageInputOfName,
  isImageConversionFormat,
  type ConvertedImageExtension,
  type ImageConversionTarget,
  type ImageInput,
} from "../shared/image-conversion.ts";
import {
  addDownloadLog,
  isHttpDownloadUrl,
  isPrivateDownloadState,
  isSourceSidecar,
} from "./download-pipeline-state.ts";
import type { AcquiredDownload, DownloadPipelineState } from "./download-types.ts";

const optionInputs = (): ImageInput[] => {
  const enabled: Record<ImageInput, boolean> = {
    webp: options.convertImagesFromWebp,
    avif: options.convertImagesFromAvif,
    png: options.convertImagesFromPng,
    jpeg: options.convertImagesFromJpeg,
    bmp: options.convertImagesFromBmp,
  };
  return IMAGE_INPUTS.filter((input) => enabled[input]);
};

// A browser-owned private download uses the private session's sign-in, which an
// extension request never carries. A site may answer that request with a
// placeholder image, so the browser's copy is not swapped for a converted one.
export const mayFetchToConvert = (state: DownloadPipelineState): boolean =>
  !isPrivateDownloadState(state) && !state.info.contentFetchDisabled;

// Whether this save's bytes can reach the converter at all: fetched for it, or
// held by Save In for another reason.
const canHoldBytes = (state: DownloadPipelineState): boolean =>
  mayFetchToConvert(state) ||
  options.fetchViaFetch ||
  Boolean(state.info.loadContent || state.info.contentPromise || state.info.protectedFetchReferer);

export const plannedImageConversion = async (
  state: DownloadPipelineState,
): Promise<ImageConversionTarget | null> => {
  // The matched rule's convert: clause is more specific than the option, and
  // may turn the conversion on or off, or change only part of it.
  const rule = state.scratch.routeConversion;
  const format = rule?.format ?? options.convertImages;
  if (!isImageConversionFormat(format) || isSourceSidecar(state)) return null;
  if (state.scratch.serverFilenameUnknown) return null;
  const from = convertibleInputs({ format, from: rule?.from ?? optionInputs() });
  if (!from.length) return null;
  const target = { format, quality: rule?.quality ?? options.convertImagesQuality, from };
  const qualifies = (input: ImageInput | undefined) => input !== undefined && from.includes(input);
  const { info } = state;
  const url = info.url ?? "";
  if (isDataUrl(url))
    return qualifies(imageInputOfMime(parseDataUrlMediaType(url))) ? target : null;
  // Anything else local is text this extension generated (a shortcut or a saved
  // selection); a page-owned blob is recognized by its loader.
  if (!isHttpDownloadUrl(url) && !info.loadContent) return null;
  if (!canHoldBytes(state)) return null;
  if (
    qualifies(imageInputOfMime(info.mime)) ||
    [info.filename, info.suggestedFilename, getFilenameFromUrl(url)].some((name) =>
      qualifies(imageInputOfName(name)),
    )
  ) {
    return target;
  }
  // Image hosts often serve WebP from a .jpg address or one with no extension.
  // Only a save known to be an image earns the metadata request that finds out.
  // It asks the server even when a caller supplied a type, which may be a guess.
  if (info.mediaType !== "image" && info.sourceKind !== "image") return null;
  return qualifies(imageInputOfMime((await resolveHead(info)).contentType)) ? target : null;
};

const SERVER_NAME_CLAUSES = ["filename", "finalfilename", "actualfileext"];

// Chrome reports the server's filename only once its own download has started,
// too late to convert and never for a converted copy. When a rule reads that
// name and a conversion is possible, the plan has to ask the server first.
export const conversionNeedsServerFilename = (state: DownloadPipelineState): boolean => {
  const { info } = state;
  const url = info.url ?? "";
  if (!isHttpDownloadUrl(url) || !canHoldBytes(state)) return false;
  const rules = Array.isArray(options.filenamePatterns) ? options.filenamePatterns : [];
  const clauses = rules.flat();
  if (!clauses.some(({ name }) => SERVER_NAME_CLAUSES.includes(name))) return false;
  const converts =
    isImageConversionFormat(options.convertImages) ||
    clauses.some((clause) => "conversion" in clause && clause.conversion.format !== "off");
  if (!converts) return false;
  // Such a rule is about to ask for the type, which may reveal an image.
  if (clauses.some(({ name }) => name === "mime" || name === "contenttype")) return true;
  // Anything else must already look like an image: other saves send no request.
  return (
    info.mediaType === "image" ||
    info.sourceKind === "image" ||
    imageInputOfMime(info.mime) !== undefined ||
    [info.filename, getFilenameFromUrl(url)].some((name) => imageInputOfName(name) !== undefined)
  );
};

// Null leaves the acquired original untouched and still owned by the caller;
// "lost" means its bytes are gone and have to be acquired again.
export const convertAcquiredImage = async (
  state: DownloadPipelineState,
  acquired: AcquiredDownload,
  target: ImageConversionTarget,
): Promise<{ acquired: AcquiredDownload; extension: ConvertedImageExtension } | "lost" | null> => {
  try {
    if (acquired.offscreenRequestId) {
      const converted = await OffscreenClient.convertImage(acquired.offscreenRequestId, target);
      return (
        converted && {
          acquired: { ...acquired, url: converted.blobUrl },
          extension: converted.extension,
        }
      );
    }
    if (!acquired.ownedObjectUrl) return null;
    const original = await (await fetch(acquired.ownedObjectUrl)).blob();
    const converted = await convertImageBlob(original, target);
    if (!converted) return null;
    const url = URL.createObjectURL(converted.blob);
    URL.revokeObjectURL(acquired.ownedObjectUrl);
    return {
      acquired: { ...acquired, url, source: "fetched", ownedObjectUrl: url },
      extension: converted.extension,
    };
  } catch (error) {
    addDownloadLog(state, "image conversion failed; saving the original", String(error));
    state.scratch.conversionFailed = true;
    return error instanceof OffscreenImageLostError ? "lost" : null;
  }
};
