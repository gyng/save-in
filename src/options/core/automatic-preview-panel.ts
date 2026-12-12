import { getMessage } from "../../platform/localization.ts";
import { sendInternalMessage } from "../../platform/messaging.ts";
import { webExtensionApi } from "../../platform/web-extension-api.ts";
import { MESSAGE_TYPES } from "../../shared/constants.ts";
import type { AutomaticPreview, PreviewRow, PreviewTab } from "../../shared/automatic-preview.ts";
import { repeatSave } from "../history/history-actions.ts";

const reasonLabels = () => ({
  save: getMessage("autoPreviewSave"),
  disabled: getMessage("autoPreviewDisabled"),
  excluded: getMessage("routeActionExcluded"),
  unmatched: getMessage("autoPreviewUnmatched"),
  duplicate: getMessage("autoPreviewDuplicate"),
  seen: getMessage("autoPreviewSeen"),
  visit: getMessage("autoPreviewVisit"),
  budget: getMessage("autoPreviewBudget"),
  invalid: getMessage("autoPreviewInvalid"),
});

const renderRow = (row: PreviewRow, reasons: ReturnType<typeof reasonLabels>) => {
  const item = document.createElement("li");
  const reason = document.createElement("strong");
  reason.textContent = reasons[row.reason];
  const url = document.createElement("bdi");
  url.textContent = row.url;
  item.append(reason, url);
  if (row.path) {
    const path = document.createElement("code");
    path.textContent = row.path;
    item.append(path);
  }
  const { historyId } = row;
  if (historyId) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = getMessage("historyRepeat");
    const feedback = document.createElement("span");
    feedback.role = "status";
    button.addEventListener("click", async () => {
      button.disabled = true;
      const started = await repeatSave(historyId);
      feedback.textContent = started
        ? getMessage("historyRepeatStarted")
        : getMessage("historyStatusDownloadFailed");
      button.disabled = false;
    });
    item.append(button, feedback);
  }
  return item;
};

const summary = (preview: AutomaticPreview) => {
  const lines = [
    getMessage("autoPreviewAllowance", [
      preview.visitRemaining,
      preview.visitLimit,
      preview.remaining,
      preview.limit,
    ]),
  ];
  if (preview.nextAt !== null)
    lines.push(getMessage("autoPreviewNext", new Date(preview.nextAt).toLocaleTimeString()));
  if (!preview.enabled) lines.push(getMessage("autoPreviewOff"));
  if (preview.paused) lines.push(getMessage("autoPreviewPaused"));
  if (preview.truncated) lines.push(getMessage("autoPreviewPartial"));
  else if (!preview.rows.length) lines.push(getMessage("autoPreviewEmpty"));
  return lines.join("\n");
};

export const setupAutomaticPreview = () => {
  const panel = document.querySelector<HTMLDetailsElement>("#automatic-preview");
  if (!panel) return;
  const select = panel.querySelector("select");
  const status = panel.querySelector<HTMLElement>('[role="status"]');
  const list = panel.querySelector("ol");
  const refreshButton = panel.querySelector("button");
  if (!select || !status || !list || !refreshButton) return;
  let tabs: PreviewTab[] = [];
  let revision = 0;
  const update = async (refresh: boolean) => {
    const current = ++revision;
    list.replaceChildren();
    status.textContent = "";
    const previous = tabs[select.selectedIndex - 1];
    if (!panel.open) {
      tabs = [];
      select.replaceChildren();
      return;
    }
    const type = MESSAGE_TYPES.AUTOMATIC_PREVIEW;
    status.textContent = getMessage("autoPreviewScanning");
    try {
      if (refresh) {
        const { body } = await sendInternalMessage(webExtensionApi.runtime, { type });
        if (current !== revision) return;
        if (!("tabs" in body)) throw new Error();
        tabs = body.tabs;
        select.replaceChildren(
          new Option(getMessage("autoPreviewTab"), ""),
          ...tabs.map(
            (tab) => new Option((tab.title ? tab.title + " — " : "") + tab.url, String(tab.id)),
          ),
        );
        if (previous && tabs.some((t) => t.id === previous.id && t.url === previous.url))
          select.value = String(previous.id);
      }
      const tab = tabs[select.selectedIndex - 1];
      if (!tab) {
        status.textContent = tabs.length ? "" : getMessage("autoPreviewNoTabs");
        return;
      }
      const { body } = await sendInternalMessage(webExtensionApi.runtime, {
        type,
        body: { tabId: tab.id, pageUrl: tab.url },
      });
      if (current !== revision) return;
      if (!("preview" in body) || !body.preview) throw new Error();
      status.textContent = summary(body.preview);
      const reasons = reasonLabels();
      list.replaceChildren(...body.preview.rows.map((row) => renderRow(row, reasons)));
    } catch {
      if (current === revision) status.textContent = getMessage("autoPreviewUnavailable");
    }
  };
  panel.addEventListener("toggle", () => void update(true));
  refreshButton.addEventListener("click", () => void update(true));
  select.addEventListener("change", () => void update(false));
};
