import {
  DOWNLOAD_TYPES,
  options,
  Download,
  Notifier,
  makeShortcut,
  suggestShortcutFilename,
  sourceSidecarPath,
  setCurrentTab,
  Runtime,
  setupBrowserMocks,
  importMenus,
  type MenusFixture,
  type TestMenuListener,
} from "./listeners.fixture.ts";
import * as Log from "../../../src/background/log.ts";
import type { DownloadPipelineState } from "../../../src/downloads/download-types.ts";
import { parseRulesCollecting } from "../../../src/routing/rule-parser.ts";

describe("addDownloadListener", () => {
  let Menus: MenusFixture;
  let listener: TestMenuListener;

  beforeEach(async () => {
    vi.restoreAllMocks();
    setupBrowserMocks();
    Menus = await importMenus();
    Runtime.ready = Promise.resolve();
    delete Runtime.lastDownloadState;
    Menus.addDownloadListener();
    [listener] = vi.mocked(global.browser.contextMenus.onClicked.addListener).mock.calls[0]!;
  });

  test("registers the listener synchronously (MV3 requirement)", () => {
    expect(global.browser.contextMenus.onClicked.addListener).toHaveBeenCalledTimes(1);
  });

  test("opens the options page for the options item", async () => {
    await listener({ menuItemId: Menus.IDS.OPTIONS });
    expect(global.browser.runtime.openOptionsPage).toHaveBeenCalled();
    expect(Download.launchDownload).not.toHaveBeenCalled();
  });

  test("shows the default folder for show-default-folder", async () => {
    await listener({ menuItemId: Menus.IDS.SHOW_DEFAULT_FOLDER });
    expect(global.browser.downloads.showDefaultFolder).toHaveBeenCalled();
  });

  test("keeps the Page Sources toggle alive until its tab message completes", async () => {
    let finishSend!: () => void;
    const send = new Promise<void>((resolve) => {
      finishSend = resolve;
    });
    (global.browser.tabs as any).sendMessage = vi.fn(() => send);

    const pending = Promise.resolve(
      listener({ menuItemId: Menus.IDS.TOGGLE_SOURCE_PANEL }, { id: 17 }),
    );
    const settled = vi.fn();
    void pending.then(settled);
    await Promise.resolve();
    await Promise.resolve();
    const settledBeforeSend = settled.mock.calls.length > 0;

    finishSend();
    await pending;

    expect(settledBeforeSend).toBe(false);
    expect(global.browser.tabs.sendMessage).toHaveBeenCalledWith(17, {
      type: "TOGGLE_SOURCE_PANEL",
      body: { force: true },
    });
  });

  test("ignores a Page Sources toggle without a usable tab id", async () => {
    vi.mocked(global.browser.tabs.sendMessage).mockClear();
    await listener({ menuItemId: Menus.IDS.TOGGLE_SOURCE_PANEL }, {});
    expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test("ignores tabstrip menu items", async () => {
    await listener({ menuItemId: Menus.IDS.TABSTRIP.SELECTED_TAB });
    expect(Download.launchDownload).not.toHaveBeenCalled();
  });

  test("ignores stale path menu identifiers", async () => {
    await listener({
      menuItemId: "save-in-999",
      linkUrl: "https://example.com/stale.png",
      pageUrl: "https://example.com/",
    });
    expect(Download.launchDownload).not.toHaveBeenCalled();
  });

  test("a command or picker save names its image by the alt text it carries", async () => {
    options.filenamePatterns = parseRulesCollecting("alttext: forest\ninto: alt/:alttext:/").rules;
    global.browser.tabs.sendMessage = vi.fn(() => Promise.resolve(null));
    Menus.addPaths(["dir1"], ["image"]);

    await Menus.handleContextMenuClick(
      {
        menuItemId: "save-in-0",
        pageUrl: "https://example.com/",
        srcUrl: "https://example.com/a.png",
        mediaType: "image",
        altText: "Misty forest",
      },
      { id: 42, title: "Page" },
    );

    const state = vi.mocked(Download.launchDownload).mock.calls.at(-1)![0] as DownloadPipelineState;
    expect(state.info.altText).toBe("Misty forest");
    // The element was named by the caller, so no right-click record is read.
    expect(global.browser.tabs.sendMessage).not.toHaveBeenCalledWith(
      42,
      { type: "SAVE_IN_CONTEXT_IMAGE" },
      expect.anything(),
    );
  });

  test("a keyboard command saves into a folder the menu is not showing", async () => {
    // Nothing was rendered, so the menu itself could not resolve this id.
    await Menus.handleContextMenuClick(
      { menuItemId: "save-in-0", pageUrl: "https://example.com/" },
      { id: 42, title: "Page" },
      { parsedDir: "Inbox", comment: "c", menuIndex: "1", title: "Inbox", prompt: true },
    );

    const state = vi.mocked(Download.launchDownload).mock.calls.at(-1)![0] as DownloadPipelineState;
    expect(state.path.finalize()).toBe("Inbox");
    expect(state.info).toMatchObject({ comment: "c", menuIndex: "1", forcePrompt: true });
  });

  test("carries a destination Save As preference into the download plan", async () => {
    Menus.addPaths(["images // (dialog: true)"], ["image"]);

    await listener({
      menuItemId: "save-in-0",
      mediaType: "image",
      srcUrl: "https://example.com/cat.png",
      pageUrl: "https://example.com/",
    });

    expect(Download.launchDownload).toHaveBeenCalledWith(
      expect.objectContaining({ info: expect.objectContaining({ forcePrompt: true }) }),
    );
  });

  test("attaches a deferred source-link sidecar to a media download", async () => {
    options.saveSourceSidecar = true;
    Menus.addPaths(["images"], ["image"]);

    await listener({
      menuItemId: "save-in-0",
      mediaType: "image",
      srcUrl: "https://example.com/cat.png",
      pageUrl: "https://example.com/",
    });

    expect(Download.launchDownload).toHaveBeenCalledOnce();
    expect(Download.launchDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        scratch: expect.objectContaining({
          sourceSidecar: expect.objectContaining({
            pageUrl: "https://example.com/",
            sourceUrl: "https://example.com/cat.png",
          }),
        }),
        info: expect.objectContaining({
          context: DOWNLOAD_TYPES.MEDIA,
          sourceUrl: "https://example.com/cat.png",
        }),
      }),
    );
  });

  test("never writes a source sidecar for a private media save", async () => {
    options.saveSourceSidecar = true;
    Menus.addPaths(["images"], ["image"]);

    await listener(
      {
        menuItemId: "save-in-0",
        mediaType: "image",
        srcUrl: "https://example.com/private-cat.png",
        pageUrl: "https://private.example/gallery/",
      },
      { id: 8, title: "Private gallery", incognito: true },
    );

    expect(Download.launchDownload).toHaveBeenCalledOnce();
    expect(Download.launchDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        info: expect.objectContaining({ context: DOWNLOAD_TYPES.MEDIA }),
      }),
    );
  });

  test("does not prepare the source-link sidecar before the primary completes", async () => {
    options.saveSourceSidecar = true;
    Menus.addPaths(["images"], ["image"]);
    await expect(
      listener({
        menuItemId: "save-in-0",
        mediaType: "image",
        srcUrl: "https://example.com/cat.png",
        pageUrl: "https://example.com/",
      }),
    ).resolves.toBeUndefined();
    expect(vi.mocked(sourceSidecarPath)).not.toHaveBeenCalled();
  });

  test("waits for init (Runtime.ready) before handling a download click", async () => {
    let resolveReady!: (value?: unknown) => void;
    Runtime.ready = new Promise((res) => {
      resolveReady = res;
    });

    Menus.addPaths(["dir1"], ["link"]);
    const pending = listener({
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    await Promise.resolve();
    expect(Download.launchDownload).not.toHaveBeenCalled();

    resolveReady();
    await pending;
    expect(Download.launchDownload).toHaveBeenCalledTimes(1);
  });

  test("path click downloads and persists lastUsedPath", async () => {
    Menus.addPaths(["dir1"], ["link"]);

    await listener({
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    expect(Download.launchDownload).toHaveBeenCalledTimes(1);
    const state = Download.launchDownload.mock.calls[0]![0]!;
    expect(state.info.url).toBe("https://example.com/f.png");

    expect(global.browser.storage.local.set).toHaveBeenCalledWith({
      lastUsedPath: "dir1",
      lastUsedMeta: { comment: expect.anything(), menuIndex: expect.anything(), title: "dir1" },
    });
  });

  test.each([
    { recentDestinationCount: 0, rebuilds: false },
    { recentDestinationCount: 3, rebuilds: true },
  ])(
    "rebuilds menus after a save only when recent destinations are visible ($recentDestinationCount)",
    async ({ recentDestinationCount, rebuilds }) => {
      options.recentDestinationCount = recentDestinationCount;
      Menus.addPaths(["dir1"], ["link"]);

      await listener({
        menuItemId: "save-in-0",
        linkUrl: "https://example.com/f.png",
        pageUrl: "https://example.com/",
      });

      expect(global.browser.contextMenus.removeAll).toHaveBeenCalledTimes(rebuilds ? 1 : 0);
    },
  );

  test("does not rebuild menus when saving to the unchanged most-recent destination", async () => {
    options.recentDestinationCount = 3;
    options.paths = "dir1";
    Menus.addPaths(["dir1"], ["link"]);
    const click = {
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    };

    await listener(click);
    await listener(click);

    expect(global.browser.contextMenus.removeAll).toHaveBeenCalledTimes(1);
  });

  test("a private path click remembers Last used without publishing it", async () => {
    Menus.addPaths(["private/path"], ["link"]);

    await listener(
      {
        menuItemId: "save-in-0",
        linkUrl: "https://example.com/private.png",
        pageUrl: "https://example.com/",
        editable: false,
        modifiers: [],
      },
      {
        id: 8,
        index: 0,
        highlighted: false,
        active: true,
        pinned: false,
        incognito: true,
      },
    );

    expect(Menus.state.lastUsedPath).toBeNull();
    expect(Menus.state.privateLastUsedPath).toBe("private/path");
    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
    expect(global.browser.contextMenus.update).not.toHaveBeenCalled();

    await listener(
      {
        menuItemId: Menus.IDS.LAST_USED,
        linkUrl: "https://example.com/again.png",
        pageUrl: "https://example.com/",
      },
      {
        id: 8,
        index: 0,
        highlighted: false,
        active: true,
        pinned: false,
        incognito: true,
      },
    );

    expect(Download.launchDownload).toHaveBeenCalledTimes(2);
    expect(Download.launchDownload.mock.calls[1]![0]!.path.raw).toBe("private/path");
  });

  test("publishes private Last used and Recent locations only after opt-in", async () => {
    options.persistPrivateActivity = true;
    Menus.addPaths(["private/persisted"], ["link"]);

    await listener(
      {
        menuItemId: "save-in-0",
        linkUrl: "https://example.com/private.png",
        pageUrl: "https://example.com/",
      },
      {
        id: 8,
        index: 0,
        highlighted: false,
        active: true,
        pinned: false,
        incognito: true,
      },
    );

    expect(Menus.state.lastUsedPath).toBe("private/persisted");
    expect(Menus.state.privateLastUsedPath).toBeNull();
    expect(Menus.state.recentDestinations.map(({ path }) => path)).toEqual(["private/persisted"]);
    expect(global.browser.storage.local.set).toHaveBeenCalledWith(
      expect.objectContaining({ lastUsedPath: "private/persisted" }),
    );
    expect(global.browser.storage.local.set).toHaveBeenCalledWith({
      recentDestinations: [expect.objectContaining({ path: "private/persisted" })],
    });
  });

  test("private Last used state is unavailable to a regular click", async () => {
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);

    await listener({
      menuItemId: Menus.IDS.LAST_USED,
      linkUrl: "https://example.com/file.png",
      pageUrl: "https://example.com/",
    });

    expect(Download.launchDownload).not.toHaveBeenCalled();
  });

  test("enables a generic private Last used item when dynamic menus are unavailable", async () => {
    Reflect.deleteProperty(global.browser.contextMenus, "onShown");
    Reflect.deleteProperty(global.browser.contextMenus, "onHidden");
    Reflect.deleteProperty(global.browser.contextMenus, "refresh");
    Menus.addDownloadListener();
    const fallbackListener = vi
      .mocked(global.browser.contextMenus.onClicked.addListener)
      .mock.calls.at(-1)![0];
    Menus.addPaths(["private/path"], ["link"]);
    vi.mocked(global.browser.contextMenus.update).mockClear();

    await fallbackListener(
      {
        menuItemId: "save-in-0",
        linkUrl: "https://example.com/private.png",
        pageUrl: "https://example.com/",
        editable: false,
        modifiers: [],
      },
      {
        id: 8,
        index: 0,
        highlighted: false,
        active: true,
        pinned: false,
        incognito: true,
      },
    );

    expect(global.browser.contextMenus.update).toHaveBeenCalledWith(Menus.IDS.LAST_USED, {
      title: expect.any(String),
      enabled: true,
    });
    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
  });

  test("a private keyboard save with no Last used item still runs its tab action", async () => {
    Reflect.deleteProperty(global.browser.contextMenus, "onShown");
    Reflect.deleteProperty(global.browser.contextMenus, "onHidden");
    Reflect.deleteProperty(global.browser.contextMenus, "refresh");
    Menus.addDownloadListener();
    options.routeHideFolderChoices = true;
    vi.mocked(global.browser.contextMenus.update).mockClear();

    // A command names its folder itself; the menu built no Last used item.
    await Menus.handleContextMenuClick(
      { menuItemId: "save-in-0", pageUrl: "https://example.com/" },
      { id: 8, incognito: true, windowId: 3 },
      { parsedDir: "private/path", comment: "", menuIndex: "1", title: "private/path" },
    );

    expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
    expect(global.browser.storage.session.set).toHaveBeenCalled();
  });

  test("keeps a private-only Last used enabled across a static menu rebuild", async () => {
    Reflect.deleteProperty(global.browser.contextMenus, "onShown");
    Menus.addDownloadListener();
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);

    Menus.addLastUsed(["link"]);

    expect(global.browser.contextMenus.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: Menus.IDS.LAST_USED, enabled: true }),
    );
  });

  test("leaves a dynamic Last used rebuild to the shown context", async () => {
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);

    Menus.addLastUsed(["link"]);

    expect(global.browser.contextMenus.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: Menus.IDS.LAST_USED, enabled: false }),
    );
  });

  test("falls back when a dynamic menu event has no listener registrar", async () => {
    Object.defineProperty(global.browser.contextMenus, "onShown", {
      configurable: true,
      value: { addListener: null },
    });
    Menus.addDownloadListener();
    const fallbackListener = vi
      .mocked(global.browser.contextMenus.onClicked.addListener)
      .mock.calls.at(-1)![0];
    Menus.addPaths(["private/path"], ["link"]);
    vi.mocked(global.browser.contextMenus.update).mockClear();

    await fallbackListener(
      {
        menuItemId: "save-in-0",
        linkUrl: "https://example.com/private.png",
        pageUrl: "https://example.com/",
        editable: false,
        modifiers: [],
      },
      {
        id: 8,
        index: 0,
        highlighted: false,
        active: true,
        pinned: false,
        incognito: true,
      },
    );

    expect(global.browser.contextMenus.update).toHaveBeenCalledWith(Menus.IDS.LAST_USED, {
      title: expect.any(String),
      enabled: true,
    });
  });

  test("clears private Last used state after the final private window closes", async () => {
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls[0]![0];
    vi.mocked(global.browser.storage.session.remove).mockClear();
    delete Runtime.ready;

    await removed(7);

    expect(Menus.state.privateLastUsedPath).toBeNull();
    expect(global.browser.storage.session.remove).toHaveBeenCalledWith("siPrivateLastUsed");
  });

  test("disables a static private-only Last used after the final private window closes", async () => {
    Reflect.deleteProperty(global.browser.contextMenus, "onShown");
    Menus.addDownloadListener();
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls.at(-1)![0];
    vi.mocked(global.browser.contextMenus.update).mockClear();
    delete Runtime.ready;

    await removed(7);

    expect(global.browser.contextMenus.update).toHaveBeenCalledWith(Menus.IDS.LAST_USED, {
      title: expect.any(String),
      enabled: false,
    });
  });

  test("does not update a hidden static Last used when private browsing ends", async () => {
    options.routeHideFolderChoices = true;
    Reflect.deleteProperty(global.browser.contextMenus, "onShown");
    Menus.addDownloadListener();
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls.at(-1)![0];
    vi.mocked(global.browser.contextMenus.update).mockClear();
    delete Runtime.ready;

    await removed(7);

    expect(Menus.state.privateLastUsedPath).toBeNull();
    expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
  });

  test("leaves dynamic Last used to the shown context when private browsing ends", async () => {
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls[0]![0];
    vi.mocked(global.browser.contextMenus.update).mockClear();
    delete Runtime.ready;

    await removed(7);

    expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
  });

  test("skips window enumeration when no private Last used state exists", async () => {
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls[0]![0];

    await removed(7);

    expect(global.browser.windows.getAll).not.toHaveBeenCalled();
    expect(global.browser.storage.session.remove).not.toHaveBeenCalled();
  });

  test("does not recreate private Last used after its final window closes", async () => {
    let finishDownload!: (result: { status: "started"; downloadId: number }) => void;
    vi.mocked(Download.launchDownload).mockReturnValueOnce(
      new Promise((resolve) => {
        finishDownload = resolve;
      }),
    );
    Menus.addPaths(["private/path"], ["link"]);
    const saving = Promise.resolve(
      listener(
        {
          menuItemId: "save-in-0",
          linkUrl: "https://example.com/private.png",
          pageUrl: "https://example.com/",
        },
        { id: 8, windowId: 7, incognito: true },
      ),
    );
    await vi.waitFor(() => expect(Download.launchDownload).toHaveBeenCalledOnce());
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls[0]![0];

    await removed(7);
    finishDownload({ status: "started", downloadId: 1 });
    await saving;

    expect(Menus.state.privateLastUsedPath).toBeNull();
    expect(global.browser.storage.session.set).not.toHaveBeenCalled();
  });

  test("does not remember a private click whose window closes during cold start", async () => {
    let finishReady!: () => void;
    Runtime.ready = new Promise<void>((resolve) => {
      finishReady = resolve;
    });
    Menus.addPaths(["private/path"], ["link"]);
    const saving = Promise.resolve(
      listener(
        {
          menuItemId: "save-in-0",
          linkUrl: "https://example.com/private.png",
          pageUrl: "https://example.com/",
        },
        { id: 8, windowId: 7, incognito: true },
      ),
    );
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls[0]![0];
    const closing = removed(7);

    finishReady();
    await Promise.all([saving, closing]);

    expect(Download.launchDownload).toHaveBeenCalledOnce();
    expect(Menus.state.privateLastUsedPath).toBeNull();
    expect(global.browser.storage.session.set).not.toHaveBeenCalled();
  });

  test("keeps a completing private save when another private window remains", async () => {
    let finishDownload!: (result: { status: "started"; downloadId: number }) => void;
    vi.mocked(Download.launchDownload).mockReturnValueOnce(
      new Promise((resolve) => {
        finishDownload = resolve;
      }),
    );
    Menus.addPaths(["private/path"], ["link"]);
    const saving = Promise.resolve(
      listener(
        {
          menuItemId: "save-in-0",
          linkUrl: "https://example.com/private.png",
          pageUrl: "https://example.com/",
        },
        { id: 8, windowId: 8, incognito: true },
      ),
    );
    await vi.waitFor(() => expect(Download.launchDownload).toHaveBeenCalledOnce());
    vi.mocked(global.browser.windows.getAll).mockResolvedValue([
      { id: 9, incognito: true } as browser.windows.Window,
    ]);
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls[0]![0];

    await removed(7);
    finishDownload({ status: "started", downloadId: 1 });
    await saving;

    expect(Menus.state.privateLastUsedPath).toBe("private/path");
    expect(global.browser.storage.session.set).toHaveBeenCalledOnce();
  });

  test("keeps private Last used state while another private window is open", async () => {
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
    vi.mocked(global.browser.windows.getAll).mockResolvedValueOnce([
      { id: 9, incognito: true } as browser.windows.Window,
    ]);
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls[0]![0];
    vi.mocked(global.browser.storage.session.remove).mockClear();

    await removed(7);

    expect(Menus.state.privateLastUsedPath).toBe("private/path");
    expect(global.browser.storage.session.remove).not.toHaveBeenCalled();
  });

  test("recovers private cleanup serialization after a window query fails", async () => {
    await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
    vi.mocked(global.browser.windows.getAll)
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce([]);
    const removed = vi.mocked(global.browser.windows.onRemoved.addListener).mock.calls[0]![0];

    await removed(7);
    await removed(8);

    expect(Menus.state.privateLastUsedPath).toBeNull();
    expect(global.browser.storage.session.remove).toHaveBeenCalledWith("siPrivateLastUsed");
  });

  test("keeps the event handler alive until last-used persistence completes", async () => {
    let finishWrite!: () => void;
    vi.mocked(global.browser.storage.local.set).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishWrite = resolve;
      }) as any,
    );
    Menus.addPaths(["dir1"], ["link"]);
    let handled = false;

    const pending = (
      listener({
        menuItemId: "save-in-0",
        linkUrl: "https://example.com/f.png",
        pageUrl: "https://example.com/",
      }) as unknown as Promise<void>
    ).then(() => {
      handled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(handled).toBe(false);

    finishWrite();
    await pending;
    expect(handled).toBe(true);
  });

  test("uses the clicked tab for page title, not the stale global (#172/#188)", async () => {
    // The global can point at another window's tab (or be mutated later)
    setCurrentTab({ id: 99, title: "Some Other Tab" });

    Menus.addPaths(["dir1"], ["link"]);
    await listener(
      {
        menuItemId: "save-in-0",
        linkUrl: "https://example.com/f.png",
        pageUrl: "https://example.com/",
      },
      { id: 5, title: "Clicked Tab" },
    );

    const state = Download.launchDownload.mock.calls[0]![0]!;
    expect(state.info.currentTab.title).toBe("Clicked Tab");
  });

  test("falls back to the tracked tab when the event has no tab", async () => {
    setCurrentTab({ id: 99, title: "Tracked Tab" });

    Menus.addPaths(["dir1"], ["link"]);
    await listener({
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    const state = Download.launchDownload.mock.calls[0]![0]!;
    expect(state.info.currentTab.title).toBe("Tracked Tab");
  });

  test("last-used click survives a missing lastDownloadState (SW restart)", async () => {
    Menus.addPaths(["dir1"], ["link"]);
    await listener({
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    // Runtime.lastDownloadState is gone after a service worker restart
    await expect(
      listener({
        menuItemId: Menus.IDS.LAST_USED,
        linkUrl: "https://example.com/g.png",
        pageUrl: "https://example.com/",
      }),
    ).resolves.not.toThrow();

    expect(Download.launchDownload).toHaveBeenCalledTimes(2);
  });

  const lastState = () => vi.mocked(Download.launchDownload).mock.calls.at(-1)![0];

  const mediaClick = {
    menuItemId: "save-in-0",
    mediaType: "image",
    srcUrl: "https://example.com/i.png",
    linkUrl: "https://example.com/gallery.html",
    pageUrl: "https://example.com/page",
    frameUrl: "https://example.com/frame",
  };

  test("preserves context-menu fields used by media and frame matchers", async () => {
    Menus.addPaths(["dir1"], ["image"]);

    await listener(mediaClick, { id: 5, title: "Gallery" });

    expect(lastState().info).toMatchObject({
      mediaType: "image",
      frameUrl: "https://example.com/frame",
      sourceUrl: "https://example.com/i.png",
    });
  });

  test("handles a click when init already completed (no pending Runtime.ready)", async () => {
    delete Runtime.ready;

    Menus.addPaths(["dir1"], ["link"]);
    await listener({
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    expect(Download.launchDownload).toHaveBeenCalledTimes(1);
  });

  test("ignores clicks on ids without a path mapping (separators)", async () => {
    Menus.addPaths(["dir1"], ["link"]);
    await listener({ menuItemId: "separator-0", pageUrl: "https://example.com/" });
    expect(Download.launchDownload).not.toHaveBeenCalled();
  });

  test("turns selection targets into object URLs before delegating", async () => {
    Menus.addPaths(["dir1"], ["selection"]);
    await listener(
      {
        menuItemId: "save-in-0",
        selectionText: "hello world",
        pageUrl: "https://example.com/",
      },
      { id: 5, title: "Page Title" },
    );

    expect(Download.makeObjectUrl).toHaveBeenCalledWith("hello world");
    expect(lastState().info).toMatchObject({
      url: "data:text/plain;base64,eA==",
      context: DOWNLOAD_TYPES.SELECTION,
      suggestedFilename: "Page Title.selection.txt",
    });
  });

  test("reports an invalid prefer-links filter without blocking media saves", async () => {
    options.preferLinksFilterEnabled = true;
    options.preferLinksFilter = "[";
    Menus.addPaths(["dir1"], ["image"]);

    await listener(mediaClick);

    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "Translated<notificationBadPreferLinksPattern>",
      expect.stringContaining("Invalid regular expression"),
      undefined,
      "prefer-links-pattern-error",
      { privateContext: false },
    );
    expect(lastState().info).toMatchObject({
      url: "https://example.com/i.png",
      context: DOWNLOAD_TYPES.MEDIA,
    });
  });

  test("reports a preferred link and normalizes optional context-menu metadata", async () => {
    options.preferLinks = true;
    options.notifyOnLinkPreferred = true;
    Menus.addPaths(["dir1"], ["image"]);

    await listener({
      ...mediaClick,
      linkText: "Gallery link",
      modifiers: ["Shift", 7, "Ctrl"],
    });

    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "Translated<notificationLinkPreferred>",
      "https://example.com/gallery.html",
      undefined,
      "link-preferred",
      { privateContext: false },
    );
    expect(lastState().info).toMatchObject({
      linkText: "Gallery link",
      modifiers: ["Shift", "Ctrl"],
    });
  });

  test("does not put a private preferred-link URL in the notification", async () => {
    options.preferLinks = true;
    options.notifyOnLinkPreferred = true;
    Menus.addPaths(["dir1"], ["image"]);

    await listener(mediaClick, { id: 7, incognito: true });

    expect(Notifier.createExtensionNotification).toHaveBeenCalledWith(
      "Translated<notificationLinkPreferred>",
      "Translated<notificationPrivateLinkPreferredMessage>",
      undefined,
      "link-preferred",
      { privateContext: true },
    );
  });

  // #237: the browser reports a page context for an unloaded or overlaid image.
  describe("page context over an image (#237)", () => {
    const pageClick = { menuItemId: "save-in-0", frameId: 0, pageUrl: "https://example.com/art" };
    const tab = { id: 42, title: "Artwork page" };

    test("saves the image under the pointer instead of the page", async () => {
      global.browser.tabs.sendMessage = vi.fn(() =>
        Promise.resolve({ src: "https://img.example.com/art.png" }),
      );
      Menus.addPaths(["dir1"], ["page"]);

      await listener(pageClick, tab);

      expect(global.browser.tabs.sendMessage).toHaveBeenCalledWith(
        42,
        { type: "SAVE_IN_CONTEXT_IMAGE" },
        { frameId: 0 },
      );
      expect(lastState().info).toMatchObject({
        context: DOWNLOAD_TYPES.MEDIA,
        url: "https://img.example.com/art.png",
        sourceUrl: "https://img.example.com/art.png",
        mediaType: "image",
        pageUrl: "https://example.com/art",
      });
      expect(lastState().info.suggestedFilename).toBeNull();
    });

    test.each([
      ["no image is under the pointer", () => Promise.resolve(null)],
      ["the answer is not a fetchable image", () => Promise.resolve({ src: "blob:x" })],
      ["the page has no content script", () => Promise.reject(new Error("no receiver"))],
      [
        "the tab cannot be messaged at all",
        () => {
          throw new Error("tab closed");
        },
      ],
    ])("still saves the page when %s", async (_label, answer) => {
      global.browser.tabs.sendMessage = vi.fn(answer);
      Menus.addPaths(["dir1"], ["page"]);

      await listener(pageClick, tab);

      expect(lastState().info).toMatchObject({
        context: DOWNLOAD_TYPES.PAGE,
        url: "https://example.com/art",
      });
    });

    test("still saves the page when the content script never answers", async () => {
      vi.useFakeTimers();
      try {
        global.browser.tabs.sendMessage = vi.fn(() => new Promise(() => {}));
        Menus.addPaths(["dir1"], ["page"]);

        const click = listener(pageClick, tab);
        await vi.advanceTimersByTimeAsync(500);
        await click;

        expect(lastState().info.context).toBe(DOWNLOAD_TYPES.PAGE);
      } finally {
        vi.useRealTimers();
      }
    });

    test.each([
      ["a click inside a frame", { ...pageClick, frameId: 3 }, tab],
      [
        "a save that carries no frame",
        { menuItemId: "save-in-0", pageUrl: pageClick.pageUrl },
        tab,
      ],
      ["a click with no usable tab", pageClick, { title: "Artwork page" }],
    ])("does not ask the page for %s", async (_label, click, clickTab) => {
      global.browser.tabs.sendMessage = vi.fn(() =>
        Promise.resolve({ src: "https://img.example.com/art.png" }),
      );
      Menus.addPaths(["dir1"], ["page"]);

      await listener(click, clickTab);

      expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
      expect(lastState().info.context).toBe(DOWNLOAD_TYPES.PAGE);
    });

    test("does not ask the page when the browser already found a link", async () => {
      global.browser.tabs.sendMessage = vi.fn(() => Promise.resolve(null));
      Menus.addPaths(["dir1"], ["link"]);

      await listener({ ...pageClick, linkUrl: "https://example.com/file.zip" }, tab);

      expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
    });
  });

  test("reads exact-frame link attributes only when a link save is chosen", async () => {
    options.filenamePatterns = [[{ name: "linktitle", value: /full/ }]];
    global.browser.tabs.sendMessage = vi.fn(() =>
      Promise.resolve({
        href: "https://example.com/gallery.html",
        title: "Full size",
        download: "original.jpg",
      }),
    );
    Menus.addPaths(["dir1"], ["link"]);

    await listener(
      {
        menuItemId: "save-in-0",
        frameId: 7,
        linkUrl: "https://example.com/gallery.html",
        pageUrl: "https://example.com/",
      },
      { id: 42, title: "Gallery" },
    );

    expect(global.browser.tabs.sendMessage).toHaveBeenCalledWith(
      42,
      {
        type: "SAVE_IN_CONTEXT_LINK_METADATA",
        body: { linkUrl: "https://example.com/gallery.html" },
      },
      { frameId: 7 },
    );
    expect(lastState().info).toMatchObject({
      linkTitle: "Full size",
      linkDownload: "original.jpg",
    });
  });

  test("reads link attributes when only an output variable consumes them", async () => {
    options.paths = "archive/:linktitle:";
    global.browser.tabs.sendMessage = vi.fn(() =>
      Promise.resolve({
        href: "https://example.com/file",
        title: "Full size",
        download: "original.jpg",
      }),
    );
    Menus.addPaths(["archive/:linktitle:"], ["link"]);

    await listener({ menuItemId: "save-in-0", linkUrl: "https://example.com/file" }, { id: 42 });

    expect(global.browser.tabs.sendMessage).toHaveBeenCalledOnce();
    expect(lastState().info.linkTitle).toBe("Full size");

    options.paths = "archive";
    const outputRules = [
      [{ name: "capturegroups", value: "linkdownload" }],
      [{ name: "into", value: "routed/:linktitle:/" }],
      [{ name: "fetch", value: "https://example.com/:linkdownload:" }],
      [
        {
          name: "rename",
          value: "file -> :linkdownload:",
          find: /file/,
          replacement: ":linkdownload:",
        },
      ],
    ];
    for (const rule of outputRules) {
      options.filenamePatterns = [rule];
      await listener(
        { menuItemId: Menus.IDS.ROUTE_EXCLUSIVE, linkUrl: "https://example.com/file" },
        { id: 42 },
      );
    }

    expect(global.browser.tabs.sendMessage).toHaveBeenCalledTimes(1 + outputRules.length);
    expect(lastState().info.linkDownload).toBe("original.jpg");
  });

  test("contains unavailable, stale, and slow link metadata lookups", async () => {
    options.filenamePatterns = [[{ name: "linktitle", value: /.*/ }]];
    global.browser.tabs.sendMessage = vi.fn(() => {
      throw new Error("restricted page");
    });
    await listener(
      { menuItemId: Menus.IDS.ROUTE_EXCLUSIVE, linkUrl: "https://example.com/restricted" },
      { id: 42 },
    );
    expect(lastState().info.linkTitle).toBeUndefined();
    expect(Download.launchDownload).toHaveBeenCalledTimes(1);

    options.filenamePatterns = [[{ name: "linkdownload", value: /.*/ }]];
    global.browser.tabs.sendMessage = vi.fn(() =>
      Promise.resolve({ href: "https://example.com/old", title: "Stale" }),
    );
    await listener(
      { menuItemId: Menus.IDS.ROUTE_EXCLUSIVE, linkUrl: "https://example.com/current" },
      { id: 42 },
    );
    expect(lastState().info.linkTitle).toBeUndefined();
    expect(Download.launchDownload).toHaveBeenCalledTimes(2);

    options.filenamePatterns = [[{ name: "capture", value: "linktitle" }]];
    vi.useFakeTimers();
    global.browser.tabs.sendMessage = vi.fn(() => new Promise(() => {}));
    const pending = listener(
      { menuItemId: Menus.IDS.ROUTE_EXCLUSIVE, linkUrl: "https://example.com/slow" },
      { id: 42 },
    );
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(Download.launchDownload).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  test("skips link metadata messaging without a bounded link and tab", async () => {
    options.paths = "archive/:linktitle:";
    Menus.addPaths(["dir1"], ["link"]);
    await listener({ menuItemId: "save-in-0", linkUrl: "https://example.com/no-tab" });
    await listener({ menuItemId: "save-in-0", linkUrl: "x".repeat(8_193) }, { id: 42 });
    expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test("does no content-frame work when routing does not use link metadata", async () => {
    options.filenamePatterns = "";
    Menus.addPaths(["dir1"], ["link"]);
    await listener({ menuItemId: "save-in-0", linkUrl: "https://example.com/file" }, { id: 42 });
    expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test("ignores unrelated parsed routing syntax for link metadata", async () => {
    options.paths = "archive/linktitle-assets";
    options.filenamePatterns = [
      [
        { name: "capture", value: "filename" },
        { name: "sourceurl", value: /example/ },
        { name: "css", value: "a.linkdownload" },
        {
          name: "rename",
          value: "linktitle -> plain-name",
          find: /linktitle/,
          replacement: "plain-name",
        },
      ],
    ];
    await listener(
      { menuItemId: Menus.IDS.ROUTE_EXCLUSIVE, linkUrl: "https://example.com/file" },
      { id: 42 },
    );
    expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
  });

  describe("page text for pagetext: rules", () => {
    const pageUrl = "https://photos.example/post/1";
    const imageClick = {
      menuItemId: "save-in-0",
      frameId: 0,
      mediaType: "image",
      srcUrl: "https://img.example.com/art.png",
      pageUrl,
    };
    const tab = { id: 42, title: "Post" };
    const useRules = (source: string) => {
      options.filenamePatterns = parseRulesCollecting(source).rules;
    };
    const answer = (value: unknown) => {
      global.browser.tabs.sendMessage = vi.fn(() => Promise.resolve(value));
    };
    const AUTHOR_RULE =
      "pagedomain: ^photos\\.example$\npagetext: header .author\ninto: authors/:pagetext:/";

    test("asks the top-level page for the selectors of rules that apply to it", async () => {
      useRules(
        `${AUTHOR_RULE}\n\npagedomain: ^elsewhere\\.test$\npagetext: .other\ninto: other/:pagetext:/`,
      );
      answer([["header .author", "example author"]]);
      Menus.addPaths(["dir1"], ["image"]);

      // A click inside a frame still asks the top-level document.
      await listener({ ...imageClick, frameId: 5 }, tab);

      expect(global.browser.tabs.sendMessage).toHaveBeenCalledOnce();
      expect(global.browser.tabs.sendMessage).toHaveBeenCalledWith(
        42,
        { type: "SAVE_IN_PAGE_TEXT", body: { selectors: ["header .author"] } },
        { frameId: 0 },
      );
      expect(lastState().info.capturedPageText).toEqual([["header .author", "example author"]]);
    });

    test("keeps only bounded answers for the selectors it asked about", async () => {
      useRules(AUTHOR_RULE);
      Menus.addPaths(["dir1"], ["image"]);

      answer([
        ["header .author", "example author"],
        [".unasked", "other"],
      ]);
      await listener(imageClick, tab);
      expect(lastState().info.capturedPageText).toEqual([["header .author", "example author"]]);

      for (const malformed of [
        [["header .author", "x".repeat(513)]],
        [["header .author", " padded "]],
        { "header .author": "example author" },
        "example author",
        null,
      ]) {
        answer(malformed);
        await listener({ ...imageClick, menuItemId: Menus.IDS.ROUTE_EXCLUSIVE }, tab);
        expect(lastState().info).not.toHaveProperty("capturedPageText");
      }
    });

    test.each([
      ["no rule captures page text", "pageurl: .\ninto: plain/:filename:", imageClick, tab],
      [
        "the only capturing rule is for another page",
        AUTHOR_RULE,
        { ...imageClick, pageUrl: "https://elsewhere.test/" },
        tab,
      ],
      [
        "the click names no page",
        AUTHOR_RULE,
        { menuItemId: "save-in-0", mediaType: "image", srcUrl: imageClick.srcUrl },
        tab,
      ],
      ["the click has no usable tab", AUTHOR_RULE, imageClick, { title: "Post" }],
    ])("does not ask the page when %s", async (_label, source, click, clickTab) => {
      useRules(source);
      answer([["header .author", "example author"]]);
      Menus.addPaths(["dir1"], ["image"]);

      await listener(click, clickTab);

      expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
      expect(lastState().info).not.toHaveProperty("capturedPageText");
    });

    test("does not ask when rules are not parsed yet", async () => {
      options.filenamePatterns = "pagetext: header .author\ninto: x/:pagetext:";
      answer([["header .author", "example author"]]);
      Menus.addPaths(["dir1"], ["image"]);

      await listener(imageClick, tab);

      expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
    });

    test("saves without page text when the page cannot or does not answer", async () => {
      useRules(AUTHOR_RULE);
      Menus.addPaths(["dir1"], ["image"]);

      global.browser.tabs.sendMessage = vi.fn(() => {
        throw new Error("restricted page");
      });
      await listener(imageClick, tab);
      expect(Download.launchDownload).toHaveBeenCalledTimes(1);
      expect(lastState().info).not.toHaveProperty("capturedPageText");

      vi.useFakeTimers();
      try {
        global.browser.tabs.sendMessage = vi.fn(() => new Promise(() => {}));
        const pending = listener({ ...imageClick, menuItemId: Menus.IDS.ROUTE_EXCLUSIVE }, tab);
        await vi.advanceTimersByTimeAsync(500);
        await pending;
      } finally {
        vi.useRealTimers();
      }
      expect(Download.launchDownload).toHaveBeenCalledTimes(2);
      expect(lastState().info).not.toHaveProperty("capturedPageText");
    });

    test("a keyboard Quick save asks for the active tab's page text", async () => {
      useRules(AUTHOR_RULE);
      options.quickSaveEnabled = true;
      answer([["header .author", "example author"]]);
      (global.browser.tabs as any).query = vi.fn(() => Promise.resolve([{ id: 42, url: pageUrl }]));

      await Menus.quickSaveActiveTab();

      expect(global.browser.tabs.sendMessage).toHaveBeenCalledWith(
        42,
        { type: "SAVE_IN_PAGE_TEXT", body: { selectors: ["header .author"] } },
        { frameId: 0 },
      );
      expect(lastState().info.capturedPageText).toEqual([["header .author", "example author"]]);
    });
  });

  describe("image alt text", () => {
    const imageClick = {
      menuItemId: "save-in-0",
      frameId: 0,
      mediaType: "image",
      srcUrl: "https://img.example.com/art.png",
      pageUrl: "https://example.com/art",
    };
    const tab = { id: 42, title: "Artwork page" };
    const answer = (value: unknown) => {
      global.browser.tabs.sendMessage = vi.fn(() => Promise.resolve(value));
    };

    test("reads the right-clicked image's alt text only when routing uses it", async () => {
      answer({ src: "https://img.example.com/art.png", alt: "Sunset over the harbor" });
      Menus.addPaths(["dir1"], ["image"]);

      await listener(imageClick, tab);
      expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
      expect(lastState().info.altText).toBeUndefined();

      const consumers = [
        [{ name: "alttext", value: /sunset/i }],
        [{ name: "capture", value: "alttext" }],
        [{ name: "into", value: "art/:alttext:" }],
        [
          {
            name: "rename",
            value: "^ -> :alttext:-",
            find: /^/,
            replacement: ":alttext:-",
          },
        ],
      ];
      for (const rule of consumers) {
        options.filenamePatterns = [rule];
        // The first save rebuilt the menu, so later clicks use a fixed item.
        await listener({ ...imageClick, menuItemId: Menus.IDS.ROUTE_EXCLUSIVE }, tab);
        expect(lastState().info.altText).toBe("Sunset over the harbor");
      }
      expect(global.browser.tabs.sendMessage).toHaveBeenCalledTimes(consumers.length);
      expect(global.browser.tabs.sendMessage).toHaveBeenLastCalledWith(
        42,
        { type: "SAVE_IN_CONTEXT_IMAGE" },
        { frameId: 0 },
      );
    });

    test("reads it for a menu folder or stored destination that names files by it", async () => {
      answer({ src: "https://img.example.com/art.png", alt: "Sunset" });
      options.paths = "art/:alttext:";
      Menus.addPaths(["art/:alttext:"], ["image"]);
      await listener(imageClick, tab);
      expect(lastState().info.altText).toBe("Sunset");

      options.paths = "art";
      Menus.setLastUsed("archive/:alttext:", {});
      await listener({ ...imageClick, menuItemId: Menus.IDS.LAST_USED }, tab);
      expect(global.browser.tabs.sendMessage).toHaveBeenCalledTimes(2);
      expect(lastState().info.altText).toBe("Sunset");
    });

    test.each([
      [
        "a different image was recorded",
        { src: "https://img.example.com/other.png", alt: "Other" },
      ],
      ["the image has no alt text", { src: "https://img.example.com/art.png" }],
      ["the page recorded nothing", null],
    ])("leaves the alt text empty when %s", async (_label, value) => {
      answer(value);
      options.filenamePatterns = [[{ name: "alttext", value: /.*/ }]];
      Menus.addPaths(["dir1"], ["image"]);

      await listener(imageClick, tab);

      expect(lastState().info.altText).toBeUndefined();
      expect(lastState().info.url).toBe("https://img.example.com/art.png");
    });

    test("does not ask for a non-image save or a click inside a frame", async () => {
      answer({ src: "https://img.example.com/art.png", alt: "Sunset" });
      options.filenamePatterns = [[{ name: "alttext", value: /.*/ }]];
      Menus.addPaths(["dir1"], ["image", "video", "link"]);

      await listener({ ...imageClick, mediaType: "video" }, tab);
      await listener({ menuItemId: "save-in-0", linkUrl: "https://example.com/file" }, tab);
      await listener({ ...imageClick, frameId: 3 }, tab);

      expect(global.browser.tabs.sendMessage).not.toHaveBeenCalled();
      expect(lastState().info.altText).toBeUndefined();
    });

    test("reuses the recovered image's alt text without asking the page twice (#237)", async () => {
      answer({ src: "https://img.example.com/art.png", alt: "Sunset" });
      options.filenamePatterns = [[{ name: "alttext", value: /.*/ }]];
      Menus.addPaths(["dir1"], ["page"]);

      await listener({ menuItemId: "save-in-0", frameId: 0, pageUrl: imageClick.pageUrl }, tab);

      expect(global.browser.tabs.sendMessage).toHaveBeenCalledOnce();
      expect(lastState().info).toMatchObject({
        context: DOWNLOAD_TYPES.MEDIA,
        url: "https://img.example.com/art.png",
        altText: "Sunset",
      });
    });
  });

  test("contains a media menu event whose source URL disappeared", async () => {
    Menus.addPaths(["dir1"], ["image"]);
    await listener({ menuItemId: "save-in-0", mediaType: "image" });
    expect(Download.launchDownload).not.toHaveBeenCalled();
  });

  test("bails out when the click has nothing downloadable", async () => {
    options.selection = false;
    options.page = false;

    Menus.addPaths(["dir1"], ["page"]);
    await listener({ menuItemId: "save-in-0", pageUrl: "https://example.com/" });

    expect(Download.launchDownload).not.toHaveBeenCalled();
  });

  test("closeTabOnSave removes the tab only after the browser accepts a page save", async () => {
    options.closeTabOnSave = true;
    (global.browser as any).tabs = { remove: vi.fn() };

    Menus.addPaths(["dir1"], ["page"]);
    await listener(
      { menuItemId: "save-in-0", pageUrl: "https://example.com/" },
      { id: 42, title: "Title" },
    );

    expect(global.browser.tabs.remove).toHaveBeenCalledWith(42);
  });

  test("closeTabOnSave does not close unrelated content after source navigation", async () => {
    options.closeTabOnSave = true;
    (global.browser as any).tabs = {
      get: vi.fn(() => Promise.resolve({ id: 42, url: "https://example.com/replaced" })),
      remove: vi.fn(),
    };

    Menus.addPaths(["dir1"], ["page"]);
    await listener(
      { menuItemId: "save-in-0", pageUrl: "https://example.com/original" },
      { id: 42, title: "Title", url: "https://example.com/original" },
    );

    expect(global.browser.tabs.get).toHaveBeenCalledWith(42);
    expect(global.browser.tabs.remove).not.toHaveBeenCalled();
  });

  test("a page-save tab-close race does not reject the menu handler", async () => {
    options.closeTabOnSave = true;
    (global.browser as any).tabs = {
      remove: vi.fn(() => Promise.reject(new Error("tab already closed"))),
    };
    Menus.addPaths(["dir1"], ["page"]);

    await expect(
      listener(
        { menuItemId: "save-in-0", pageUrl: "https://example.com/" },
        { id: 42, title: "Title" },
      ),
    ).resolves.toBeUndefined();
  });

  test("closeTabOnSave keeps the tab when a page save fails", async () => {
    options.closeTabOnSave = true;
    (global.browser as any).tabs = { remove: vi.fn() };
    vi.mocked(Download.launchDownload).mockResolvedValueOnce({ status: "failed" });
    Menus.addPaths(["dir1"], ["page"]);

    await listener(
      { menuItemId: "save-in-0", pageUrl: "https://example.com/" },
      { id: 42, title: "Title" },
    );

    expect(global.browser.tabs.remove).not.toHaveBeenCalled();
  });

  test("a failed save does not replace the last-used location", async () => {
    vi.mocked(Download.launchDownload).mockResolvedValueOnce({ status: "failed" });
    Menus.addPaths(["dir1"], ["link"]);

    await listener({
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    expect(Menus.state.lastUsedPath).toBeNull();
    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
    expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
  });

  test("a late route rejection suppresses location history and tab actions", async () => {
    (global.browser as any).tabs = { remove: vi.fn(), update: vi.fn() };
    vi.mocked(Download.launchDownload).mockImplementationOnce(
      async (state: DownloadPipelineState) => {
        state.scratch.routeTabAction = "close";
        state.scratch.deferredRouteRequirement = true;
        return { status: "started", downloadId: 1 };
      },
    );
    Menus.addPaths(["dir1 // (tab: return)"], ["page"]);

    await listener(
      { menuItemId: "save-in-0", pageUrl: "https://example.com/" },
      { id: 42, title: "Title" },
    );

    expect(Menus.state.lastUsedPath).toBeNull();
    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
    expect(global.browser.tabs.remove).not.toHaveBeenCalled();
    expect(global.browser.tabs.update).not.toHaveBeenCalled();
  });

  test("does not close the tab for a non-page save even with closeTabOnSave", async () => {
    vi.useFakeTimers();
    try {
      options.closeTabOnSave = true;
      (global.browser as any).tabs = { remove: vi.fn() };

      Menus.addPaths(["dir1"], ["link"]);
      await listener(
        {
          menuItemId: "save-in-0",
          linkUrl: "https://example.com/f.png",
          pageUrl: "https://example.com/",
        },
        { id: 42, title: "Title" },
      );

      await vi.advanceTimersByTimeAsync(1000);
      expect(global.browser.tabs.remove).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("route-exclusive clicks download into the routing root", async () => {
    await listener({
      menuItemId: Menus.IDS.ROUTE_EXCLUSIVE,
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    expect(lastState().path.raw).toBe(".");
    expect(lastState().info.url).toBe("https://example.com/f.png");
    // Route-exclusive clicks do not update the last used path
    expect(global.browser.storage.local.set).not.toHaveBeenCalled();
  });

  // Hiding the folder choices is a menu-shape setting; whether an unmatched
  // file is saved belongs to routeSkipUnmatched, which download-plan already
  // reads for every save path. Forcing needRouteMatch here made the routing
  // options unable to answer for the one menu item this mode offers.
  test("route-exclusive clicks leave the no-match decision to the routing options", async () => {
    options.routeSkipUnmatched = false;

    await listener({
      menuItemId: Menus.IDS.ROUTE_EXCLUSIVE,
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    expect(lastState().needRouteMatch).toBeFalsy();
  });

  test("last-used clicks reuse the previous path, comment and menu index", async () => {
    Menus.addPaths(["dir1 // route-comment"], ["link"]);
    await listener({
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    });

    // A restart-survivor fixture: only the fields the handler reads are set,
    // so cast past the full DownloadState shape.
    Runtime.lastDownloadState = { info: { comment: "0route_comment", menuIndex: "1" } } as any;

    await listener({
      menuItemId: Menus.IDS.LAST_USED,
      linkUrl: "https://example.com/g.png",
      pageUrl: "https://example.com/",
    });

    expect(lastState().path.raw).toBe("dir1");
    expect(lastState().info.comment).toBe("0route_comment");
    expect(lastState().info.menuIndex).toBe("1");
  });

  test("last-used metadata stays paired with its path after an unrelated download", async () => {
    Menus.setLastUsed("kept/path", { comment: "kept-comment", menuIndex: "2.1" });
    Runtime.lastDownloadState = {
      path: {},
      scratch: {},
      info: { comment: "unrelated-comment", menuIndex: "9" },
    } as any;

    await listener({
      menuItemId: Menus.IDS.LAST_USED,
      linkUrl: "https://example.com/file.png",
      pageUrl: "https://example.com/",
    });

    expect(lastState().path.raw).toBe("kept/path");
    expect(lastState().info.comment).toBe("kept-comment");
    expect(lastState().info.menuIndex).toBe("2.1");
  });

  test("last-used clicks tolerate legacy state without paired metadata", async () => {
    Menus.state.lastUsedPath = "legacy/path";
    Menus.state.lastUsedMeta = null;
    await listener({
      menuItemId: Menus.IDS.LAST_USED,
      linkUrl: "https://example.com/file.png",
      pageUrl: "https://example.com/",
    });

    expect(lastState().path.raw).toBe("legacy/path");
    expect(lastState().info.menuIndex).toBeUndefined();
  });

  test("ignores a stale Last used click when no path was restored", async () => {
    await listener({
      menuItemId: Menus.IDS.LAST_USED,
      linkUrl: "https://example.com/file.png",
      pageUrl: "https://example.com/",
    });
    expect(Download.launchDownload).not.toHaveBeenCalled();
  });

  describe("last used menu bookkeeping", () => {
    const pathClick = {
      menuItemId: "save-in-0",
      linkUrl: "https://example.com/f.png",
      pageUrl: "https://example.com/",
    };

    test("path clicks refresh the last-used item title", async () => {
      Menus.addPaths(["dir1"], ["link"]);
      await listener(pathClick);

      expect(global.browser.contextMenus.update).toHaveBeenCalledWith(Menus.IDS.LAST_USED, {
        title: "dir1",
        enabled: true,
      });
    });

    test("refreshes Last used for the private menu and restores the regular title", async () => {
      await Menus.setLastUsed("regular/path", { title: "Regular folder" });
      await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
      const shown = vi.mocked(global.browser.contextMenus.onShown.addListener).mock.calls[0]![0];
      const hidden = vi.mocked(global.browser.contextMenus.onHidden.addListener).mock.calls[0]![0];
      vi.mocked(global.browser.contextMenus.update).mockClear();
      delete Runtime.ready;

      await shown(
        { menuIds: [], contexts: [], editable: false },
        { index: 0, highlighted: false, active: true, pinned: false, incognito: true },
      );

      expect(global.browser.contextMenus.update).toHaveBeenLastCalledWith(Menus.IDS.LAST_USED, {
        title: "Private folder",
        enabled: true,
      });
      expect(global.browser.contextMenus.refresh).toHaveBeenCalledOnce();

      await hidden();

      expect(global.browser.contextMenus.update).toHaveBeenLastCalledWith(Menus.IDS.LAST_USED, {
        title: "Regular folder",
        enabled: true,
      });
    });

    test("uses the shared persisted title in private menus after opt-in", async () => {
      options.persistPrivateActivity = true;
      await Menus.setLastUsed("regular/path", { title: "Remembered folder" });
      await Menus.setLastUsed("private/path", { title: "Isolated folder" }, true);
      await Menus.updateLastUsedMenu();
      const shown = vi.mocked(global.browser.contextMenus.onShown.addListener).mock.calls[0]![0];
      vi.mocked(global.browser.contextMenus.update).mockClear();

      await shown(
        { menuIds: [], contexts: [], editable: false },
        { index: 0, highlighted: false, active: true, pinned: false, incognito: true },
      );

      expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
      expect(global.browser.contextMenus.refresh).not.toHaveBeenCalled();
    });

    test("does no menu update work for ordinary context-menu openings", async () => {
      const shown = vi.mocked(global.browser.contextMenus.onShown.addListener).mock.calls[0]![0];
      const hidden = vi.mocked(global.browser.contextMenus.onHidden.addListener).mock.calls[0]![0];

      await shown(
        { menuIds: [], contexts: [], editable: false },
        { index: 0, highlighted: false, active: true, pinned: false, incognito: false },
      );
      await hidden();

      expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
      expect(global.browser.contextMenus.refresh).not.toHaveBeenCalled();
    });

    test("serializes a private menu refresh with its immediate reset", async () => {
      await Menus.setLastUsed("regular/path", { title: "Regular folder" });
      await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
      let finishReady!: () => void;
      Runtime.ready = new Promise<void>((resolve) => {
        finishReady = resolve;
      });
      const shown = vi.mocked(global.browser.contextMenus.onShown.addListener).mock.calls[0]![0];
      const hidden = vi.mocked(global.browser.contextMenus.onHidden.addListener).mock.calls[0]![0];
      vi.mocked(global.browser.contextMenus.update).mockClear();

      const showing = shown(
        { menuIds: [], contexts: [], editable: false },
        { index: 0, highlighted: false, active: true, pinned: false, incognito: true },
      );
      const hiding = hidden();
      finishReady();
      await Promise.all([showing, hiding]);

      expect(global.browser.contextMenus.update).toHaveBeenNthCalledWith(1, Menus.IDS.LAST_USED, {
        title: "Private folder",
        enabled: true,
      });
      expect(global.browser.contextMenus.update).toHaveBeenNthCalledWith(2, Menus.IDS.LAST_USED, {
        title: "Regular folder",
        enabled: true,
      });
    });

    test("repairs a failed private-title reset before showing a regular menu", async () => {
      await Menus.setLastUsed("regular/path", { title: "Regular folder" });
      await Menus.setLastUsed("private/path", { title: "Private folder" }, true);
      const shown = vi.mocked(global.browser.contextMenus.onShown.addListener).mock.calls[0]![0];
      const hidden = vi.mocked(global.browser.contextMenus.onHidden.addListener).mock.calls[0]![0];
      vi.mocked(global.browser.contextMenus.update).mockClear();

      await shown(
        { menuIds: [], contexts: [], editable: false },
        { index: 0, highlighted: false, active: true, pinned: false, incognito: true },
      );
      vi.mocked(global.browser.contextMenus.update).mockRejectedValueOnce(new Error("unavailable"));
      await hidden();
      await shown(
        { menuIds: [], contexts: [], editable: false },
        { index: 0, highlighted: false, active: true, pinned: false, incognito: false },
      );

      expect(global.browser.contextMenus.update).toHaveBeenLastCalledWith(Menus.IDS.LAST_USED, {
        title: "Regular folder",
        enabled: true,
      });
      expect(global.browser.contextMenus.refresh).toHaveBeenCalledTimes(2);
    });

    test.each([
      ["the setting is disabled", { enableLastLocation: false }],
      ["folder choices are hidden", { routeHideFolderChoices: true }],
      ["Quick save is the only page item", { quickSaveEnabled: true, quickSaveOnly: true }],
    ])("does not refresh Last used when %s", async (_label, overrides) => {
      Object.assign(options, overrides);
      const shown = vi.mocked(global.browser.contextMenus.onShown.addListener).mock.calls[0]![0];
      const hidden = vi.mocked(global.browser.contextMenus.onHidden.addListener).mock.calls[0]![0];

      await shown(
        { menuIds: [], contexts: [], editable: false },
        { index: 0, highlighted: false, active: true, pinned: false, incognito: true },
      );
      await hidden();

      expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
      expect(global.browser.contextMenus.refresh).not.toHaveBeenCalled();
    });

    test("the last-used title gets an access key where supported", async () => {
      options.keyLastUsed = "x";

      Menus.addPaths(["dir1"], ["link"]);
      await listener(pathClick);

      expect(global.browser.contextMenus.update).toHaveBeenCalledWith(Menus.IDS.LAST_USED, {
        title: "dir1 (&x)",
        enabled: true,
      });
    });

    test("falls back to the path when the clicked item has an empty alias", async () => {
      Menus.addPaths(["dir1 // (alias: )"], ["link"]);
      Menus.pathMappings["save-in-0"]!.title = "";
      await listener(pathClick);

      expect(global.browser.contextMenus.update).toHaveBeenCalledWith(Menus.IDS.LAST_USED, {
        title: "dir1",
        enabled: true,
      });
    });

    test("no last-used refresh when the feature is disabled", async () => {
      options.enableLastLocation = false;

      Menus.addPaths(["dir1"], ["link"]);
      await listener(pathClick);

      expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
    });

    // A keyboard command names its folder itself, so it saves while the menu
    // has no Last used item. Updating an item that was never created rejects,
    // after the download already started.
    test.each([
      ["folder choices are hidden", { routeHideFolderChoices: true }],
      ["Quick save is the only page item", { quickSaveEnabled: true, quickSaveOnly: true }],
    ])(
      "a command save leaves the absent Last used item alone when %s",
      async (_label, overrides) => {
        Object.assign(options, overrides);
        vi.mocked(global.browser.contextMenus.update).mockRejectedValue(
          new Error("Cannot find menu item with id save-in-last-used"),
        );

        await Menus.handleContextMenuClick(
          { menuItemId: "save-in-0", pageUrl: "https://example.com/" },
          { id: 42, title: "Page" },
          { parsedDir: "Inbox", comment: "", menuIndex: "1", title: "Inbox" },
        );

        expect(Download.launchDownload).toHaveBeenCalledOnce();
        expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
        expect(Menus.getLastUsed().path).toBe("Inbox");
      },
    );

    test("addLastUsed creates an enabled item once a path has been used", async () => {
      Menus.addPaths(["dir1"], ["link"]);
      await listener(pathClick);
      vi.mocked(global.browser.contextMenus.create).mockClear();

      Menus.addLastUsed(["link"]);

      expect(global.browser.contextMenus.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: Menus.IDS.LAST_USED,
          title: "dir1",
          enabled: true,
        }),
      );
    });

    test("preserves an aliased last-used title across persistence and rebuild", async () => {
      Menus.addPaths(["dir1 // (alias: Friendly folder)"], ["link"]);
      await listener(pathClick);
      vi.mocked(global.browser.contextMenus.create).mockClear();

      Menus.restoreLastUsed({
        lastUsedPath: "dir1",
        lastUsedMeta: {
          comment: "0(alias: Friendly folder)",
          menuIndex: "1",
          title: "Friendly folder",
        },
      });
      Menus.addLastUsed(["link"]);

      expect(global.browser.contextMenus.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: Menus.IDS.LAST_USED,
          title: "Friendly folder",
          enabled: true,
        }),
      );
    });
  });

  describe("shortcut downloads", () => {
    test("media clicks can save shortcuts instead of the media", async () => {
      options.shortcutMedia = true;

      Menus.addPaths(["dir1"], ["image"]);
      await listener(mediaClick);

      expect(vi.mocked(makeShortcut)).toHaveBeenCalledWith(
        "HTML_REDIRECT",
        "https://example.com/i.png",
        undefined,
        { browserDocument: false },
      );
      expect(vi.mocked(suggestShortcutFilename)).toHaveBeenCalledWith(
        "HTML_REDIRECT",
        DOWNLOAD_TYPES.MEDIA,
        mediaClick,
        null,
        240,
      );
      expect(lastState().info.url).toBe("blob:mock-shortcut");
      expect(lastState().info.suggestedFilename).toBe("shortcut.url");
    });

    test("a shortcut to a generated image points at its page", async () => {
      options.shortcutMedia = true;
      Menus.addPaths(["dir1"], ["image"]);
      await listener({ ...mediaClick, srcUrl: "blob:https://example.com/id" });
      expect(vi.mocked(makeShortcut)).toHaveBeenCalledWith(
        "HTML_REDIRECT",
        mediaClick.pageUrl,
        undefined,
        expect.anything(),
      );
    });

    test("link clicks can save shortcuts", async () => {
      options.shortcutLink = true;

      Menus.addPaths(["dir1"], ["link"]);
      await listener({
        menuItemId: "save-in-0",
        linkUrl: "https://example.com/f.png",
        pageUrl: "https://example.com/",
      });

      expect(vi.mocked(makeShortcut)).toHaveBeenCalledWith(
        "HTML_REDIRECT",
        "https://example.com/f.png",
        undefined,
        { browserDocument: false },
      );
      expect(lastState().info.url).toBe("blob:mock-shortcut");
    });

    test("page clicks can save shortcuts", async () => {
      options.shortcutPage = true;

      Menus.addPaths(["dir1"], ["page"]);
      await listener(
        { menuItemId: "save-in-0", pageUrl: "https://example.com/" },
        { id: 5, title: "Title" },
      );

      expect(vi.mocked(makeShortcut)).toHaveBeenCalledWith(
        "HTML_REDIRECT",
        "https://example.com/",
        "Title",
        { browserDocument: true },
      );
      expect(lastState().info.url).toBe("blob:mock-shortcut");
      expect(lastState().info.suggestedFilename).toBe("shortcut.url");
    });

    // The tracked global can lag behind or belong to another window, and its
    // title is mutated by later tab updates (#172, #188) — the shortcut's
    // contents must name the tab the click came from, like its filename does.
    test("a shortcut is titled from the clicked tab, not the tracked one", async () => {
      options.shortcutPage = true;
      setCurrentTab({ id: 9, title: "Other window tab", url: "https://other.test/" });

      Menus.addPaths(["dir1"], ["page"]);
      await listener(
        { menuItemId: "save-in-0", pageUrl: "https://b.test/page" },
        { id: 5, title: "Clicked tab" },
      );

      expect(vi.mocked(makeShortcut)).toHaveBeenCalledWith(
        "HTML_REDIRECT",
        "https://b.test/page",
        "Clicked tab",
        { browserDocument: true },
      );
    });

    // A link's href is whatever the page wrote. Opening the saved shortcut
    // would run a `javascript:` address or authenticate to a remote share.
    test.each([
      ["a script", "javascript:alert(document.domain)"],
      ["a remote file share", "file://attacker.example/share/x"],
      ["an extension page", "chrome-extension://abcdefghijklmnop/options.html"],
      ["no address at all", "not a url"],
    ])("a link to %s is never saved, as a shortcut or as a download", async (_label, linkUrl) => {
      vi.mocked(makeShortcut).mockClear();
      Menus.addPaths(["dir1"], ["link"]);
      const click = { menuItemId: "save-in-0", linkUrl, pageUrl: "https://example.com/" };

      options.shortcutLink = true;
      await listener(click);
      options.shortcutLink = false;
      await listener(click);

      expect(vi.mocked(makeShortcut)).not.toHaveBeenCalled();
      expect(Download.launchDownload).not.toHaveBeenCalled();
    });

    test("a refused link does not fall through to the media, page, or selection", async () => {
      options.preferLinks = true;
      Menus.addPaths(["dir1"], ["image"]);

      await listener({
        ...mediaClick,
        linkUrl: "javascript:alert(1)",
        selectionText: "selected",
      });

      expect(Download.launchDownload).not.toHaveBeenCalled();
    });

    test("media whose address the pipeline cannot fetch is not saved", async () => {
      vi.mocked(makeShortcut).mockClear();
      options.shortcutMedia = true;
      Menus.addPaths(["dir1"], ["image"]);

      await listener({ ...mediaClick, srcUrl: "file://attacker.example/share/x.png" });

      expect(vi.mocked(makeShortcut)).not.toHaveBeenCalled();
      expect(Download.launchDownload).not.toHaveBeenCalled();
    });

    test("fetchable media that a shortcut cannot point at saves nothing and is logged", async () => {
      options.shortcutMedia = true;
      vi.mocked(makeShortcut).mockReturnValueOnce(null);
      const log = vi.spyOn(Log, "addLogEntry").mockResolvedValue(undefined);
      Menus.addPaths(["dir1"], ["image"]);

      await listener({ ...mediaClick, srcUrl: "data:image/png;base64,AAAA" });

      expect(Download.launchDownload).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        "shortcut not saved: address is not a web address",
        DOWNLOAD_TYPES.MEDIA,
        { privateContext: false },
      );
    });

    // The tab's own address is not the page's to choose, so these keep working.
    test.each([
      ["downloaded", false],
      ["saved as a shortcut", true],
    ])("a local page is still %s", async (_label, shortcutPage) => {
      options.shortcutPage = shortcutPage;
      Menus.addPaths(["dir1"], ["page"]);

      await listener(
        { menuItemId: "save-in-0", pageUrl: "file:///home/user/notes.html" },
        { id: 5, title: "Notes" },
      );

      expect(Download.launchDownload).toHaveBeenCalledOnce();
      expect(lastState().info.url).toBe(
        shortcutPage ? "blob:mock-shortcut" : "file:///home/user/notes.html",
      );
      if (shortcutPage) {
        expect(vi.mocked(makeShortcut)).toHaveBeenCalledWith(
          "HTML_REDIRECT",
          "file:///home/user/notes.html",
          "Notes",
          { browserDocument: true },
        );
      }
    });

    test("a selection is still saved from a page with any address", async () => {
      Menus.addPaths(["dir1"], ["selection"]);

      await listener(
        { menuItemId: "save-in-0", selectionText: "chosen words", pageUrl: "about:blank" },
        { id: 5, title: "Notes" },
      );

      expect(Download.launchDownload).toHaveBeenCalledOnce();
      expect(lastState().info.context).toBe(DOWNLOAD_TYPES.SELECTION);
    });
  });

  describe("quick save", () => {
    beforeEach(() => {
      options.quickSaveEnabled = true;
      options.quickSaveDirectory = ".";
      options.quickSaveUseDirectory = false;
    });

    test("reuses the ordinary pipeline, saving to the Downloads root without routing exclusivity", async () => {
      await listener(
        { menuItemId: Menus.IDS.QUICK_SAVE, pageUrl: "https://example.com/" },
        { id: 3, title: "Title" },
      );

      expect(Download.launchDownload).toHaveBeenCalledOnce();
      expect(lastState().path.raw).toBe(".");
      expect(lastState().needRouteMatch).toBeFalsy();
      expect(lastState().info.url).toBe("https://example.com/");
      expect(lastState().info.menuItemTitle).toBe("Quick save");
      // Quick save is not a folder pick, so it leaves Last used untouched.
      expect(global.browser.storage.local.set).not.toHaveBeenCalled();
      expect(global.browser.contextMenus.update).not.toHaveBeenCalled();
    });

    test("routes to the configured folder when the directory toggle is on", async () => {
      options.quickSaveDirectory = "Photos/cats";
      options.quickSaveUseDirectory = true;

      await listener(
        { menuItemId: Menus.IDS.QUICK_SAVE, pageUrl: "https://example.com/" },
        { id: 3, title: "Title" },
      );

      expect(lastState().path.raw).toBe("Photos/cats");
    });

    test("the directory checkbox persists the toggle without starting a save", async () => {
      await listener({ menuItemId: Menus.IDS.QUICK_SAVE_TO_DIRECTORY, checked: true });

      expect(options.quickSaveUseDirectory).toBe(true);
      expect(global.browser.storage.local.set).toHaveBeenCalledWith({
        quickSaveUseDirectory: true,
      });
      expect(Download.launchDownload).not.toHaveBeenCalled();

      await listener({ menuItemId: Menus.IDS.QUICK_SAVE_TO_DIRECTORY, checked: false });
      expect(options.quickSaveUseDirectory).toBe(false);
    });

    test("the directory checkbox waits for cold-start option hydration", async () => {
      let finishReady!: () => void;
      Runtime.ready = new Promise<void>((resolve) => {
        finishReady = resolve;
      });

      const pending = Promise.resolve(
        listener({ menuItemId: Menus.IDS.QUICK_SAVE_TO_DIRECTORY, checked: true }),
      );
      await Promise.resolve();
      expect(global.browser.storage.local.set).not.toHaveBeenCalled();

      finishReady();
      await pending;
      expect(options.quickSaveUseDirectory).toBe(true);
      expect(global.browser.storage.local.set).toHaveBeenCalledWith({
        quickSaveUseDirectory: true,
      });
    });

    test("the keyboard command quick-saves the active tab's page", async () => {
      (global.browser as any).tabs = {
        query: vi.fn(() =>
          Promise.resolve([{ id: 9, url: "https://example.com/page", title: "P" }]),
        ),
      };

      await Menus.quickSaveActiveTab();

      expect(Download.launchDownload).toHaveBeenCalledOnce();
      expect(lastState().info.url).toBe("https://example.com/page");
      expect(lastState().info.menuItemTitle).toBe("Quick save");
    });

    test("the keyboard command respects the opt-in and a missing tab or url", async () => {
      options.quickSaveEnabled = false;
      // A cold start can wake the worker for the command before init assigns
      // the ready promise; the guard must tolerate its absence.
      Reflect.deleteProperty(Runtime, "ready");
      (global.browser as any).tabs = {
        query: vi.fn(() => Promise.resolve([{ id: 9, url: "https://example.com/page" }])),
      };
      await Menus.quickSaveActiveTab();
      expect(Download.launchDownload).not.toHaveBeenCalled();

      options.quickSaveEnabled = true;
      (global.browser as any).tabs = { query: vi.fn(() => Promise.resolve([])) };
      await Menus.quickSaveActiveTab();
      expect(Download.launchDownload).not.toHaveBeenCalled();

      (global.browser as any).tabs = {
        query: vi.fn(() => Promise.resolve([{ id: 9, title: "no url" }])),
      };
      await Menus.quickSaveActiveTab();
      expect(Download.launchDownload).not.toHaveBeenCalled();
    });
  });

  describe("per-menu-item post-save tab action", () => {
    beforeEach(() => {
      (global.browser as any).tabs = {
        get: vi.fn((id: number) => Promise.resolve({ id, url: "https://example.com/" })),
        remove: vi.fn(),
        update: vi.fn(),
      };
    });

    const pageClick = (tab: Record<string, unknown>) =>
      listener({ menuItemId: "save-in-0", pageUrl: "https://example.com/" }, tab);

    test("closes the source tab after a successful save when the item opts in", async () => {
      Menus.addPaths(["dir1 // (tab: close)"], ["page"]);
      await pageClick({ id: 42, title: "Title" });

      expect(global.browser.tabs.remove).toHaveBeenCalledWith(42);
      expect(global.browser.tabs.update).not.toHaveBeenCalled();
    });

    test("re-activates the source tab for the return action", async () => {
      Menus.addPaths(["dir1 // (tab: return)"], ["page"]);
      await pageClick({ id: 42, title: "Title" });

      expect(global.browser.tabs.update).toHaveBeenCalledWith(42, { active: true });
      expect(global.browser.tabs.remove).not.toHaveBeenCalled();
    });

    test("does nothing for an item without the opt-in", async () => {
      Menus.addPaths(["dir1"], ["page"]);
      await pageClick({ id: 42, title: "Title" });

      expect(global.browser.tabs.remove).not.toHaveBeenCalled();
      expect(global.browser.tabs.update).not.toHaveBeenCalled();
    });

    test("honors a matched rule action for a non-page save", async () => {
      vi.mocked(Download.launchDownload).mockImplementationOnce(
        async (state: DownloadPipelineState) => {
          state.scratch.routeTabAction = "close";
          return { status: "started", downloadId: 1 };
        },
      );
      Menus.addPaths(["dir1"], ["link"]);
      await listener(
        {
          menuItemId: "save-in-0",
          linkUrl: "https://example.com/file.png",
          pageUrl: "https://example.com/",
        },
        { id: 42, title: "Title" },
      );
      expect(global.browser.tabs.remove).toHaveBeenCalledOnce();
      expect(global.browser.tabs.remove).toHaveBeenCalledWith(42);
    });

    test("lets the menu item's return action override rule and global close actions", async () => {
      options.closeTabOnSave = true;
      vi.mocked(Download.launchDownload).mockImplementationOnce(
        async (state: DownloadPipelineState) => {
          state.scratch.routeTabAction = "close";
          return { status: "started", downloadId: 1 };
        },
      );
      Menus.addPaths(["dir1 // (tab: return)"], ["page"]);
      await pageClick({ id: 42, title: "Title" });
      expect(global.browser.tabs.update).toHaveBeenCalledOnce();
      expect(global.browser.tabs.remove).not.toHaveBeenCalled();
    });

    test("coalesces matching rule and global close actions into one tab operation", async () => {
      options.closeTabOnSave = true;
      vi.mocked(Download.launchDownload).mockImplementationOnce(
        async (state: DownloadPipelineState) => {
          state.scratch.routeTabAction = "close";
          return { status: "started", downloadId: 1 };
        },
      );
      Menus.addPaths(["dir1"], ["page"]);
      await pageClick({ id: 42, title: "Title" });
      expect(global.browser.tabs.remove).toHaveBeenCalledOnce();
    });

    test("does not act when the save did not start", async () => {
      vi.mocked(Download.launchDownload).mockResolvedValueOnce({ status: "failed" });
      Menus.addPaths(["dir1 // (tab: close)"], ["page"]);
      await pageClick({ id: 42, title: "Title" });

      expect(global.browser.tabs.remove).not.toHaveBeenCalled();
    });

    test("still acts on the already-known tab id in a private context", async () => {
      Menus.addPaths(["dir1 // (tab: close)"], ["page"]);
      await pageClick({ id: 42, title: "Title", incognito: true });

      expect(global.browser.tabs.remove).toHaveBeenCalledWith(42);
    });

    test("contains a rejected tabs API call without failing the handler", async () => {
      (global.browser as any).tabs = {
        remove: vi.fn(() => Promise.reject(new Error("tab already closed"))),
        update: vi.fn(),
      };
      Menus.addPaths(["dir1 // (tab: close)"], ["page"]);

      await expect(pageClick({ id: 42, title: "Title" })).resolves.toBeUndefined();
    });
  });
});

// The click handler's tangled "what does this click save?" decision, extracted
// as a pure function so its branches are testable without driving a browser.
