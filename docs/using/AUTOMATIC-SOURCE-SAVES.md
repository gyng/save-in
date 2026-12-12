# Automatic source saves

Save In can automatically save newly discovered page sources through the same
**Routing rules** used for interactive saves. The feature is disabled by
default. Automatic rules live in `filenamePatterns`, appear in **Text** and
**Visual** modes under **Routing rules**, and are marked **Automatic source** in
Visual mode.

## Set up an automatic rule

1. Open **Options → Page Sources → Automatically save page sources**.
2. Choose the safety controls, but leave **Save matches automatically** off
   while preparing the rule.
3. Select **Open routing rules** and switch to **Visual** if needed.
4. Select **Add automation rule**. Save In inserts a disabled starter rule.
5. Replace the example page and source conditions, choose the destination,
   enable the rule, and select **Apply**.
6. Return to Page Sources and open **Preview automatic saves**. Select a regular tab and check the projected paths.
7. Enable **Save matches automatically**.

As a shortcut, open a source row's actions and select **Create automatic
rule**. Save In opens a disabled draft in the shared rule editor, scoped to the
page root domain, source root domain, and source kind. Review its destination,
enable it, and select **Apply** before turning on automatic saves.

For example, this rule saves JPEG, PNG, and WebP images discovered on one site:

```text
context: ^auto$
pagedomain: ^gallery\.example\.com$
sourcekind: ^image$
sourceurl/i: \.(?:jpe?g|png|webp)(?:[?#].*)?$
into: automatic/:pagedomain:/
```

The `into:` value uses the normal routing path and variable syntax. A trailing
slash preserves the resolved source filename. Rules can instead rename the file
with variables such as `:filename:`, `:pagedomain:`, or date components.

An automatic exclusion rule uses `exclude: true` instead of `into:`. It must
keep the same explicit automatic context, page matcher, and source matcher as
an automatic save rule. A matching exclusion is terminal: that source is not
saved, later rules are ignored for it, and it does not consume the page's save
limit. Automatic rules cannot use `after: close-tab` because discovery is unattended
and may match many sources from one page.

An automatic rule may also carry a `fetch:` clause. When the rule matches, Save
In downloads from the expanded template instead of the discovered source URL —
for example, to save the original-resolution asset behind a preview the page
linked to — while `into:` still chooses the destination and filename. The
rewrite applies to unattended saves the same way it applies to interactive
ones; see [Integrations](../integrating/INTEGRATIONS.md#config-messages) for the clause's
syntax and error identifiers.

A `rename:` clause (`find -> replacement`) also applies to unattended saves the
same way it applies to interactive ones: after the filename fully resolves and
before length limits, the matched rule's transform edits the final filename
component without touching its folders. See
[Integrations](../integrating/INTEGRATIONS.md#config-messages) for the clause's syntax and
error identifiers.

## Preview a tab and check its allowance

Open **Preview automatic saves** and choose an HTTP or HTTPS tab. Private tabs and
pages on the general disable list are omitted. The preview uses saved rules and
can run while automatic saving is off or paused. In that case **Would save**
shows what enabling or resuming would allow. Select **Refresh** after changing
settings, navigating, or waiting for the next allowance.

The preview reads the page, including text requested by applicable rules. It
shows up to 500 candidates within a size limit, groups repeated addresses and
explains skips. Background images, playlist hints and buffered script media
depend on the corresponding scan settings. The two remaining counts describe
the current visit and this site's allowance in the tab before projected saves.
The estimated time for another tab slot assumes no further saves. The visit
limit still applies.

Previewing does not download files, spend allowance or advance counters.
Server filenames, content-dependent variables, counters, existing files and
changes on a live page can affect actual results. If History blocks a duplicate,
choose **Download again with Save As** on that row to request a separate copy.

## Pause automatic saves for one site

Under **Page Sources**, enter a match pattern such as `*://example.com/*`
in **Pause automatic saves on these sites**. Use one pattern per line.
Removing a line resumes discovery on open pages without repeating earlier
saves from this visit. An invalid pattern pauses automation everywhere until
corrected. Manual saves and the picker still follow their own settings.
The separate option to disable all page features takes precedence.

## Matching rules

Automatic discovery supplies the synthetic routing context `AUTO`. The
`context:` matcher normalizes contexts to lowercase, so the canonical opt-in is:

```text
context: ^auto$
```

Use `context: auto` with page and source conditions to match automatic
downloads. The first matching rule either sets the save location or, when it
ends with `exclude: true`, stops processing without saving. Excluded candidates
do not consume the per-page limit. Automatic rules cannot use `after: close-tab`.
See [Routing actions](ROUTING-ACTIONS.md) for the ordering and action contracts.

Save In deliberately ignores ordinary routing rules during automatic discovery,
including broad rules such as `context: .*`. An automatic rule must explicitly
mention `auto` in its context pattern and must contain both:

- a page condition: `pageurl:`, `pagedomain:`, or `pagerootdomain:`; and
- a source condition: `sourceurl:`, `sourcedomain:`, `sourcerootdomain:`,
  `sourcekind:`, `mediatype:`, `fileext:`, `urlfileext:`, or `css:`.

Invalid automatic rules are rejected by the normal routing validator. Among
valid automatic rules, the first complete match owns the destination. Ordinary
and automatic rules may be interleaved in the same editor without ordinary
rules becoming eligible for unattended saves.

`css:` takes a CSS selector rather than a regular expression. It matches the
page element that discovered a candidate; multiple `css:` clauses must match
the same element, while a comma-separated selector list uses normal CSS OR
semantics. Resource-timing hints have no originating element and cannot match
this condition.

`pagetext:` also takes a CSS selector, but reads the page rather than the
candidate: it matches when the top-level page has an element for the selector
that contains text, and `:pagetext:` names the save after that text. It is a
page condition in spirit but does not replace the required `pageurl:`,
`pagedomain:`, or `pagerootdomain:` clause. See
[Naming a save after text on its page](DESTINATION-AND-SOURCE-WORKFLOWS.md#naming-a-save-after-text-on-its-page).

`sourcekind:` uses the shared Page Sources vocabulary: `image`, `video`,
`audio`, `stream`, `document`, and `link`. The automatic page scanner always
queues previewable HTTP(S) image, video, and audio elements. Four further
content options each open one additional discovery channel, and a fifth admits
`data:` URLs through whichever channel found them. A sixth, described in
[Media loaded by scripts](#media-loaded-by-scripts), adopts whole files seen on
the network. All are off by default so existing rules keep matching embedded
media only until a channel is turned on:

- **Include media that pages link to** adopts anchors (`<a href>`) the shared
  collector classifies as previewable media — `image`, `video`, or `audio` by
  URL extension. A media anchor flows through with that kind, so a linked
  `.jpg` is queued as `sourcekind: image`.
- **Include linked documents and streams** adopts anchors classified `stream`
  (`.m3u8`/`.mpd`) or `document` (`.pdf`). It turns on anchor discovery on its
  own, so linked documents and streams are adopted whether or not media links
  are also enabled. Plain `link` anchors are never adopted by either option.
- **Include CSS background images** adopts URLs found in computed CSS
  background images; candidates arrive as `sourcekind: image`.
- **Look for streaming-video playlists (HLS/DASH; best effort)** adopts
  HLS/DASH manifest URLs discovered in resource timing; candidates arrive as
  `sourcekind: stream`. Saving one of these matches downloads the manifest
  (playlist) file itself — Save In does not fetch or assemble the segmented
  media the manifest describes.
- **Include inline data: images and media** adopts self-contained `data:`
  URLs — for example an inline `<img src="data:…">` — up to 2 MB each; larger
  ones are skipped and noted in the debug log. A `data:` source is adopted
  through whatever channel discovered it: an inline image is embedded media and
  needs no other channel, while a `data:` anchor still needs its own anchor
  channel to be on. Because a `data:` URL has no path, `fileext:` and
  `urlfileext:` are empty; Save In reads the media type from the URL header into
  `mime:`, so `mime:` matching and `:mimeext:` naming work. A URL with no
  parseable media type is treated as `application/octet-stream`, which `mime:`
  can still match, but which names nothing: `:mimeext:` is empty for it, and
  **Add an extension when the filename has none** leaves the name alone rather
  than invent one from a type that means "unknown". Match the
  header with `mime:`, not `mediatype:` — `mediatype:` carries the source kind
  (`image`, `video`, …), so `mediatype: ^image/png$` never fires. Save In uses `download`
  as the neutral base filename and skips data-source rules that use payload-
  derived URL variables, or capture `sourceurl:`, `fileext:`, or `urlfileext:`
  into output; this keeps the payload out of filenames and History. `blob:` URLs
  are never adopted: they cannot be resolved outside the page that created them.

### Media loaded by scripts

**Include media loaded by scripts** adopts URLs that page scripts request over
the network: media fetched by a worker or `fetch`/XHR, a player inside a
cross-origin frame, or a PDF viewer that downloads its document. None of these
appear in the page's DOM, so the scan above cannot find them. The option reads
what **Options → Page Sources → Detect media loaded by scripts** observes, so
that option and the optional network-access permission it requests must also
be on. Private windows stay excluded unless **Allow in private windows** is on.

Only whole files are adopted, never pieces of a stream:

- HLS/DASH playlists (`.m3u8`/`.mpd`), images, and PDFs are adopted however a
  script requested them. A saved playlist is the playlist text file itself;
  Save In does not fetch or assemble the segments it lists.
- Video and audio are adopted only when a player element requested the file
  itself (for example a `<video>` inside an embedded frame), the URL ends in
  that kind's extension, and the page has not loaded a playlist. Media that a
  script fetches, such as the fragmented `.mp4`/`.m4a`/`.webm` segments of an
  adaptive player, is never adopted, and once a page loads a playlist its media
  requests are treated as that stream's segments until the tab loads another
  page.
- A player element loading an address with no media extension, such as
  `<video src="/api/stream/123/master">`, counts as loading a playlist: a
  browser playing a stream natively requests an extensionless playlist that
  way and then its `.mp4` segments. Save In cannot tell such a playlist from a
  whole file served at an extensionless address, so after one of these the
  page's video and audio are no longer adopted until the tab loads another
  page, and the extensionless file itself never is. A file adopted before it
  stays adopted.
- A page that loaded a playlist is remembered for as long as its tab stays
  open, so when Back or Forward restores it without loading it again, the
  segments its player goes on to request are still not adopted. This relies on
  the browser saying which page or frame made each request (see below). A
  request it does not attribute to a page, such as one from a frame inside a
  frame, is treated as a segment once any page or frame in the tab is
  remembered this way. Firefox 140 reports
  no pages, so it remembers none; Firefox does not play HLS or DASH natively,
  so there a restored page's player requests no segments to adopt.

These candidates use the `script-media` channel internally and keep their
ordinary `sourcekind:` (`image`, `video`, `audio`, `stream`, or `document`), so
existing rules match them without changes. They share the once-per-visit
de-duplication and **Maximum saves per page visit** with every other channel:
a URL already saved from the page is not saved again, and a URL saved from the
network is not saved again when it later appears in the page. They have no
page element, so `css:` conditions never match them. Before each save the
background confirms that it observed the URL in that tab as a whole file, so a
stale or modified page script cannot widen what is saved.

Only media requested by the page being viewed is adopted. The previous page
in the tab keeps running while the next one loads, and a page restored with
Back or Forward reappears without loading again, so the requests a tab makes
are not all from the page on screen:

- Chrome, and Firefox versions that report document identities, say which page
  made each request; media requested by any other page is never adopted.
- Otherwise, including for requests a Firefox page makes from a worker or that
  a frame inside a frame makes, only media requested after the page's response
  began, or after it was restored with Back or Forward, is adopted. On Firefox
  140, which reports no identities, a request the previous page makes in the
  few milliseconds between that moment and the switch to the new page can
  still be adopted.

Media requested before the page finished loading is collected and offered once
when automatic discovery starts; later requests are adopted only while
**Include sources added after the page loads** is on. After Chrome stops an
idle Save In service worker, the request that wakes it is not delivered, so the
first media request after a long idle period can be missed until the page is
reloaded.

Each channel is gated independently by its own option and by where a
candidate actually came from, not only by its `sourcekind`. A `.m3u8`
discovered as a page anchor is gated by **Include linked documents and
streams**; the same URL discovered as a resource-timing hint is gated by
**Look for streaming-video playlists**. Turning on one of these options never
adopts a kind through a channel it does not gate — for example, enabling only
the playlist option does not adopt a linked `.m3u8` anchor. **Include inline
data: images and media** is a protocol gate layered on top of these channels,
not a fifth channel: it admits `data:` URLs through whichever channel found
them, and its 2 MB cap is enforced both before the source leaves the page and
again in the background.

The Visual rule editor flags rules that only automatic discovery can reach
and the current settings cannot feed: a rule whose `sourcekind:`/`mediatype:`
conditions only match kinds no enabled channel produces names the option to
turn on, plain-link-only rules are marked as never adopted, and `:menupath:`,
`:linktext:`, and `:selectiontext:` are called out as always empty in
automatic saves. A rule that also matches an interactive context (for
example `context: auto|click`) still fires on interactive saves, so it gets
no such note. The route debugger adds the same notes when a debugged
automatic-context source could not be discovered under current options — a
`data:` source additionally needs its gate on together with whichever
channel finds it. These hints follow the option checkboxes live and never
block saving a rule.

## Safety controls

- **Save matches automatically** is the master switch and defaults to off.
- **Include sources added after the page loads** keeps watching dynamic pages.
- **Allow in private windows** is a separate opt-in and defaults to off.
- **Include media that pages link to**, **Include linked documents and
  streams**, **Include CSS background images**, **Look for streaming-video
  playlists**, **Include inline data: images and media**, and **Include media
  loaded by scripts** are grouped under **Automatic scan coverage**. Each is a separate opt-in and defaults to off;
  when all are off, only HTTP(S) media embedded on the page is adopted.
  **Include inline data: images and media** admits `data:` URLs up to 2 MB
  each; `blob:` URLs are never adopted.
- **Maximum saves per page visit** defaults to 20 and accepts 1–500. Reloading
  the page starts a new visit.
- Reloading does not reset the tab's allowance for that site (the page's
  origin). Save In allows three visits' worth of automatic saves, or 60 at
  the default setting. It estimates usage over the last ten minutes by
  counting all starts in the current ten-minute window and a decreasing
  share of the previous window. Halfway through a new window, for example,
  half of the previous window's starts still count.
  When the allowance runs out, Save In leaves further candidates unsaved and
  logs `automatic Page Sources: tab budget reached` once per window.
  Skipped or declined saves and saves that fail to start do not count.
  In a private window the allowance is per tab only, so no site address is
  kept for it. The count lasts for the browser session. Raise **Maximum saves
  per page visit** if you regularly reach this limit.
- A source URL is queued once per page visit, and only after a guarded automatic
  rule matches it.
- A new visit queues the same sources again. To stop them downloading again,
  set **Skip addresses already saved** to **Automatic saves only** or **All
  saves**: a source whose address History already holds as completed is then
  dropped silently, without a request or a History entry, and does not count
  toward the visit's **Maximum saves per page visit**. See
  [Skip addresses already saved](EXISTING-FILES.md#skip-addresses-already-saved).

Chrome cannot assign an extension-started download to its Incognito download
context, so an allowed private automatic save may appear in Chrome's regular
download manager. Save In still excludes private activity from its own history,
restart state, and debug log unless **Remember private browsing activity** is
also enabled. Webhooks remain excluded either way.

Automatic source matching itself does not use Declarative Net Request and does
not add another permission. The optional Referer feature may independently use
a temporary, exact `declarativeNetRequestWithHostAccess` rule while Save In
fetches protected metadata or content in either browser.

## Existing settings

Profiles created by the earlier dedicated automation editor stored rules in
`autoDownloadRules`. On load, Save In converts valid legacy rules into
`filenamePatterns`, adds `context: ^auto$`, preserves rule order and enabled
state, and clears the legacy field only after preparing the unified form.
Existing routing rules remain unchanged. Malformed legacy text is retained
instead of being silently discarded.

Exported configurations continue to accept the legacy field for backward
compatibility, but new configurations should put all automatic rules in
`filenamePatterns`.

## Troubleshooting

- If nothing saves, confirm the master switch and the rule's **Enabled** toggle
  are both on, then select **Apply** in the routing editor.
- If the rule is rejected, add an explicit page condition and source condition.
- If initial sources save but later ones do not, enable live discovery.
- If saving stops after several matches, check the per-page maximum and reload
  the page to begin a new visit. If it stays stopped after reloading, check the
  debug log for `automatic Page Sources: tab budget reached`. If present, wait
  for the allowance to recover and reload to retry missed sources.
- If a resource never appears, confirm the page exposes a previewable HTTP(S)
  source, or an inline `data:` source under 2 MB with **Include inline data:
  images and media** enabled. `blob:` URLs are never adopted, and media that
  only scripts request needs **Include media loaded by scripts** together with
  Page Sources' **Detect media loaded by scripts**.

The machine-facing validation and vocabulary contract is documented in
[Integrations](../integrating/INTEGRATIONS.md#config-messages).

Manual selection, batch saving, and source-row actions are covered in
[Destination and source workflows](DESTINATION-AND-SOURCE-WORKFLOWS.md#page-sources).
