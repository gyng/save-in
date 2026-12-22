import { hydrateDownloads, mergeDownload } from "../../src/downloads/download-state.ts";
import { normalizeSessionCounter, updateSession } from "../../src/shared/session-state.ts";
import { BackgroundState } from "../../src/background/application-state.ts";
import { options } from "../../src/config/options-data.ts";

describe("state service instances", () => {
  beforeEach(() => {
    options.persistPrivateActivity = false;
  });
  test("session counters reject malformed and fractional persisted values", () => {
    expect(normalizeSessionCounter("2")).toBe(0);
    expect(normalizeSessionCounter(-1)).toBe(0);
    expect(normalizeSessionCounter(1.5)).toBe(0);
    expect(normalizeSessionCounter(3)).toBe(3);
  });
  test("the production views belong to one immutable application state", () => {
    expect(Object.isFrozen(BackgroundState)).toBe(true);
  });

  test("session stores own independent serialization queues", async () => {
    const first = { queues: new Map<string, Promise<unknown>>() };
    const second = { queues: new Map<string, Promise<unknown>>() };
    const storage = {
      get: vi.fn(() => Promise.resolve({ value: 1 })),
      set: vi.fn(() => Promise.resolve()),
    };

    await updateSession<number>(
      first,
      storage,
      "value",
      (value) => normalizeSessionCounter(value) + 1,
    );

    expect(storage.set).toHaveBeenCalledWith({ value: 2 });
    expect(second.queues).not.toBe(first.queues);
  });

  test("contains an updater failure and releases its per-key queue", async () => {
    const writes = { queues: new Map<string, Promise<unknown>>() };
    const storage = {
      get: vi.fn(() => Promise.resolve({ value: 1 })),
      set: vi.fn(() => Promise.resolve()),
    };

    await expect(
      updateSession(writes, storage, "value", () => {
        throw new Error("invalid persisted value");
      }),
    ).resolves.toBeUndefined();
    await vi.waitFor(() => expect(writes.queues.has("value")).toBe(false));
  });

  test("session writes serialize per key without blocking unrelated keys", async () => {
    const writes = { queues: new Map<string, Promise<unknown>>() };
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
    const storage = {
      get: vi.fn((key: string) =>
        key === "slow" ? slow.then(() => ({ slow: 1 })) : Promise.resolve({ fast: 1 }),
      ),
      set: vi.fn(() => Promise.resolve()),
    };

    const slowWrite = updateSession<number>(
      writes,
      storage,
      "slow",
      (value) => normalizeSessionCounter(value) + 1,
    );
    await updateSession<number>(
      writes,
      storage,
      "fast",
      (value) => normalizeSessionCounter(value) + 1,
    );

    expect(storage.set).toHaveBeenCalledWith({ fast: 2 });
    expect(storage.set).not.toHaveBeenCalledWith({ slow: 2 });
    releaseSlow();
    await slowWrite;
  });

  test("download stores own independent maps and hydration", async () => {
    const writes = { queues: new Map<string, Promise<unknown>>() };
    const storage = {
      get: vi.fn(() => Promise.resolve({})),
      set: vi.fn(() => Promise.resolve()),
    };
    const first = { records: new Map(), hydration: null };
    const second = { records: new Map(), hydration: null };

    await mergeDownload(first, writes, storage, 7, { adopted: true });

    expect(first.records.get(7)).toEqual({ adopted: true });
    expect(second.records.has(7)).toBe(false);
    expect(second.hydration).toBeNull();
  });

  test("keeps private download records in memory and removes any session copy", async () => {
    const state = { records: new Map(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    let persisted: Record<string, any> = {
      7: { url: "https://stale.example/file", adopted: true },
      8: { url: "https://public.example/file", adopted: true },
    };
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn((value: Record<string, any>) => {
        persisted = value.siDownloads;
        return Promise.resolve();
      }),
    };

    await mergeDownload(state, writes, storage, 7, {
      url: "https://private.example/file",
      privateContext: true,
      adopted: true,
    });

    expect(state.records.get(7)).toMatchObject({
      url: "https://private.example/file",
      privateContext: true,
    });
    expect(persisted[7]).toBeUndefined();
    expect(persisted[8]).toEqual({ url: "https://public.example/file", adopted: true });
  });

  test("persists the private marker with recovery state after opt-in", async () => {
    options.persistPrivateActivity = true;
    const state = { records: new Map(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    let persisted: Record<string, any> = {};
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn((value: Record<string, any>) => {
        persisted = value.siDownloads;
        return Promise.resolve();
      }),
    };

    await mergeDownload(state, writes, storage, 7, {
      url: "https://private.example/file",
      privateContext: true,
      adopted: true,
      webhookEligible: false,
    });

    expect(persisted[7]).toEqual({
      url: "https://private.example/file",
      adopted: true,
      webhookEligible: false,
      privateContext: true,
    });
  });

  test("keeps an admitted private recovery record after the option is disabled", async () => {
    options.persistPrivateActivity = true;
    const state = { records: new Map(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    let persisted: Record<string, any> = {};
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn((value: Record<string, any>) => {
        persisted = value.siDownloads;
        return Promise.resolve();
      }),
    };

    await mergeDownload(state, writes, storage, 7, {
      url: "https://private.example/file",
      historyEntryId: "h-private",
      privateContext: true,
      adopted: true,
    });
    options.persistPrivateActivity = false;

    await mergeDownload(state, writes, storage, 7, { adopted: false });

    expect(persisted[7]).toMatchObject({
      historyEntryId: "h-private",
      privateContext: true,
      adopted: false,
    });
  });

  test("does not let a later public-shaped event clear a private download marker", async () => {
    options.persistPrivateActivity = true;
    const state = {
      records: new Map([[7, { historyEntryId: "h-private", privateContext: true, adopted: true }]]),
      hydration: null,
    };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    let persisted: Record<string, any> = {
      7: { historyEntryId: "h-private", privateContext: true, adopted: true },
    };
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn((value: Record<string, any>) => {
        persisted = value.siDownloads;
        return Promise.resolve();
      }),
    };

    await mergeDownload(state, writes, storage, 7, {
      filename: "private/file.png",
      privateContext: false,
    });

    expect(state.records.get(7)?.privateContext).toBe(true);
    expect(persisted[7]?.privateContext).toBe(true);
  });

  test("restores a persisted private marker when an event wins the hydration race", async () => {
    const state = { records: new Map(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    let persisted: Record<string, any> = {
      7: { historyEntryId: "h-private", privateContext: true, adopted: true },
    };
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn((value: Record<string, any>) => {
        persisted = value.siDownloads;
        return Promise.resolve();
      }),
    };

    await mergeDownload(state, writes, storage, 7, {
      filename: "private/file.png",
      privateContext: false,
    });

    expect(state.records.get(7)?.privateContext).toBe(true);
    expect(persisted[7]).toMatchObject({
      filename: "private/file.png",
      privateContext: true,
    });
  });

  test("does not serialize a false runtime privacy marker", async () => {
    const state = { records: new Map(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    const storage = {
      get: vi.fn(() => Promise.resolve({})),
      set: vi.fn<(value: Record<string, any>) => Promise<void>>().mockResolvedValue(),
    };

    await mergeDownload(state, writes, storage, 7, {
      url: "https://public.example/file",
      privateContext: false,
    });

    expect(state.records.get(7)).toMatchObject({ privateContext: false });
    expect(vi.mocked(storage.set).mock.calls[0]![0].siDownloads[7]).toEqual({
      url: "https://public.example/file",
    });
  });

  test("download hydration ignores malformed ids and record shapes", async () => {
    const state = { records: new Map(), hydration: null };
    const storage = {
      get: vi.fn(() =>
        Promise.resolve({
          siDownloads: {
            7: { adopted: true },
            9: { adopted: "yes", url: 4, filename: "valid.txt", unknown: "discard" },
            10: {
              adopted: true,
              pendingSourceSidecar: {
                sourceUrl: "https://example.com/source.png",
                title: "Gallery",
                pageUrl: "https://example.com/gallery/",
                menuItemId: "save-in-0",
                menuItemTitle: "Images",
              },
            },
            11: { pendingSourceSidecar: { sourceUrl: 4 } },
            12: { pendingSourceSidecar: { sourceUrl: "https://example.com", title: 4 } },
            13: {
              pendingHistoryMove: {
                historyId: "old-history",
                downloadId: 12,
                startTime: 42,
              },
            },
            14: {
              pendingHistoryMove: {
                historyId: "old-history",
                downloadId: 12,
                filename: 42,
              },
            },
            15: {
              pendingHistoryMove: {
                historyId: "old-history",
                downloadId: 12,
              },
            },
            16: { webhookDownloadId: 7 },
            17: { webhookDownloadId: -1 },
            18: { webhookDownloadId: "7" },
            19: { webhookDownloadId: 1.5 },
            20: { saveAsPrompted: true, askAboutExistingFile: true },
            21: { askAboutExistingFile: "yes" },
            22: {
              replacesDownload: { downloadId: 5, url: "blob:https://a.test/1", startTime: "t" },
            },
            23: { replacesDownload: { downloadId: 5, url: "blob:https://a.test/1", extra: 1 } },
            24: { replacesDownload: { downloadId: "5", url: "blob:https://a.test/1" } },
            25: { replacesDownload: { downloadId: 5 } },
            26: { replacesDownload: { downloadId: 5, url: "u", startTime: 4 } },
            nope: { adopted: true },
            8: "not-a-record",
          },
        }),
      ),
    };

    await hydrateDownloads(state, storage);

    // Seeded by id, not active-first: the caps in memory and storage only agree
    // on which record is oldest when the Map's order is the numeric one.
    expect([...state.records.entries()]).toEqual([
      [7, { adopted: true }],
      [9, { filename: "valid.txt" }],
      [
        10,
        {
          adopted: true,
          pendingSourceSidecar: {
            sourceUrl: "https://example.com/source.png",
            title: "Gallery",
            pageUrl: "https://example.com/gallery/",
            menuItemId: "save-in-0",
            menuItemTitle: "Images",
          },
        },
      ],
      [11, {}],
      [12, {}],
      [13, {}],
      [14, {}],
      [
        15,
        {
          pendingHistoryMove: {
            historyId: "old-history",
            downloadId: 12,
          },
        },
      ],
      [16, { webhookDownloadId: 7 }],
      [17, {}],
      [18, {}],
      [19, {}],
      [20, { saveAsPrompted: true, askAboutExistingFile: true }],
      [21, {}],
      [22, { replacesDownload: { downloadId: 5, url: "blob:https://a.test/1", startTime: "t" } }],
      [23, { replacesDownload: { downloadId: 5, url: "blob:https://a.test/1" } }],
      [24, {}],
      [25, {}],
      [26, {}],
    ]);
  });

  test("download hydration accepts a versioned envelope", async () => {
    const state = { records: new Map(), hydration: null };
    const storage = {
      get: vi.fn(() =>
        Promise.resolve({ siDownloads: { version: 1, records: { 4: { adopted: true } } } }),
      ),
    };

    await hydrateDownloads(state, storage);
    expect(state.records.get(4)).toEqual({ adopted: true });
  });

  test("download hydration is idempotent and does not overwrite live records", async () => {
    const state = {
      records: new Map([[4, { filename: "live.txt" }]]),
      hydration: null,
    };
    const storage = {
      get: vi.fn(() =>
        Promise.resolve({ siDownloads: { 4: { filename: "stale.txt" }, 5: { adopted: true } } }),
      ),
    };

    const firstHydration = hydrateDownloads(state, storage);
    const secondHydration = hydrateDownloads(state, storage);
    expect(secondHydration).toBe(firstHydration);
    await firstHydration;

    expect(storage.get).toHaveBeenCalledOnce();
    expect(state.records.get(4)).toEqual({ filename: "live.txt" });
    expect(state.records.get(5)).toEqual({ adopted: true });
  });

  test("merging a versioned envelope preserves its records and persists the new record", async () => {
    const state = { records: new Map(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    let persisted: unknown = {
      version: 1,
      records: { 4: { adopted: true, historyEntryId: "h4" } },
    };
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn((value: Record<string, unknown>) => {
        persisted = value.siDownloads;
        return Promise.resolve();
      }),
    };

    await mergeDownload(state, writes, storage, 5, { adopted: true });
    const restarted = { records: new Map(), hydration: null };
    await hydrateDownloads(restarted, storage);

    expect([...restarted.records.entries()]).toEqual([
      [4, { adopted: true, historyEntryId: "h4" }],
      [5, { adopted: true }],
    ]);
  });

  test("download hydration preserves observed browser-download ownership", async () => {
    const state = { records: new Map(), hydration: null };
    const storage = {
      get: vi.fn(() =>
        Promise.resolve({
          siDownloads: { 8: { observedBrowserDownload: true, historyEntryId: "h8" } },
        }),
      ),
    };

    await hydrateDownloads(state, storage);

    expect(state.records.get(8)).toEqual({
      observedBrowserDownload: true,
      historyEntryId: "h8",
    });
  });

  test("persisted active download records are never evicted by the inactive-history cap", async () => {
    const state = { records: new Map(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    const oversized = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [index + 1, { adopted: true }]),
    );
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: oversized })),
      set: vi.fn<(value: Record<string, any>) => Promise<void>>().mockResolvedValue(),
    };

    await mergeDownload(state, writes, storage, 61, { adopted: true });

    const persisted = vi.mocked(storage.set).mock.calls[0]![0].siDownloads;
    expect(Object.keys(persisted)).toHaveLength(61);
    expect(persisted[1]).toEqual({ adopted: true });
    expect(persisted[61]).toEqual({ adopted: true });
  });

  test("pending History Move intent is never evicted as inactive state", async () => {
    const pendingHistoryMove = { historyId: "old-history", downloadId: 900 };
    const oversized: Record<string, any> = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [index + 1, { filename: `${index}.txt` }]),
    );
    oversized[1] = { pendingHistoryMove };
    const state = { records: new Map<number, any>(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    let persisted = oversized;
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn((value: Record<string, any>) => {
        persisted = value.siDownloads;
        return Promise.resolve();
      }),
    };

    await hydrateDownloads(state, storage);
    expect(state.records.get(1)).toEqual({ pendingHistoryMove });
    expect(state.records).toHaveLength(51);

    await mergeDownload(state, writes, storage, 61, { filename: "new.txt" });

    expect(state.records.get(1)).toEqual({ pendingHistoryMove });
    expect(persisted[1]).toEqual({ pendingHistoryMove });
    expect(state.records).toHaveLength(51);
    expect(Object.keys(persisted)).toHaveLength(51);
  });

  test("omits a data URL from both active memory and session storage", async () => {
    const state = { records: new Map(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    const dataUrl = `data:image/png;base64,${"A".repeat(4000)}`;
    let persisted: Record<string, any> = {};
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn((value: Record<string, any>) => {
        persisted = value.siDownloads;
        return Promise.resolve();
      }),
    };

    await mergeDownload(state, writes, storage, 70, {
      adopted: true,
      url: dataUrl,
      filename: "image.png",
    });

    expect(state.records.get(70)).toEqual({ adopted: true, filename: "image.png" });
    expect(persisted[70]).toEqual({ adopted: true, filename: "image.png" });
  });

  test("drops a legacy persisted data URL during hydration", async () => {
    const state = { records: new Map(), hydration: null };
    const storage = {
      get: vi.fn(() =>
        Promise.resolve({
          siDownloads: {
            71: {
              adopted: true,
              url: `data:image/png;base64,${"B".repeat(4000)}`,
              filename: "legacy.png",
            },
          },
        }),
      ),
    };

    await hydrateDownloads(state, storage);

    expect(state.records.get(71)).toEqual({ adopted: true, filename: "legacy.png" });
  });

  test("in-memory active download records are never evicted", async () => {
    const records = new Map(
      Array.from({ length: 50 }, (_, index) => [index + 1, { adopted: true }] as const),
    );
    const state = { records, hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    const storage = {
      get: vi.fn(() => Promise.resolve({})),
      set: vi.fn(() => Promise.resolve()),
    };

    await mergeDownload(state, writes, storage, 51, { adopted: true });

    expect(state.records).toHaveLength(51);
    expect(state.records.has(1)).toBe(true);
    expect(state.records.get(51)).toEqual({ adopted: true });
  });

  test("caps the oldest inactive records in memory and persisted session state", async () => {
    const records = new Map(
      Array.from({ length: 55 }, (_, index) => [index + 1, { filename: `${index}.txt` }] as const),
    );
    const state = { records, hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    const persisted = Object.fromEntries(records);
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn<(value: Record<string, any>) => Promise<void>>().mockResolvedValue(),
    };

    await mergeDownload(state, writes, storage, 56, { filename: "new.txt" });

    expect(state.records).toHaveLength(50);
    expect(state.records.has(1)).toBe(false);
    const stored = vi.mocked(storage.set).mock.calls[0]![0].siDownloads;
    expect(Object.keys(stored)).toHaveLength(50);
    expect(stored[1]).toBeUndefined();
    expect(stored[56]).toEqual({ filename: "new.txt" });
  });

  test("memory and storage cap the same record after a cold start", async () => {
    // Hydration seeds active records first, so one that later goes inactive
    // holds the Map's oldest slot. Memory caps by insertion order and storage
    // by numeric key, so the two would drop different records and leave
    // getDownload reading a record mergeDownload can no longer see.
    const persisted: Record<string, any> = Object.fromEntries(
      Array.from({ length: 50 }, (_, index) => [index + 1, { filename: `${index}.txt` }]),
    );
    persisted[100] = { adopted: true, filename: "inflight.txt" };
    const state = { records: new Map<number, any>(), hydration: null };
    const writes = { queues: new Map<string, Promise<unknown>>() };
    const storage = {
      get: vi.fn(() => Promise.resolve({ siDownloads: persisted })),
      set: vi.fn<(value: Record<string, any>) => Promise<void>>().mockResolvedValue(),
    };

    await hydrateDownloads(state, storage);
    // The download ends: adoption is cleared, so record 100 crosses to inactive
    // and the 51st inactive record trips the cap.
    await mergeDownload(state, writes, storage, 100, { adopted: false });

    const stored = vi.mocked(storage.set).mock.calls[0]![0].siDownloads;
    expect([...state.records.keys()].toSorted((a, b) => a - b)).toEqual(
      Object.keys(stored)
        .map(Number)
        .toSorted((a, b) => a - b),
    );
  });
});
