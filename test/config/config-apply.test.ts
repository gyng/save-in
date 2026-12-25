import { applyConfigSerialized } from "../../src/background/config-apply.ts";
import { OptionsManagement, seedOptions } from "../../src/config/option.ts";
import { options } from "../../src/config/options-data.ts";

beforeAll(() => seedOptions());

test("rejects object-like values before writing configuration", async () => {
  const storage = { get: vi.fn(), set: vi.fn() };
  const reset = vi.fn();

  const result = await applyConfigSerialized(
    { queue: Promise.resolve() },
    storage,
    { paths: null },
    undefined,
    reset,
  );

  expect(OptionsManagement.OPTION_KEYS.some(({ name }) => name === "paths")).toBe(true);
  expect(result).toEqual({
    applied: {},
    rejected: [{ name: "paths", reason: "expected a string or number" }],
  });
  expect(storage.set).not.toHaveBeenCalled();
  expect(reset).not.toHaveBeenCalled();
});

test("rejects values when schema normalization throws", async () => {
  const definition = OptionsManagement.OPTION_KEYS.find(({ name }) => name === "filenamePatterns");
  if (!definition || !("onSave" in definition)) throw new Error("test option is unavailable");
  vi.spyOn(definition, "onSave").mockImplementation(() => {
    throw new Error("bad normalization");
  });

  const result = await applyConfigSerialized(
    { queue: Promise.resolve() },
    { get: vi.fn(), set: vi.fn() },
    { filenamePatterns: "matcher" },
    undefined,
    vi.fn(),
  );

  expect(result).toEqual({
    applied: {},
    rejected: [{ name: "filenamePatterns", reason: "invalid value" }],
  });
});

test("persists exact whole-millisecond long-press durations", async () => {
  const storage = { get: vi.fn(), set: vi.fn(async () => undefined) };
  const apply = (contentClickToSaveLongPressMs: unknown) =>
    applyConfigSerialized(
      { queue: Promise.resolve() },
      storage,
      { contentClickToSaveLongPressMs },
      undefined,
      vi.fn(async () => undefined),
    );

  await expect(apply("501")).resolves.toEqual({
    applied: { contentClickToSaveLongPressMs: 501 },
    rejected: [],
  });
  expect(storage.set).toHaveBeenCalledWith({ contentClickToSaveLongPressMs: 501 });

  for (const value of [500.5, "749.6", 249, 2001]) {
    await expect(apply(value)).resolves.toEqual({
      applied: {},
      rejected: [{ name: "contentClickToSaveLongPressMs", reason: "invalid value" }],
    });
  }
  expect(storage.set).toHaveBeenCalledTimes(1);
});

test("accepts only a known image conversion format", async () => {
  const storage = { get: vi.fn(), set: vi.fn(async () => undefined) };
  const apply = (convertImages: unknown) =>
    applyConfigSerialized(
      { queue: Promise.resolve() },
      storage,
      { convertImages },
      undefined,
      vi.fn(async () => undefined),
    );
  await expect(apply("png")).resolves.toMatchObject({ rejected: [] });
  await expect(apply("avif")).resolves.toMatchObject({
    rejected: [{ name: "convertImages", reason: "invalid value" }],
  });
});

test("accepts only a JPEG quality from 1 to 100", async () => {
  const storage = { get: vi.fn(), set: vi.fn(async () => undefined) };
  const apply = (convertImagesQuality: unknown) =>
    applyConfigSerialized(
      { queue: Promise.resolve() },
      storage,
      { convertImagesQuality },
      undefined,
      vi.fn(async () => undefined),
    );

  await expect(apply("80")).resolves.toEqual({
    applied: { convertImagesQuality: 80 },
    rejected: [],
  });
  for (const value of [0, 101, "", "high"]) {
    await expect(apply(value)).resolves.toEqual({
      applied: {},
      rejected: [{ name: "convertImagesQuality", reason: "invalid value" }],
    });
  }
});

test("rejects unsafe automatic rules before writing configuration", async () => {
  const storage = { get: vi.fn(), set: vi.fn() };
  const reset = vi.fn();

  const result = await applyConfigSerialized(
    { queue: Promise.resolve() },
    storage,
    {
      autoDownloadRules: "pageurl: .*\nsourceurl: .*\ninto: automatic/",
    },
    undefined,
    reset,
  );

  expect(result).toEqual({
    applied: {},
    rejected: [{ name: "autoDownloadRules", reason: "invalid value" }],
  });
  expect(storage.set).not.toHaveBeenCalled();
  expect(reset).not.toHaveBeenCalled();
});

test("rejects CSS matcher configurations larger than the attestation boundary", async () => {
  const storage = { get: vi.fn(), set: vi.fn() };
  const reset = vi.fn();
  const filenamePatterns = Array.from(
    { length: 257 },
    (_value, index) => `css: .item-${index}\ninto: item-${index}/`,
  ).join("\n\n");

  const result = await applyConfigSerialized(
    { queue: Promise.resolve() },
    storage,
    { filenamePatterns },
    undefined,
    reset,
  );

  expect(result).toEqual({
    applied: {},
    rejected: [{ name: "filenamePatterns", reason: "invalid value" }],
  });
  expect(storage.set).not.toHaveBeenCalled();
  expect(reset).not.toHaveBeenCalled();
});

test("continues serialized writes after an earlier write rejected", async () => {
  const storage = { get: vi.fn(), set: vi.fn(() => Promise.resolve()) };
  const reset = vi.fn(() => Promise.resolve());
  const state = { queue: Promise.reject(new Error("previous write failed")) as Promise<unknown> };

  await expect(
    applyConfigSerialized(state, storage, { paths: "images" }, undefined, reset),
  ).resolves.toEqual({ applied: { paths: "images" }, rejected: [] });
  expect(storage.set).toHaveBeenCalledWith({ paths: "images" });
  expect(reset).toHaveBeenCalledOnce();
});

test("expands the legacy combined routing mode at the configuration boundary", async () => {
  const storage = { get: vi.fn(), set: vi.fn(() => Promise.resolve()) };
  const reset = vi.fn(() => Promise.resolve());

  const result = await applyConfigSerialized(
    { queue: Promise.resolve() },
    storage,
    { routeExclusive: true },
    undefined,
    reset,
  );

  expect(result).toEqual({
    applied: {
      routeExclusive: false,
      routeHideFolderChoices: true,
      routeSkipUnmatched: true,
    },
    rejected: [],
  });
  expect(storage.set).toHaveBeenCalledWith(result.applied);
});

test("does not overwrite explicit split routing behavior", async () => {
  const storage = { get: vi.fn(), set: vi.fn(() => Promise.resolve()) };

  const result = await applyConfigSerialized(
    { queue: Promise.resolve() },
    storage,
    {
      routeExclusive: false,
      routeHideFolderChoices: true,
      routeSkipUnmatched: false,
    },
    undefined,
    vi.fn(() => Promise.resolve()),
  );

  expect(result.applied).toEqual({
    routeExclusive: false,
    routeHideFolderChoices: true,
    routeSkipUnmatched: false,
  });
});

test("leaves split routing behavior alone when the legacy mode is already off", async () => {
  const storage = { get: vi.fn(), set: vi.fn(() => Promise.resolve()) };

  const result = await applyConfigSerialized(
    { queue: Promise.resolve() },
    storage,
    { routeExclusive: false },
    undefined,
    vi.fn(() => Promise.resolve()),
  );

  // Only a combined mode that is on carries behavior to split. APPLY_CONFIG is
  // partial and its result is written straight to storage, so expanding the
  // default here would clear whichever split option the user had set without
  // the caller ever naming it. The stored-profile migration agrees: it acts on
  // routeExclusive === true alone.
  expect(result.applied).toEqual({ routeExclusive: false });
  expect(storage.set).toHaveBeenCalledWith({ routeExclusive: false });
});

test("decides an http webhook endpoint by the policy the same write leaves in place", async () => {
  let stored: Record<string, unknown> = {};
  const storage = { get: vi.fn(async () => stored), set: vi.fn(async () => undefined) };
  const apply = (config: Record<string, unknown>) =>
    applyConfigSerialized({ queue: Promise.resolve() }, storage, config, undefined, vi.fn());

  // Untrusted configuration naming a plaintext endpoint without asking for one.
  expect(await apply({ webhookUrl: "http://hooks.example/save" })).toEqual({
    applied: {},
    rejected: [{ name: "webhookUrl", reason: "invalid value" }],
  });

  // The same list is accepted when the write that carries it also allows it, so
  // importing a profile does not depend on which key is read first.
  expect(
    await apply({ webhookUrl: "http://hooks.example/save", webhookAllowInsecure: true }),
  ).toEqual({
    applied: { webhookUrl: "http://hooks.example/save", webhookAllowInsecure: true },
    rejected: [],
  });

  // And when the flag is already stored rather than named again -- read from
  // storage, because a worker woken by this message has not loaded options yet.
  options.webhookAllowInsecure = false;
  stored = { webhookAllowInsecure: true };
  expect(await apply({ webhookUrl: "http://hooks.example/save" })).toEqual({
    applied: { webhookUrl: "http://hooks.example/save" },
    rejected: [],
  });
  expect(storage.get).toHaveBeenLastCalledWith("webhookAllowInsecure");

  // Allowing http is not allowing everything.
  expect(await apply({ webhookUrl: "ftp://hooks.example/save" })).toEqual({
    applied: {},
    rejected: [{ name: "webhookUrl", reason: "invalid value" }],
  });

  // A malformed stored flag is not an allowance.
  stored = { webhookAllowInsecure: "true" };
  expect(await apply({ webhookUrl: "http://hooks.example/save" })).toEqual({
    applied: {},
    rejected: [{ name: "webhookUrl", reason: "invalid value" }],
  });

  // Tightening the setting is never the write that fails, whatever is stored.
  stored = { webhookAllowInsecure: true };
  storage.get.mockClear();
  expect(await apply({ webhookAllowInsecure: false })).toEqual({
    applied: { webhookAllowInsecure: false },
    rejected: [],
  });
  // A write that names no endpoint does not read the stored flag.
  expect(storage.get).not.toHaveBeenCalled();
});
