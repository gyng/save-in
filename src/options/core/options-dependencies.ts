import { formatUsesQuality } from "../../shared/image-conversion.ts";

type Dependency = {
  parent: string;
  children: string[];
  when?: () => boolean;
  watches?: string[];
};
type DisableableControl =
  | HTMLButtonElement
  | HTMLInputElement
  | HTMLSelectElement
  | HTMLTextAreaElement;

const optionCheckbox = (id: string): HTMLInputElement | null => {
  const control = document.getElementById(id);
  return control instanceof HTMLInputElement && control.type === "checkbox" ? control : null;
};

const disableableControl = (id: string): DisableableControl | null => {
  const control = document.getElementById(id);
  return control instanceof HTMLButtonElement ||
    control instanceof HTMLInputElement ||
    control instanceof HTMLSelectElement ||
    control instanceof HTMLTextAreaElement
    ? control
    : null;
};

export const setupOptionDependencies = () => {
  const checked = (id: string) => {
    const control = optionCheckbox(id);
    return control?.checked === true && !control.disabled;
  };
  const convertsImages = () => {
    const control = document.getElementById("convertImages");
    return control instanceof HTMLSelectElement && control.value !== "off";
  };
  // A rule leaves whatever it does not state to these options, even while the
  // conversion option itself is off.
  const hasRule = (clause: RegExp) => {
    const rules = document.getElementById("filenamePatterns");
    return rules instanceof HTMLTextAreaElement && clause.test(rules.value);
  };
  const usesOptionQuality = () => {
    const format = document.getElementById("convertImages");
    return (
      (format instanceof HTMLSelectElement && formatUsesQuality(format.value)) ||
      hasRule(/^[ \t]*convert:(?:.*->)?[ \t]*(?:jpeg|webp)[ \t]*$/im)
    );
  };
  const usesOptionInputs = () =>
    convertsImages() || hasRule(/^[ \t]*convert:[ \t]*(?:png|webp|jpeg)(?!.*->)/im);
  const dependencies: Dependency[] = [
    // Not click-to-save's Apply or Add gesture buttons: shortcut-options.ts
    // enables those only for an unapplied change or a free gesture. This list
    // re-runs whenever any watched switch changes (the folder picker's among
    // them), and would otherwise re-enable Apply with nothing to apply.
    {
      parent: "contentClickToSave",
      children: [
        "contentClickToSaveUseDefault",
        "contentClickToSaveCombo",
        "contentClickToSaveBindings",
        "clickToSaveModifier",
        "clickToSaveModifier2",
        "contentClickToSaveButton",
        "clickToSaveButton",
        "clickToSaveReset",
      ],
    },
    {
      parent: "contentPickerGesture",
      children: ["pickerGestureModifier", "pickerGestureModifier2", "pickerGestureButton"],
    },
    // Both gestures can be a long left click, and they share one hold duration.
    {
      parent: "contentClickToSave",
      watches: ["contentPickerGesture"],
      children: ["contentClickToSaveLongPressMs"],
      when: () => checked("contentClickToSave") || checked("contentPickerGesture"),
    },
    {
      parent: "autoDownloadEnabled",
      children: [
        "autoDownloadLive",
        "autoDownloadPrivate",
        "autoDownloadLinks",
        "autoDownloadDocuments",
        "autoDownloadBackgrounds",
        "autoDownloadManifests",
        "autoDownloadDataUrls",
        "autoDownloadMaxPerPage",
      ],
    },
    {
      parent: "sourcePanelEnabled",
      children: [
        "sourcePanelLive",
        "sourcePanelPreviews",
        "sourcePanelBackgrounds",
        "sourcePanelResourceHints",
        "sourcePanelLinks",
        "sourcePanelScriptMedia",
        "sourcePanelShortcutModifier",
        "sourcePanelShortcutModifier2",
        "sourcePanelShortcutKey",
        "sourcePanelShortcutReset",
      ],
    },
    // Automatic script-media saves read the Page Sources collector, which runs
    // only while its own option (and so its optional permission) is on. Listed
    // after the Page Sources entry so that entry has already settled whether
    // the collector checkbox is itself disabled.
    {
      parent: "autoDownloadEnabled",
      watches: ["sourcePanelEnabled", "sourcePanelScriptMedia"],
      children: ["autoDownloadScriptMedia"],
      when: () => checked("autoDownloadEnabled") && checked("sourcePanelScriptMedia"),
    },
    { parent: "tabEnabled", children: ["closeTabOnSave"] },
    {
      parent: "quickSaveEnabled",
      children: ["quickSaveDirectory", "quickSaveUseDirectory", "quickSaveOnly"],
    },
    {
      parent: "setRefererHeader",
      children: ["setRefererHeaderFilter"],
    },
    {
      parent: "fallbackFetch",
      watches: ["fetchViaFetch", "convertImages", "filenamePatterns"],
      children: ["includeFetchCredentials"],
      when: () =>
        checked("fallbackFetch") ||
        checked("fetchViaFetch") ||
        convertsImages() ||
        hasRule(/^[ \t]*convert:(?![ \t]*off\b)/im),
    },
    {
      parent: "convertImages",
      watches: ["filenamePatterns"],
      children: ["convertImagesQuality"],
      when: usesOptionQuality,
    },
    {
      parent: "convertImages",
      watches: ["filenamePatterns"],
      children: [
        "convertImagesFromWebp",
        "convertImagesFromAvif",
        "convertImagesFromPng",
        "convertImagesFromJpeg",
        "convertImagesFromBmp",
      ],
      when: usesOptionInputs,
    },
    {
      parent: "browserDownloadFiltersEnabled",
      children: ["browserDownloadFilter", "browserDownloadExcludeFilter"],
    },
    {
      parent: "routeSkipUnmatched",
      children: ["routeFailurePrompt"],
      when: () => !checked("routeSkipUnmatched"),
    },
    // Siblings, not a chain. preferLinks prefers links on every page; the
    // filter prefers them only on matching ones, and menu-target.ts evaluates
    // the two independently. So the filter is only useful while preferLinks is
    // OFF — chaining it behind preferLinks left "Only on matching pages"
    // reachable exclusively in the state where it can no longer narrow
    // anything, which is the one configuration #100 asked for.
    { parent: "links", children: ["preferLinks", "preferLinksFilterEnabled"] },
    {
      parent: "preferLinksFilterEnabled",
      children: ["preferLinksFilter"],
      when: () => checked("links") && checked("preferLinksFilterEnabled"),
    },
  ];
  const update = () => {
    dependencies.forEach(({ parent, children, when }) => {
      const enabled = when ? when() : checked(parent);
      children.forEach((id) => {
        const control = disableableControl(id);
        if (control) control.disabled = !enabled;
      });
    });
  };
  [...new Set(dependencies.flatMap(({ parent, watches = [] }) => [parent, ...watches]))].forEach(
    (id) => {
      const control = disableableControl(id);
      // The visual rule editor writes the rules text and reports it as input.
      const event = control instanceof HTMLTextAreaElement ? "input" : "change";
      control?.addEventListener(event, update);
    },
  );
  update();
  return update;
};
