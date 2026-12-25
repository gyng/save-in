import { extensionSessionStorage } from "../../platform/storage-areas.ts";
import { webExtensionApi } from "../../platform/web-extension-api.ts";
import { isOptionsTarget, OPTIONS_TARGETS } from "../../shared/options-target.ts";
import type { OptionsTarget } from "../../shared/options-target.ts";
import { getSession, removeSession } from "../../shared/session-state.ts";
import { isStringKeyedRecord } from "../../shared/util.ts";
import { renderExternalDownloadRejections } from "../integrations/integration-panel.ts";
import { OPTIONS_TARGET_SESSION_KEY } from "../../shared/storage-keys.ts";

// Shown in place of a target that is hidden: rules open in either editor, and
// blocked extensions are listed only while some await a decision.
const STAND_INS: Partial<Record<OptionsTarget, string>> = {
  [OPTIONS_TARGETS.RULES]: "rules-mode-visual",
  [OPTIONS_TARGETS.EXTERNAL_REQUESTS]: "external-extension-id-draft",
};

const findTarget = (id: OptionsTarget): HTMLElement | null => {
  const target = document.getElementById(id);
  const hiddenBy = target?.closest("[hidden]");
  // The panel of an unselected tab is hidden too, but navigating selects it.
  const reachable = target && (!hiddenBy || hiddenBy.matches(".tab-panel"));
  return reachable ? target : document.getElementById(STAND_INS[id] ?? "");
};

// A destination nobody took in time must not move the user later.
const EXPIRES_AFTER_MS = 30_000;

const readTarget = (stored: unknown): OptionsTarget | null =>
  isStringKeyedRecord(stored) &&
  isOptionsTarget(stored.target) &&
  typeof stored.at === "number" &&
  Date.now() - stored.at < EXPIRES_AFTER_MS
    ? stored.target
    : null;

export const applyOptionsTarget = async (): Promise<void> => {
  const stored = (await getSession(extensionSessionStorage, OPTIONS_TARGET_SESSION_KEY))[
    OPTIONS_TARGET_SESSION_KEY
  ];
  if (stored === undefined) return;
  await removeSession(extensionSessionStorage, OPTIONS_TARGET_SESSION_KEY);
  const id = readTarget(stored);
  if (!id) return;
  // The request that was just blocked is newer than the list on the page.
  if (id === OPTIONS_TARGETS.EXTERNAL_REQUESTS) await renderExternalDownloadRejections();
  const target = findTarget(id);
  if (!target) return;
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  document.dispatchEvent(new CustomEvent("save-in:navigate-option", { detail: { target } }));
};

// Not document.hasFocus(): the address bar or DevTools may hold the focus.
const isCurrentTab = async (): Promise<boolean> => {
  const [own, [active]] = await Promise.all([
    webExtensionApi.tabs.getCurrent(),
    webExtensionApi.tabs.query({ active: true, lastFocusedWindow: true }),
  ]);
  return own?.id !== undefined && own.id === active?.id;
};

// The destination is stored just before the browser brings a page forward.
const SETTLE_MS = 300;

// Covers an options page that was already open when the notification was
// clicked. Others may be open too, so only the one the browser brings to the
// user may take the destination.
export const setupOptionsTarget = (): void => {
  webExtensionApi.storage.session?.onChanged.addListener((changes) => {
    if (changes[OPTIONS_TARGET_SESSION_KEY]?.newValue === undefined) return;
    setTimeout(() => {
      void isCurrentTab().then((current) => (current ? applyOptionsTarget() : undefined));
    }, SETTLE_MS);
  });
  window.addEventListener("focus", () => void applyOptionsTarget());
};
