import {
  FRAME_SOURCE_LIMIT,
  isFrameSourcesRequest,
  normalizeFrameSources,
  parseFrameSourcesReport,
} from "../../src/shared/frame-sources.ts";

test("keeps only well-formed media from a frame, whatever the frame sends", () => {
  const video = { url: "https://cdn.test/a.mp4", kind: "video" };
  expect(
    normalizeFrameSources([
      { ...video, bytes: 12, streaming: true, title: "ignored" },
      { ...video, bytes: -1, streaming: "yes" },
      { ...video, kind: "image" },
      { ...video, url: "javascript:alert(1)" },
      { ...video, url: 3 },
      { ...video, url: `https://cdn.test/${"a".repeat(5000)}` },
      null,
    ]),
  ).toEqual([{ ...video, bytes: 12, streaming: true }, video]);
  expect(normalizeFrameSources("nope")).toEqual([]);
  expect(normalizeFrameSources(Array.from({ length: 500 }, () => video))).toHaveLength(
    FRAME_SOURCE_LIMIT,
  );
});

test("validates requests and reports", () => {
  expect(isFrameSourcesRequest({ active: true, token: 1, live: false })).toBe(true);
  expect(isFrameSourcesRequest({ active: true, token: 1, live: 1 })).toBe(false);
  expect(isFrameSourcesRequest({ active: true, token: "1" })).toBe(false);
  expect(isFrameSourcesRequest(null)).toBe(false);
  expect(
    parseFrameSourcesReport({ frameId: 2, frameUrl: "https://f.test/", token: 1, sources: [] }),
  ).toEqual({ frameId: 2, frameUrl: "https://f.test/", token: 1, sources: [], embeds: false });
  expect(parseFrameSourcesReport({ frameId: 2, token: 1 })).toBeNull();
});
