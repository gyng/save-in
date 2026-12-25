import { getMessage } from "../../platform/localization.ts";
import {
  IMAGE_CONVERSION,
  isImageQuality,
  type ImageConversionRule,
} from "../../shared/image-conversion.ts";

const FORMATS = [
  [IMAGE_CONVERSION.PNG, "o_cConvertImagesPng"],
  [IMAGE_CONVERSION.JPEG, "o_cConvertImagesJpeg"],
  [IMAGE_CONVERSION.OFF, "o_cConvertImagesOff"],
] as const;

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

  let accepted = quality.value;
  const update = () => {
    const isJpeg = format.value === IMAGE_CONVERSION.JPEG;
    qualityLabel.hidden = !isJpeg;
    onChange(isJpeg && accepted ? `${format.value} ${accepted}` : format.value);
  };
  qualityLabel.hidden = format.value !== IMAGE_CONVERSION.JPEG;
  format.addEventListener("change", update);
  quality.addEventListener("input", () => {
    const cleared = quality.value === "" && !quality.validity.badInput;
    if (!cleared && !isImageQuality(quality.valueAsNumber)) return;
    accepted = cleared ? "" : String(quality.valueAsNumber);
    update();
  });
  quality.addEventListener("change", () => {
    quality.value = accepted;
  });

  group.append(format, qualityLabel);
  return group;
};
