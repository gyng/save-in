// @vitest-environment jsdom
import {
  composedClosest,
  composedContains,
  openShadowRoots,
} from "../../src/content/open-shadow-roots.ts";

afterEach(() => (document.body.innerHTML = ""));

const host = (parent: ParentNode, id = "") => {
  const element = Object.assign(document.createElement("div"), { id });
  parent.append(element);
  return element.attachShadow({ mode: "open" });
};

test("finds nested open roots, including the scanned element's own", () => {
  const outer = host(document.body);
  const inner = host(outer);
  expect(openShadowRoots(document)).toEqual([outer, inner]);
  expect(openShadowRoots(outer.host)).toEqual([outer, inner]);
});

test("skips closed roots and Page Sources itself", () => {
  document.body.append(document.createElement("div"));
  document.body.firstElementChild!.attachShadow({ mode: "closed" });
  host(document.body, "save-in-source-panel");
  expect(openShadowRoots(document)).toEqual([]);
});

test("bounds how many roots one page can add", () => {
  for (let index = 0; index < 2050; index += 1) host(document.body);
  expect(openShadowRoots(document)).toHaveLength(2048);
});

test("containment and closest cross shadow boundaries", () => {
  document.body.innerHTML = "<main></main><aside></aside>";
  const image = document.createElement("img");
  host(document.querySelector("main")!).append(image);
  expect(composedContains(document.querySelector("main")!, image)).toBe(true);
  expect(composedContains(document.querySelector("aside")!, image)).toBe(false);
  expect(composedClosest(image, "main")).toBe(document.querySelector("main"));
  expect(composedClosest(image, "aside")).toBeNull();
});
