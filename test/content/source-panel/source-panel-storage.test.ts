// @vitest-environment jsdom
import {
  SOURCE_PANEL_LAYOUT_STORAGE_KEY,
  SOURCE_PANEL_SORT_STORAGE_KEY,
} from "../../../src/shared/storage-keys.ts";

type StorageCallback = (stored: Record<string, unknown>) => void;

const mockCallbackStorageGet = (read: (key: string, callback: StorageCallback) => void): void => {
  vi.mocked(chrome.storage.local.get).mockImplementation(((
    key: string,
    callback: StorageCallback,
  ) => read(key, callback)) as never);
};

// The layout loads at module initialization. Import after installing storage,
// then reuse that instance when a case reopens the panel.
const loadPanel = async () => {
  const { getSourcePanelHostForTesting, toggleSourcePanel } =
    await import("../../../src/content/source-panel.ts");
  return () => {
    toggleSourcePanel(vi.fn(), { includeBackgrounds: false, live: false });
    const host = getSourcePanelHostForTesting()!;
    const shadow = host.shadowRoot!;
    const sort = shadow.querySelector<HTMLSelectElement>('select[aria-label="Sort sources"]')!;
    return { host, shadow, sort };
  };
};

describe("Page Sources panel callback storage", () => {
  afterEach(async () => {
    const { cleanupPanelHost, activePanelHost } =
      await import("../../../src/content/source-panel-host.ts");
    if (activePanelHost) {
      const host = activePanelHost;
      cleanupPanelHost(host);
      host.remove();
    }
    vi.mocked(chrome.storage.local.get).mockReset();
    vi.mocked(chrome.storage.local.set).mockReset();
    vi.resetModules();
  });

  test("loads normalized layout and sort values and persists changes", async () => {
    mockCallbackStorageGet((key, callback) => {
      callback(
        key === SOURCE_PANEL_LAYOUT_STORAGE_KEY
          ? {
              [key]: {
                placement: "floating",
                sideWidth: 444,
                dockHeight: Number.POSITIVE_INFINITY,
                floatingLeft: 22,
                floatingTop: "invalid",
                floatingWidth: 640,
                floatingHeight: 500,
              },
            }
          : { [key]: "name-asc" },
      );
    });
    const stored: Record<string, unknown> = {};
    vi.mocked(chrome.storage.local.set).mockImplementation(((
      values: Record<string, unknown>,
      callback: () => void,
    ) => {
      Object.assign(stored, values);
      callback();
    }) as never);
    const open = await loadPanel();
    const { host, shadow, sort } = open();
    expect(host.dataset.dock).toBe("floating");
    expect(host.style.getPropertyValue("--source-panel-side-size")).toBe("444px");
    expect(host.style.getPropertyValue("--source-panel-dock-size")).toBe("420px");
    expect(host.style.getPropertyValue("--source-panel-floating-top")).toBe("80px");
    expect(sort.value).toBe("name-asc");
    shadow.querySelector<HTMLButtonElement>('[data-placement="bottom"]')!.click();
    sort.value = "detected-asc";
    sort.dispatchEvent(new Event("change"));
    expect(stored[SOURCE_PANEL_LAYOUT_STORAGE_KEY]).toMatchObject({ placement: "bottom" });
    expect(stored[SOURCE_PANEL_SORT_STORAGE_KEY]).toBe("detected-asc");
    host.remove();
    mockCallbackStorageGet((_key, callback) => callback(stored));
    expect(open().sort.value).toBe("detected-asc");
  });

  test.each([null, { placement: "invalid" }])(
    "falls back from malformed stored layout %#",
    async (storedLayout) => {
      mockCallbackStorageGet((key, callback) =>
        callback({ [key]: key === SOURCE_PANEL_LAYOUT_STORAGE_KEY ? storedLayout : "invalid" }),
      );
      const open = await loadPanel();
      const { host, sort } = open();
      expect(host.dataset.dock).toBe("right");
      expect(sort.value).toBe("relevance");
    },
  );

  const delaySortRead = () => {
    const pending: StorageCallback[] = [];
    mockCallbackStorageGet((key, callback) => {
      if (key === SOURCE_PANEL_LAYOUT_STORAGE_KEY) callback({});
      else pending.push(callback);
    });
    return () => {
      const callback = pending.shift();
      if (!callback) throw new Error("Expected a pending sort read");
      callback({ [SOURCE_PANEL_SORT_STORAGE_KEY]: "name-asc" });
    };
  };

  test("keeps a user edit made before storage responds", async () => {
    const respond = delaySortRead();
    const open = await loadPanel();
    const { sort } = open();
    sort.value = "size-desc";
    sort.dispatchEvent(new Event("change"));
    respond();
    expect(sort.value).toBe("size-desc");
  });

  test("applies only the current panel's response after reopening", async () => {
    const respond = delaySortRead();
    const open = await loadPanel();
    const first = open();
    first.host.remove();
    const second = open();
    respond();
    expect(first.sort.value).toBe("relevance");
    expect(second.sort.value).toBe("relevance");
    respond();
    expect(second.sort.value).toBe("name-asc");
  });

  test("contains storage failures from an invalidated extension context", async () => {
    vi.mocked(chrome.storage.local.get).mockImplementation(() => {
      throw new Error("invalidated");
    });
    vi.mocked(chrome.storage.local.set).mockImplementation(() => {
      throw new Error("invalidated");
    });
    const open = await loadPanel();
    const { shadow, sort } = open();
    shadow.querySelector<HTMLButtonElement>('[data-placement="left"]')!.click();
    sort.value = "name-asc";
    sort.dispatchEvent(new Event("change"));
    expect(chrome.storage.local.set).toHaveBeenCalledTimes(2);
  });
});
