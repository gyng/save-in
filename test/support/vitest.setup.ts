import {
  createChromeTestHost,
  createFirefoxTestHost,
  installHostProperty,
} from "./webextension-host.fixture.ts";

// These tests wait on local promises and mocked browser callbacks, not external
// services. Vitest's 50 ms polling default dominates their actual work.
const vitestWaitFor = vi.waitFor.bind(vi);
vi.waitFor = (callback, options = {}) =>
  vitestWaitFor(
    callback,
    typeof options === "number" ? { interval: 1, timeout: options } : { interval: 1, ...options },
  );

// Pure suites need neither host. Install a normal writable property on the
// first read or assignment, so a test replacing a host never builds its mocks.
const installLazyHost = (name: "browser" | "chrome", create: () => unknown) => {
  const set = (value: unknown) =>
    Object.defineProperty(globalThis, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    get() {
      const host = create();
      set(host);
      return host;
    },
    set,
  });
};
installLazyHost("browser", createFirefoxTestHost);
installLazyHost("chrome", createChromeTestHost);
installHostProperty(globalThis, "SAVE_IN_CONTENT_E2E", true);

// Node 26 exposes an unavailable Web Storage getter in some WSL hosts. Do not
// invoke that getter: DOM suites only need this deterministic synchronous
// storage contract.
if (typeof document !== "undefined") {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => values.set(key, String(value)),
  };
  // Vitest 5's jsdom exposes localStorage as a getter-only accessor, so
  // replace the property rather than assigning through it.
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    enumerable: true,
    value: storage,
    writable: true,
  });
}
