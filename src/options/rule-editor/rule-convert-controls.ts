import { getMessage } from "../../platform/localization.ts";
import {
  convertibleInputs,
  formatImageConversionRule,
  formatUsesQuality,
  IMAGE_CONVERSION,
  IMAGE_INPUTS,
  isImageConversionFormat,
  isImageQuality,
  type ImageInput,
  type ImageConversionRule,
} from "../../shared/image-conversion.ts";

const FORMATS = [
  [IMAGE_CONVERSION.PNG, "o_cConvertImagesPng"],
  [IMAGE_CONVERSION.WEBP_LOSSLESS, "o_cConvertImagesWebpLossless"],
  [IMAGE_CONVERSION.WEBP, "o_cConvertImagesWebp"],
  [IMAGE_CONVERSION.JPEG, "o_cConvertImagesJpeg"],
  [IMAGE_CONVERSION.OFF, "o_cConvertImagesOff"],
] as const;

const INPUT_NAMES: Readonly<Record<ImageInput, string>> = {
  webp: "WebP",
  avif: "AVIF",
  png: "PNG",
  jpeg: "JPEG",
  bmp: "BMP",
};

// Each input's checkbox in Options, which a rule without its own list follows.
const OPTION_IDS: Readonly<Record<ImageInput, string>> = {
  webp: "convertImagesFromWebp",
  avif: "convertImagesFromAvif",
  png: "convertImagesFromPng",
  jpeg: "convertImagesFromJpeg",
  bmp: "convertImagesFromBmp",
};

export const CONVERT_OPTION_IDS = [...Object.values(OPTION_IDS), "convertImagesQuality"];

const optionInputs = (): ImageInput[] =>
  IMAGE_INPUTS.filter((input) => {
    const option = document.getElementById(OPTION_IDS[input]);
    return option instanceof HTMLInputElement && option.checked;
  });

// Edits a convert: clause without exposing its syntax. Only values the parser
// accepts reach onChange, so a half-typed quality never breaks the rule.
export const createConvertControls = (
  conversion: ImageConversionRule,
  label: string,
  onChange: (value: string) => void,
): HTMLElement => {
  const group = document.createElement("div");
  group.className = "rule-clause-value rule-convert-controls";

  const format = document.createElement("select");
  format.name = "routing-convert-format";
  format.setAttribute("aria-label", label);
  FORMATS.forEach(([value, message]) => format.append(new Option(getMessage(message), value)));
  format.value = conversion.format;

  const qualityLabel = document.createElement("label");
  qualityLabel.className = "rule-convert-quality";
  const qualityName = document.createElement("span");
  qualityName.textContent = getMessage("o_cConvertImagesQuality");
  const quality = document.createElement("input");
  quality.type = "number";
  quality.name = "routing-convert-quality";
  quality.min = "1";
  quality.max = "100";
  quality.step = "1";
  quality.value = String(conversion.quality ?? "");
  // An empty quality follows the option, so show what that currently is.
  const optionQuality = document.getElementById("convertImagesQuality");
  if (optionQuality instanceof HTMLInputElement) quality.placeholder = optionQuality.value;
  qualityLabel.append(qualityName, quality);

  // Ticks show what the rule converts now: its own list, or else the options'.
  let from = conversion.from;
  const inputs = document.createElement("fieldset");
  inputs.className = "rule-convert-inputs";
  const inputsName = document.createElement("legend");
  inputsName.textContent = getMessage("o_cConvertImagesFrom");
  inputs.append(inputsName);
  const boxes = IMAGE_INPUTS.map((input) => {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.name = "routing-convert-input";
    box.value = input;
    box.checked = (from ?? optionInputs()).includes(input);
    const name = document.createElement("label");
    name.append(box, INPUT_NAMES[input]);
    inputs.append(name);
    return { input, box };
  });

  let accepted = quality.value;
  const showApplicable = () => {
    qualityLabel.hidden = !formatUsesQuality(format.value);
    inputs.hidden = format.value === IMAGE_CONVERSION.OFF;
  };
  const update = () => {
    showApplicable();
    const next = isImageConversionFormat(format.value) ? format.value : IMAGE_CONVERSION.OFF;
    // A list that only names the new output format would convert nothing, and
    // the parser rejects it; go back to following the options.
    if (
      next !== IMAGE_CONVERSION.OFF &&
      from &&
      !convertibleInputs({ format: next, from }).length
    ) {
      from = undefined;
      const followed = optionInputs();
      boxes.forEach(({ input, box }) => {
        box.checked = followed.includes(input);
      });
    }
    onChange(
      formatImageConversionRule({
        format: next,
        ...(accepted ? { quality: Number(accepted) } : {}),
        ...(from ? { from } : {}),
      }),
    );
  };
  showApplicable();
  format.addEventListener("change", update);
  boxes.forEach(({ box }) => {
    box.addEventListener("change", () => {
      const ticked = boxes.filter((entry) => entry.box.checked).map(({ input }) => input);
      // At least one input that is not already the output must stay ticked.
      if (
        !isImageConversionFormat(format.value) ||
        !convertibleInputs({ format: format.value, from: ticked }).length
      ) {
        box.checked = !box.checked;
        return;
      }
      from = ticked;
      update();
    });
  });
  quality.addEventListener("input", () => {
    const cleared = quality.value === "" && !quality.validity.badInput;
    if (!cleared && !isImageQuality(quality.valueAsNumber)) return;
    accepted = cleared ? "" : String(quality.valueAsNumber);
    update();
  });
  quality.addEventListener("change", () => {
    quality.value = accepted;
  });

  group.append(format, qualityLabel, inputs);
  return group;
};
