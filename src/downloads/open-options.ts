import { extensionSessionStorage } from "../platform/storage-areas.ts";
import { webExtensionApi } from "../platform/web-extension-api.ts";
import type { OptionsTarget } from "../shared/options-target.ts";
import { removeSession, setSession } from "../shared/session-state.ts";
import { OPTIONS_TARGET_SESSION_KEY } from "../shared/storage-keys.ts";

// openOptionsPage takes no address and may focus a page that is already open,
// so the destination travels through session storage.
export const openOptionsAt = async (target: OptionsTarget): Promise<void> => {
  await setSession(extensionSessionStorage, {
    [OPTIONS_TARGET_SESSION_KEY]: { target, at: Date.now() },
  });
  try {
    await webExtensionApi.runtime.openOptionsPage();
  } catch (error) {
    await removeSession(extensionSessionStorage, OPTIONS_TARGET_SESSION_KEY);
    throw error;
  }
};
