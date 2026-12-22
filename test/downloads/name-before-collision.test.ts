import { nameBeforeCollision } from "../../src/downloads/undo-download.ts";

vi.mock("../../src/platform/chrome-detector.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CURRENT_BROWSER: "FIREFOX",
}));

const item = { id: 5, filename: "/Downloads/image(1).png" };
const search = vi.fn();

beforeEach(() => {
  search.mockReset();
  Object.assign(browser.downloads, { search });
});

test("drops a suffix that another file on record explains", async () => {
  search.mockResolvedValue([{ id: 2, exists: true }]);
  await expect(nameBeforeCollision(item)).resolves.toBe("/Downloads/image.png");
  expect(search).toHaveBeenCalledWith({ filename: "/Downloads/image.png" });
});

test.each([
  ["nothing explains it", async () => []],
  ["the other file was deleted", async () => [{ id: 2, exists: false }]],
  ["the only match is itself", async () => [{ id: 5, exists: true }]],
  ["downloads cannot be read", () => Promise.reject(new Error("unavailable"))],
])("keeps the suffix when %s", async (_label, result) => {
  search.mockImplementation(result);
  await expect(nameBeforeCollision(item)).resolves.toBe(item.filename);
});

test("does not search for a name without a suffix", async () => {
  await expect(nameBeforeCollision({ id: 5, filename: "/a/image.png" })).resolves.toBe(
    "/a/image.png",
  );
  expect(search).not.toHaveBeenCalled();
});
