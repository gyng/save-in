import type { PageSourceKind } from "../shared/page-source.ts";
import { isStringKeyedRecord } from "../shared/util.ts";

// Media a page names without embedding it: links, lazy-loading attributes,
// share metadata, and files its scripts fetch. Nothing here has been opened by
// the browser, so the file extension is the only evidence of what it is.

export const sourceKindOfPath = (path: string): PageSourceKind =>
  /\.(?:png|jpe?g|gif|webp|svg|avif)$/i.test(path)
    ? "image"
    : /\.(?:mp4|m4v|webm|ogv|mov|mkv|avi|mpe?g|3gp|wmv|flv)$/i.test(path)
      ? "video"
      : /\.(?:mp3|ogg|oga|opus|wav|m4a|aac|weba|wma|flac)$/i.test(path)
        ? "audio"
        : /\.(?:m3u8|mpd)$/i.test(path)
          ? "stream"
          : path.toLowerCase().endsWith(".pdf")
            ? "document"
            : "link";

// Media the browser cannot play still counts as media, but gets a plain icon,
// and stays out of automatic saves, which take previewable media only.
export const isPlayablePath = (path: string): boolean =>
  !/\.(?:avi|mpe?g|wmv|flv|wma)$/i.test(path);

type TimedMediaKind = "video" | "audio" | "stream";
type DeclaredMedia = { url: string; kind: TimedMediaKind; playable: boolean };

const DECLARED_URL_LENGTH_LIMIT = 4096;

const declaredMedia = (value: string | null | undefined): DeclaredMedia | null => {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > DECLARED_URL_LENGTH_LIMIT || /\s/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed, document.baseURI);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const kind = sourceKindOfPath(url.pathname);
    return kind === "video" || kind === "audio" || kind === "stream"
      ? { url: url.href, kind, playable: isPlayablePath(url.pathname) }
      : null;
  } catch {
    return null;
  }
};

// Wrapper elements need a name that says "media"; a media element's own data
// attributes do not, because the extension already decides.
export const LAZY_MEDIA_ATTRIBUTES = [
  "data-src",
  "data-video",
  "data-video-src",
  "data-video-url",
  "data-mp4",
];
export const LAZY_MEDIA_SELECTOR = [
  "video",
  "audio",
  "source",
  ...LAZY_MEDIA_ATTRIBUTES.map((name) => `[${name}]`),
].join(",");

export const lazyMediaOf = (element: Element): DeclaredMedia[] => {
  const names = element.matches("video, audio, source")
    ? element.getAttributeNames().filter((name) => name.startsWith("data-"))
    : LAZY_MEDIA_ATTRIBUTES;
  return names.flatMap((name) => declaredMedia(element.getAttribute(name)) ?? []);
};

const STRUCTURED_DATA = 'script[type="application/ld+json"]';
export const MEDIA_METADATA_SELECTOR = [
  ...["video", "audio"].flatMap((kind) =>
    ["", ":url", ":secure_url"].map((suffix) => `meta[property="og:${kind}${suffix}"]`),
  ),
  'meta[name="twitter:player:stream"]',
  'meta[itemprop="contentUrl"]',
  'link[itemprop="contentUrl"]',
  STRUCTURED_DATA,
].join(",");

// Pages write this data, so neither its size nor its nesting can be trusted.
const STRUCTURED_DATA_CHARACTER_LIMIT = 256 * 1024;
const STRUCTURED_DATA_NODE_LIMIT = 2000;

const structuredMedia = (source: string): DeclaredMedia[] => {
  if (source.length > STRUCTURED_DATA_CHARACTER_LIMIT) return [];
  const pending: unknown[] = [];
  try {
    pending.push(JSON.parse(source));
  } catch {
    return [];
  }
  const found: DeclaredMedia[] = [];
  for (let visited = 0; pending.length > 0 && visited < STRUCTURED_DATA_NODE_LIMIT; visited += 1) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const child of node.slice(0, STRUCTURED_DATA_NODE_LIMIT)) pending.push(child);
    } else if (isStringKeyedRecord(node)) {
      for (const [key, child] of Object.entries(node)) {
        const media = key === "contentUrl" && typeof child === "string" && declaredMedia(child);
        if (media) found.push(media);
        else if (typeof child === "object") pending.push(child);
      }
    }
  }
  return found;
};

export const metadataMediaOf = (element: Element): DeclaredMedia[] =>
  element.matches(STRUCTURED_DATA)
    ? structuredMedia(String(element.textContent))
    : [declaredMedia(element.getAttribute("content") ?? element.getAttribute("href")) ?? []].flat();

// Playlists are also recognised in a query, where proxies put the real address.
// A stream's own .aac pieces would each look like a song.
const fetchedMediaKind = (url: string): TimedMediaKind | null => {
  if (/\.(?:m3u8|mpd)(?:$|[?#])/i.test(url)) return "stream";
  const media = declaredMedia(url);
  return media && media.kind !== "stream" && !/\.aac(?:$|[?#])/i.test(url) ? media.kind : null;
};

export const isFetchedMedia = (url: string): boolean => fetchedMediaKind(url) !== null;

// Players that fetch a video in numbered pieces fill one folder with them. No
// piece plays alone, so a busy folder is a stream and not a collection.
const FETCHED_FOLDER_LIMIT = 12;
const STREAM_FOLDER_LIMIT = 256;

export const fetchedMedia = <Entry extends { name: string }>(
  entries: Iterable<Entry>,
  // Folders already known to hold pieces; a caller that keeps it remembers them.
  streamFolders = new Set<string>(),
): Array<{ entry: Entry; kind: TimedMediaKind }> => {
  const found: Array<{ entry: Entry; kind: TimedMediaKind; folder: string }> = [];
  const files = new Map<string, number>();
  for (const entry of entries) {
    const kind = fetchedMediaKind(entry.name);
    if (!kind) continue;
    const folder = entry.name.replace(/[?#].*$/, "").replace(/[^/]*$/, "");
    if (kind !== "stream") files.set(folder, (files.get(folder) ?? 0) + 1);
    found.push({ entry, kind, folder });
  }
  files.forEach((count, folder) => {
    if (count <= FETCHED_FOLDER_LIMIT) return;
    if (streamFolders.size >= STREAM_FOLDER_LIMIT) streamFolders.clear();
    streamFolders.add(folder);
  });
  return found.filter(({ kind, folder }) => kind === "stream" || !streamFolders.has(folder));
};
