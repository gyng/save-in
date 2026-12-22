// @vitest-environment jsdom
import {
  fetchedMedia,
  isFetchedMedia,
  lazyMediaOf,
  metadataMediaOf,
} from "../../src/content/declared-media.ts";
import { collectPageSourceCandidates } from "../../src/content/source-panel-model.ts";

const element = (html: string): Element => {
  document.body.innerHTML = html;
  return document.body.firstElementChild!;
};
const urls = (media: Array<{ url: string }>) => media.map(({ url }) => url);
const jsonLd = (data: unknown) =>
  element(`<script type="application/ld+json">${JSON.stringify(data)}</script>`);

test("a media element's data attributes count when they name a media file", () => {
  const video = element(
    `<video data-src="/lazy.mp4" data-hd=" https://cdn.test/hd.webm?x=1 " data-id="42" data-poster="/p.jpg"></video>`,
  );
  expect(lazyMediaOf(video)).toEqual([
    { url: "http://localhost/lazy.mp4", kind: "video", playable: true },
    { url: "https://cdn.test/hd.webm?x=1", kind: "video", playable: true },
  ]);
});

test("a wrapper counts only by names that mean media", () => {
  expect(
    urls(lazyMediaOf(element(`<div data-video-url="/a.m3u8" data-other="/b.mp4"></div>`))),
  ).toEqual(["http://localhost/a.m3u8"]);
});

test.each(["", "/a b.mp4", "ftp://x.test/a.mp4", "https://[bad/a.mp4", `/${"a".repeat(5000)}.mp4`])(
  "ignores an unusable address %#",
  (value) => {
    const video = element("<video></video>");
    video.setAttribute("data-src", value);
    expect(lazyMediaOf(video)).toEqual([]);
  },
);

test("reads share metadata only when it names a file rather than a player page", () => {
  expect(
    metadataMediaOf(element(`<meta property="og:video" content="https://cdn.test/a.avi">`)),
  ).toEqual([{ url: "https://cdn.test/a.avi", kind: "video", playable: false }]);
  expect(
    metadataMediaOf(element(`<meta property="og:video:url" content="https://site.test/embed/1">`)),
  ).toEqual([]);
  expect(
    urls(metadataMediaOf(element(`<link itemprop="contentUrl" href="https://cdn.test/a.mp3">`))),
  ).toEqual(["https://cdn.test/a.mp3"]);
});

test("reads nested structured data and gives up on oversized or broken data", () => {
  const graph = {
    "@graph": [
      { "@type": "VideoObject", contentUrl: "/deep.mp4", embedUrl: "/player" },
      { contentUrl: "/page" },
      { video: { contentUrl: ["not-a-string"] }, name: null },
    ],
  };
  expect(urls(metadataMediaOf(jsonLd(graph)))).toEqual(["http://localhost/deep.mp4"]);
  expect(metadataMediaOf(jsonLd([{ contentUrl: "/a.mp4", pad: "x".repeat(300_000) }]))).toEqual([]);
  expect(
    metadataMediaOf(
      jsonLd([{ contentUrl: "/a.mp4" }, ...Array.from({ length: 3000 }, () => ({}))]),
    ),
  ).toEqual([]);
  expect(metadataMediaOf(element(`<script type="application/ld+json">{oops</script>`))).toEqual([]);
});

test("fetched files are media, a stream's pieces are not", () => {
  expect(isFetchedMedia("https://cdn.test/a.mp4?sig=1")).toBe(true);
  expect(isFetchedMedia("https://cdn.test/proxy?file=a.m3u8")).toBe(true);
  expect(isFetchedMedia("https://cdn.test/piece1.aac")).toBe(false);
  expect(isFetchedMedia("https://cdn.test/piece1.ts")).toBe(false);
  expect(isFetchedMedia("https://cdn.test/app.js")).toBe(false);

  const pieces = Array.from({ length: 13 }, (_value, index) => ({
    name: `https://cdn.test/pieces/${index}.mp4`,
  }));
  const found = fetchedMedia([
    ...pieces,
    { name: "https://cdn.test/pieces/all.m3u8" },
    { name: "https://cdn.test/song.mp3" },
  ]);
  expect(found.map(({ entry, kind }) => [entry.name, kind])).toEqual([
    ["https://cdn.test/pieces/all.m3u8", "stream"],
    ["https://cdn.test/song.mp3", "audio"],
  ]);
});

test("a stream's last remaining pieces do not become files", () => {
  const streamFolders = new Set<string>();
  const pieces = (folder: string, count: number) =>
    Array.from({ length: count }, (_value, index) => ({
      name: `https://cdn.test/${folder}/${index}.mp4`,
    }));
  expect(fetchedMedia(pieces("a", 13), streamFolders)).toEqual([]);
  expect(fetchedMedia(pieces("a", 3), streamFolders)).toEqual([]);
  expect(fetchedMedia(pieces("b", 3), streamFolders)).toHaveLength(3);

  for (let index = 0; index < 256; index += 1) {
    fetchedMedia(pieces(`more-${index}`, 13), streamFolders);
  }
  expect(streamFolders.size).toBeLessThanOrEqual(256);
});

test("the collector lists declared media unless its caller only takes shown media", () => {
  document.body.innerHTML = `
    <meta property="og:video" content="/og.mp4">
    <video><source data-src="/lazy.mp4"></video>`;
  const options = { includeBackgrounds: false, resourceHints: false };
  const found = collectPageSourceCandidates(document, options, new Map());
  expect(urls(found)).toEqual(["http://localhost/lazy.mp4", "http://localhost/og.mp4"]);
  expect(found[0]!.element).toBe(document.querySelector("video"));
  expect(
    collectPageSourceCandidates(document, { ...options, includeDeclared: false }, new Map()),
  ).toEqual([]);
});
