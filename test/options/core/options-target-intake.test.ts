// @vitest-environment jsdom
import {
  applyOptionsTarget,
  setupOptionsTarget,
} from "../../../src/options/core/options-target-intake.ts";
import { OPTIONS_TARGET_SESSION_KEY } from "../../../src/shared/storage-keys.ts";

vi.mock("../../../src/options/integrations/integration-panel.ts", () => ({
  renderExternalDownloadRejections: vi.fn(() => {
    document.querySelector<HTMLElement>("#external-download-rejections")!.hidden = false;
    return Promise.resolve();
  }),
}));

const store = (target: unknown, at = Date.now()) =>
  vi
    .mocked(browser.storage.session.get)
    .mockResolvedValue(
      target === undefined ? {} : { [OPTIONS_TARGET_SESSION_KEY]: { target, at } },
    );

let visited: string[];
const record = (event: Event) => visited.push((event as CustomEvent).detail.target.id);

beforeEach(() => {
  vi.clearAllMocks();
  visited = [];
  document.addEventListener("save-in:navigate-option", record);
  document.body.innerHTML = `<h2 id="section-history"></h2><p id="other"></p>
    <section id="external-download-rejections" hidden></section>
    <details><input id="preferLinksFilter" /></details>
    <section class="tab-panel" hidden>
      <button id="rules-mode-visual"></button>
      <div id="rules-text-editor"><textarea id="filenamePatterns"></textarea></div>
    </section>`;
});
afterEach(() => document.removeEventListener("save-in:navigate-option", record));

test("goes to the requested place once, opening the section around it", async () => {
  store("preferLinksFilter");
  await applyOptionsTarget();
  expect(visited).toEqual(["preferLinksFilter"]);
  expect(document.querySelector("details")?.open).toBe(true);
  expect(browser.storage.session.remove).toHaveBeenCalledWith(OPTIONS_TARGET_SESSION_KEY);
});

test.each([undefined, "other", "preferLinks"])("ignores %s", async (value) => {
  store(value);
  await applyOptionsTarget();
  expect(visited).toEqual([]);
});

test("opens the rules in whichever editor is showing", async () => {
  store("filenamePatterns");
  await applyOptionsTarget();
  document.querySelector<HTMLElement>("#rules-text-editor")!.hidden = true;
  await applyOptionsTarget();
  expect(visited).toEqual(["filenamePatterns", "rules-mode-visual"]);
});

test("lists the newest blocked extensions before going to them", async () => {
  store("external-download-rejections");
  await applyOptionsTarget();
  expect(visited).toEqual(["external-download-rejections"]);
});

test("ignores a destination nobody took in time", async () => {
  store("section-history", Date.now() - 30_000);
  await applyOptionsTarget();
  expect(visited).toEqual([]);
  expect(browser.storage.session.remove).toHaveBeenCalledOnce();
});

describe("while the page is already open", () => {
  const change = { [OPTIONS_TARGET_SESSION_KEY]: { newValue: {} } };
  let listener: (changes: object) => void;
  const showTab = (activeId: number | undefined) =>
    Object.assign(browser.tabs, {
      getCurrent: vi.fn(() => Promise.resolve({ id: 5 })),
      query: vi.fn(() => Promise.resolve(activeId === undefined ? [] : [{ id: activeId }])),
    });

  beforeEach(() => {
    vi.useFakeTimers();
    setupOptionsTarget();
    listener = vi.mocked(browser.storage.session.onChanged.addListener).mock.calls[0]![0] as any;
    store("section-history");
  });
  afterEach(() => vi.useRealTimers());

  test("the page brought to the user follows the click", async () => {
    showTab(5);
    listener({ [OPTIONS_TARGET_SESSION_KEY]: { oldValue: {} } });
    listener({ unrelated: { newValue: 1 } });
    await vi.advanceTimersByTimeAsync(300);
    expect(visited).toEqual([]);
    listener(change);
    await vi.advanceTimersByTimeAsync(300);
    expect(visited).toEqual(["section-history"]);
  });

  test.each([6, undefined])(
    "another page leaves it alone until focused (active: %s)",
    async (id) => {
      showTab(id);
      listener(change);
      await vi.advanceTimersByTimeAsync(300);
      expect(visited).toEqual([]);
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      expect(visited).toContain("section-history");
    },
  );
});
