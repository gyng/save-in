import { Notifier, Runtime, loadNotification, options, setupGlobals } from "./session.fixture.ts";

let sessionStore: Record<string, any>;
let items: any[];

const install = async (opts: Record<string, any> = {}) => {
  vi.resetModules();
  setupGlobals(sessionStore, ({ id }) => items.filter((item) => item.id === id));
  (global.browser.runtime as any).openOptionsPage = vi.fn(() => Promise.resolve());
  await loadNotification();
  Object.assign(options, {
    notifyOnSuccess: true,
    notifyOnFailure: true,
    notifyDuration: 1000,
    ...opts,
  });
};

const finish = async (id: number, record: object = {}, delta: object = {}) => {
  const { mergeTrackedDownload } = await import("../../../src/downloads/expected-downloads.ts");
  await mergeTrackedDownload(id, {
    adopted: true,
    filename: `cats/${id}.png`,
    currentFilename: `/dl/cats/${id}.png`,
    ...record,
  });
  await Notifier.onDownloadChanged({
    id,
    state: { previous: "in_progress", current: "complete" },
    ...delta,
  });
};
const fail = (id: number, code: string, record: object = {}) =>
  finish(id, record, { state: undefined, error: { current: code } });

// Message keys stand in for their text.
const shown = (): any[] =>
  vi.mocked(global.browser.notifications.create).mock.calls.map(([id, details]: any[]) => [
    id,
    {
      ...details,
      title: details.title.replace(/Translated<(\w+)>/g, "$1"),
      message: details.message.replace(/Translated<(\w+)>/g, "$1"),
    },
  ]);
const cleared = () => vi.mocked(global.browser.notifications.clear).mock.calls.map(([id]) => id);

beforeEach(async () => {
  vi.useFakeTimers();
  sessionStore = {};
  items = [];
  await install();
});

test("names the folder a save went to", async () => {
  await finish(1);
  // Saved somewhere else in Downloads through a Save As dialog, then outside it.
  await finish(2, { saveAsPrompted: true, currentFilename: "/dl/dogs/2.png" });
  await finish(3, { saveAsPrompted: true, currentFilename: "/elsewhere/3.png" });
  expect(shown().map(([, details]) => details.message)).toEqual([
    "cats/1.png",
    "dogs/2.png",
    "3.png",
  ]);
});

test("names only the file when the Downloads folder is unknown", async () => {
  vi.mocked(global.browser.storage.session.get).mockRejectedValue(new Error("unavailable"));
  await finish(1, { saveAsPrompted: true });
  expect(shown()[0][1].message).toBe("1.png");
});

test("says when a requested conversion failed", async () => {
  await finish(1, { conversionFailed: true });
  // Only an image can be converted, which a private save must not give away.
  await finish(2, { conversionFailed: true, privateContext: true });
  expect(shown().map(([, details]) => details.message)).toEqual([
    "cats/1.png\nnotificationKeptOriginal",
    "notificationPrivateSuccessMessage",
  ]);
});

test("replaces a burst of saves with one summary after a pause", async () => {
  await install({ notifyDuration: 8000 });
  for (let id = 1; id <= 5; id += 1) await finish(id, { conversionFailed: id === 2 });
  expect(shown().map(([id]) => id)).toEqual(["1", "2", "3"]);
  // Nothing is taken away before its replacement is ready.
  expect(cleared()).toEqual([]);

  await vi.advanceTimersByTimeAsync(5000);
  expect(cleared()).toEqual(["1", "2", "3"]);
  expect(shown()).toHaveLength(4);
  expect(shown()[3]).toEqual([
    "save-in-not-group-saved",
    expect.objectContaining({
      title: "notificationSavedGroup",
      message: "cats/\nnotificationGroupKeptOriginal\nnotificationGroupMessage",
    }),
  ]);
  expect(shown()[3][1].buttons).toBeUndefined();

  // The next save is on its own again, with its Undo button.
  await vi.advanceTimersByTimeAsync(1);
  await finish(6);
  expect(shown()[4][0]).toBe("6");
  expect(shown()[4][1].buttons).toHaveLength(1);
});

test.each([1000, 3000, 4900])(
  "reports a burst with a file every %i ms at most once in 10 seconds",
  async (interval) => {
    await install({ notifyDuration: 0 });
    const times: number[] = [];
    vi.mocked(global.browser.notifications.create).mockImplementation(((id: string) => {
      if (id === "save-in-not-group-saved") times.push(Date.now());
      return Promise.resolve(id);
    }) as any);
    for (let id = 1; id <= 40; id += 1) {
      await finish(id);
      await vi.advanceTimersByTimeAsync(interval);
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(times.length).toBeGreaterThan(1);
    // The last one closes the burst, so only it may follow sooner.
    const gaps = times.slice(1, -1).map((time, index) => time - times[index]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(10_000);
    expect(shown().at(-1)[0]).toBe("save-in-not-group-saved");
  },
);

test("groups failures and private saves apart, naming nothing private", async () => {
  for (let id = 1; id <= 4; id += 1) await fail(id, "FILE_NO_SPACE");
  for (let id = 11; id <= 14; id += 1) await finish(id, { privateContext: true });
  for (let id = 21; id <= 24; id += 1) await fail(id, "FILE_NO_SPACE", { privateContext: true });
  await vi.advanceTimersByTimeAsync(5000);
  const groups = shown().filter(([id]) => id.startsWith("save-in-not-group-"));
  expect(groups.map(([id, { title, message }]) => [id, title, message])).toEqual([
    ["save-in-not-group-failed", "notificationFailedGroup", "notificationGroupMessage"],
    ["save-in-not-group-private-saved", "extensionName", "notificationPrivateSavedGroup"],
    ["save-in-not-group-private-failed", "extensionName", "notificationPrivateFailedGroup"],
  ]);
});

test("explains a failure instead of showing the browser's code", async () => {
  await fail(1, "FILE_NO_SPACE");
  await fail(2, "SOMETHING_NEW");
  expect(shown().map(([, details]) => details.message)).toEqual([
    "failureNoSpace",
    "SOMETHING_NEW",
  ]);
});

test.each([
  ["Error: HTTP 403", {}, "failureSiteRefused"],
  ["Error: HTTP 403", { privateContext: true }, "failureSiteRefused"],
  ["Error: Reload the page", {}, "Reload the page"],
  ["Error: https://private.example", { privateContext: true }, "genericUnknownError"],
  [undefined, {}, "genericUnknownError"],
])("explains an early failure: %s %j", async (error, context, message) => {
  Notifier.reportDownloadFailure("a.png", error, context);
  await vi.advanceTimersByTimeAsync(250);
  expect(shown()[0][1].message).toBe(message);
});

test.each([
  ["save-in-not-route-miss", "filenamePatterns"],
  ["save-in-not-external-download-rejection", "external-download-rejections"],
  ["save-in-not-prefer-links-pattern-error", "preferLinksFilter"],
  ["save-in-not-saved-source-skip", "section-history"],
  ["save-in-not-group-saved", "section-history"],
  ["7", "section-history"],
  ["8", "section-history"],
])("clicking %s opens Options at %s", async (id, target) => {
  items = [
    { id: 7, state: "interrupted" },
    { id: 8, state: "complete", exists: false },
  ];
  await Notifier.onNotificationClicked(id);
  expect(sessionStore.siOptionsTarget).toEqual({ target, at: Date.now() });
  expect(global.browser.runtime.openOptionsPage).toHaveBeenCalledOnce();
  expect(global.browser.downloads.show).not.toHaveBeenCalled();
});

test("a summary names the first few folders", async () => {
  await install({ notifyDuration: 0 });
  for (let id = 1; id <= 5; id += 1) {
    await finish(id, { filename: `f${id}/a.png`, currentFilename: `/dl/f${id}/a.png` });
  }
  await vi.advanceTimersByTimeAsync(5000);
  expect(shown().at(-1)[1].message).toBe("f1/, f2/, f3/, …\nnotificationGroupMessage");
});

test("clicking a private summary opens History only when it has rows for it", async () => {
  // The click itself may start the background, before the option has loaded.
  Runtime.ready = Promise.resolve().then(() => {
    options.persistPrivateActivity = true;
    throw new Error("startup failed after loading options");
  });
  await Notifier.onNotificationClicked("save-in-not-group-private-saved");
  Runtime.ready = undefined;
  expect(sessionStore.siOptionsTarget.target).toBe("section-history");
  vi.mocked(global.browser.runtime.openOptionsPage).mockClear();
  options.persistPrivateActivity = false;
  await Notifier.onNotificationClicked("save-in-not-group-private-saved");
  expect(global.browser.runtime.openOptionsPage).not.toHaveBeenCalled();
});

test("forgets the destination when Options cannot open", async () => {
  vi.mocked(global.browser.runtime.openOptionsPage).mockRejectedValue(new Error("no window"));
  await expect(Notifier.onNotificationClicked("save-in-not-route-miss")).rejects.toThrow();
  expect(sessionStore).not.toHaveProperty("siOptionsTarget");
});

describe("dismissal after the background stopped", () => {
  const deadlines = () => sessionStore.siNotificationDeadlines;

  test("only a wait longer than a reliable timer is written down, and only until it ends", async () => {
    await finish(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(deadlines()).toBeUndefined();
    await install({ notifyDuration: 60_000 });
    await finish(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(deadlines()).toEqual({ 2: Date.now() + 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cleared()).toEqual(["2"]);
    expect(deadlines()).toEqual({});
  });

  test("an isolated private save leaves no trace", async () => {
    await install({ notifyDuration: 60_000 });
    await finish(1, { privateContext: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(deadlines()).toBeUndefined();
  });

  test("the next start closes what is overdue and waits for the rest", async () => {
    sessionStore.siNotificationDeadlines = { 1: Date.now() - 1, 2: Date.now() + 500, 3: "bad" };
    await install();
    expect(cleared()).toEqual(["1"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(cleared()).toEqual(["1", "2"]);
    expect(deadlines()).toEqual({});
  });

  test("a notification raised again first keeps its own time", async () => {
    await install();
    await finish(1);
    sessionStore.siNotificationDeadlines = { 1: Date.now() - 1 };
    const { restoreNotificationDeadlines } =
      await import("../../../src/downloads/notification-runtime.ts");
    await restoreNotificationDeadlines();
    expect(cleared()).toEqual([]);
  });
});

test("a reset drops a summary that is still waiting", async () => {
  await install({ notifyDuration: 0 });
  for (let id = 1; id <= 4; id += 1) await finish(id);
  Notifier.resetNotifierTransientState();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(shown().map(([id]) => id)).toEqual(["1", "2", "3"]);
});
