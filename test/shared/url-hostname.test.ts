import { urlHostname } from "../../src/shared/domain.ts";

const hostnameOf = (protocol: string, origin: string, hostname = "") =>
  urlHostname({ protocol, origin, hostname } as URL);

test("names the site behind a page's blob and never the extension", () => {
  expect(urlHostname(new URL("https://cdn.site.test/a"))).toBe("cdn.site.test");
  expect(urlHostname(new URL("blob:https://site.test/id"))).toBe("site.test");
  expect(urlHostname(new URL("blob:null/id"))).toBe("");
  // Node reports "null" for this origin; Firefox reports the extension's own.
  expect(hostnameOf("blob:", "moz-extension://9fd0ad8c")).toBe("");
});
