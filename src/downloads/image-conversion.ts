// The download pipeline's side of "Convert WebP and AVIF images": which saves
// qualify, and turning bytes the extension already holds into the new format.
import { options } from "../config/options-data.ts";
import { OffscreenClient } from "../platform/offscreen-client.ts";
import { resolveMime } from "../routing/variable.ts";
import { getFilenameFromUrl } from "../routing/filename.ts";
import { isDataUrl, parseDataUrlMediaType } from "../shared/data-url.ts";
import {
  convertImageBlob,
  isConvertibleImageMime,
  isConvertibleImageName,
  isImageConversionFormat,
  type ConvertedImageExtension,
  type ImageConversionTarget,
} from "../shared/image-conversion.ts";
import { addDownloadLog, isHttpDownloadUrl, isSourceSidecar } from "./download-pipeline-state.ts";
import type { AcquiredDownload, DownloadPipelineState } from "./download-types.ts";

export const plannedImageConversion = async (
  state: DownloadPipelineState,
): Promise<ImageConversionTarget | null> => {
  // The matched rule's convert: clause is more specific than the option, and
  // may turn the conversion on, off, or change only its quality.
  const rule = state.scratch.routeConversion;
  const format = rule?.format ?? options.convertImages;
  if (!isImageConversionFormat(format) || isSourceSidecar(state)) return null;
  const target = { format, quality: rule?.quality ?? options.convertImagesQuality };
  const { info } = state;
  const url = info.url ?? "";
  if (isDataUrl(url)) return isConvertibleImageMime(parseDataUrlMediaType(url)) ? target : null;
  // Anything else local is text this extension generated (a shortcut or a saved
  // selection); a page-owned blob is recognized by its loader.
  if (!isHttpDownloadUrl(url) && !info.loadContent) return null;
  if (
    isConvertibleImageMime(info.mime) ||
    [info.filename, info.suggestedFilename, getFilenameFromUrl(url)].some(isConvertibleImageName)
  ) {
    return target;
  }
  // Image hosts often serve WebP from a .jpg address or one with no extension.
  // Only a save known to be an image earns the metadata request that finds out.
  if (info.mediaType !== "image" && info.sourceKind !== "image") return null;
  return isConvertibleImageMime(await resolveMime(info)) ? target : null;
};

// Null leaves the acquired original untouched and still owned by the caller.
export const convertAcquiredImage = async (
  state: DownloadPipelineState,
  acquired: AcquiredDownload,
  target: ImageConversionTarget,
): Promise<{ acquired: AcquiredDownload; extension: ConvertedImageExtension } | null> => {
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
    return null;
  }
};
