// @vitest-environment jsdom
import { setupAutomaticPreview } from "../../../src/options/core/automatic-preview-panel.ts";
import { MESSAGE_TYPES } from "../../../src/shared/constants.ts";

const pendingResponse = () => {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const send = vi.mocked(browser.runtime.sendMessage);
const tabs = [
  { id: 1, title: "Gallery", url: "https://test/" },
  { id: 2, title: "", url: "https://other/" },
];
const empty = {
  enabled: true,
  paused: false,
  visitRemaining: 2,
  visitLimit: 2,
  remaining: 6,
  limit: 6,
  nextAt: null,
  truncated: false,
  rows: [],
};
const mount = () => {
  document.body.innerHTML =
    '<details id="automatic-preview" open><select></select><button></button><div role="status"></div><ol></ol></details>';
  const panel = document.querySelector("details")!;
  const select = document.querySelector("select")!;
  const refresh = document.querySelector("button")!;
  setupAutomaticPreview();
  const choose = (index: number) => {
    select.selectedIndex = index;
    select.dispatchEvent(new Event("change"));
  };
  return { panel, refresh, select, choose };
};
beforeEach(() => {
  send.mockReset();
  vi.mocked(browser.i18n.getMessage).mockImplementation((key) => key);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

test("lists regular tabs on open and repeats only a selected History id", async () => {
  send.mockResolvedValueOnce({ body: { tabs } }).mockResolvedValueOnce({
    body: {
      preview: {
        ...empty,
        enabled: false,
        paused: true,
        nextAt: 100,
        truncated: true,
        rows: [
          { url: "<img>", path: "pics/a", reason: "duplicate", historyId: "old" },
          { url: "b", reason: "disabled" },
        ],
      },
    },
  });
  const { select, choose, panel, refresh } = mount();
  await vi.waitFor(() => expect(select.options).toHaveLength(3));
  expect(send).toHaveBeenCalledOnce();
  choose(1);
  await vi.waitFor(() => expect(panel.querySelectorAll("li")).toHaveLength(2));
  expect(panel.textContent).toContain("autoPreviewPaused");
  expect(panel.textContent).toContain("<img>");
  expect(panel.querySelector("img")).toBeNull();
  const repeat = panel.querySelector("li button") as HTMLButtonElement;
  for (const started of [true, false]) {
    send.mockResolvedValueOnce({ body: { started } });
    repeat.click();
    expect(send).toHaveBeenLastCalledWith({
      type: MESSAGE_TYPES.HISTORY_REPEAT,
      body: { historyId: "old" },
    });
    await vi.waitFor(() =>
      expect(panel.textContent).toContain(
        started ? "historyRepeatStarted" : "historyStatusDownloadFailed",
      ),
    );
  }
  send.mockResolvedValueOnce({ body: { tabs } }).mockResolvedValueOnce({
    body: { preview: { ...empty, rows: [{ url: "new", reason: "save" }] } },
  });
  refresh.click();
  await vi.waitFor(() => expect(panel.textContent).toContain("autoPreviewSave"));
  expect(select.value).toBe("1");
  panel.open = false;
  await vi.waitFor(() => expect(select.options).toHaveLength(0));
});

test("clears old results on failure, navigation and empty lists", async () => {
  send.mockResolvedValueOnce({ body: { preview: null } });
  const { select, panel, refresh, choose } = mount();
  await vi.waitFor(() => expect(panel.textContent).toContain("autoPreviewUnavailable"));
  send.mockResolvedValueOnce({ body: { tabs } });
  refresh.click();
  await vi.waitFor(() => expect(select.options).toHaveLength(3));
  send.mockResolvedValueOnce({ body: { preview: null } });
  choose(2);
  await vi.waitFor(() => expect(panel.textContent).toContain("autoPreviewUnavailable"));
  send.mockResolvedValueOnce({ body: { tabs: [] } });
  refresh.click();
  await vi.waitFor(() => expect(panel.textContent).toContain("autoPreviewNoTabs"));
});

test("discards stale tab lists, scans and errors", async () => {
  const pending = pendingResponse();
  send.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ body: { tabs } });
  const { select, panel, refresh, choose } = mount();
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  refresh.click();
  await vi.waitFor(() => expect(select.options).toHaveLength(3));
  pending.resolve({ body: { tabs: [] } });
  await pending.promise;
  const scan = pendingResponse();
  send
    .mockReturnValueOnce(scan.promise)
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ body: { preview: empty } });
  choose(1);
  choose(2);
  choose(1);
  await vi.waitFor(() => expect(panel.textContent).toContain("autoPreviewEmpty"));
  scan.resolve({ body: { preview: null } });
  await scan.promise;
  expect(panel.textContent).toContain("autoPreviewEmpty");
  expect(select.options).toHaveLength(3);
});

test("allows options documents without preview controls", () => {
  setupAutomaticPreview();
  document.body.innerHTML = '<details id="automatic-preview"></details>';
  setupAutomaticPreview();
});
