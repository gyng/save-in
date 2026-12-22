// @vitest-environment jsdom
import { createBlobMediaProbe } from "../../src/content/blob-media-probe.ts";

const player = (url: string, tag: "video" | "audio" = "video", readyState = 1) => {
  const element = document.createElement(tag);
  Object.defineProperties(element, {
    currentSrc: { value: url, configurable: true },
    readyState: { value: readyState, configurable: true },
  });
  return element;
};

const captureProbes = () => {
  const probes: HTMLMediaElement[] = [];
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const create = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
    const element = create(tag);
    if (element instanceof HTMLMediaElement) probes.push(element);
    return element;
  });
  return probes;
};

afterEach(() => vi.restoreAllMocks());

test("a blob address that opens again is a file", () => {
  const element = player("blob:http://localhost/file");
  const probes = captureProbes();
  const onChange = vi.fn();
  const probe = createBlobMediaProbe(onChange);
  const source = { url: "blob:http://localhost/file", element };

  expect(probe.stateOf(source)).toBe("unchecked");
  expect(probe.stateOf(source)).toBe("unchecked");
  expect(probes).toHaveLength(1);
  probes[0]!.dispatchEvent(new Event("loadedmetadata"));

  expect(onChange).toHaveBeenCalledTimes(1);
  expect(probe.stateOf(source)).toBeUndefined();
  expect(probes[0]!.hasAttribute("src")).toBe(false);
});

test("a blob address that refuses to open again is a player's stream", () => {
  const element = player("blob:http://localhost/mse", "audio");
  const probes = captureProbes();
  const onChange = vi.fn();
  const probe = createBlobMediaProbe(onChange);
  const source = { url: "blob:http://localhost/mse", element };

  probe.stateOf(source);
  expect(probes[0]).toBeInstanceOf(HTMLAudioElement);
  probes[0]!.dispatchEvent(new Event("error"));
  probes[0]!.dispatchEvent(new Event("loadedmetadata"));

  expect(onChange).toHaveBeenCalledTimes(1);
  expect(probe.stateOf(source)).toBe("stream");
});

test("a player that has not opened its address yet is never probed", () => {
  const element = player("blob:http://localhost/mse", "video", 0);
  const probes = captureProbes();
  const onChange = vi.fn();
  const probe = createBlobMediaProbe(onChange);
  const source = { url: "blob:http://localhost/mse", element };

  expect(probe.stateOf(source)).toBe("unchecked");
  expect(probe.stateOf(source)).toBe("unchecked");
  expect(probes).toHaveLength(0);

  element.dispatchEvent(new Event("loadedmetadata"));
  expect(onChange).toHaveBeenCalledTimes(1);
  probe.dispose();
  element.dispatchEvent(new Event("loadedmetadata"));
  expect(onChange).toHaveBeenCalledTimes(1);
});

test("ordinary addresses and links are not blob media", () => {
  const probe = createBlobMediaProbe(vi.fn());
  expect(
    probe.stateOf({ url: "https://site.test/a.mp4", element: player("https://site.test/a.mp4") }),
  ).toBeUndefined();
  expect(
    probe.stateOf({ url: "blob:http://localhost/x", element: document.createElement("a") }),
  ).toBeUndefined();
});

test("a page cannot make the probe open unlimited media, and disposing stops the rest", () => {
  const probes = captureProbes();
  const onChange = vi.fn();
  const probe = createBlobMediaProbe(onChange);
  const players = Array.from({ length: 40 }, (_value, index) => {
    const url = `blob:http://localhost/${index}`;
    return { url, element: player(url) };
  });
  probes.length = 0;
  players.forEach((source) => expect(probe.stateOf(source)).toBe("unchecked"));
  expect(probes).toHaveLength(32);
  probes[0]!.dispatchEvent(new Event("error"));
  players.forEach((source) => probe.stateOf(source));
  expect(probes).toHaveLength(33);
  onChange.mockClear();

  probe.dispose();
  expect(probes.every((element) => !element.hasAttribute("src"))).toBe(true);
  probes[1]!.dispatchEvent(new Event("error"));
  expect(onChange).not.toHaveBeenCalled();
});

test("a player that moves on to another address is checked again", () => {
  const element = player("blob:http://localhost/one");
  const probes = captureProbes();
  const probe = createBlobMediaProbe(vi.fn());
  probe.stateOf({ url: "blob:http://localhost/one", element });
  probes[0]!.dispatchEvent(new Event("error"));
  Object.defineProperty(element, "currentSrc", { value: "blob:http://localhost/two" });
  expect(probe.stateOf({ url: "blob:http://localhost/two", element })).toBe("unchecked");
  expect(probes).toHaveLength(2);
});
