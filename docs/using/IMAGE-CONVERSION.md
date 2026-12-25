# Converting images

**Options → Advanced → Files and downloads → Convert images to** saves still
images in another format. It is off by default. The conversion runs inside the
browser; no image is sent anywhere.

| Choice          | Result                                                                      |
| --------------- | --------------------------------------------------------------------------- |
| Don't convert   | Images are saved exactly as the site sent them (the default)                |
| PNG (lossless)  | No further quality loss; transparency is kept, but files are often larger   |
| WebP (lossless) | No further quality loss; transparency is kept, and files are usually smaller than PNG |
| WebP            | Small files with transparency, at the quality you set                       |
| JPEG            | Small files that open anywhere; transparent areas become white              |

**JPEG/WebP quality** runs from 1 to 100 and starts at 92. WebP at 100 is
lossless.

## What is converted

- Still images in the **Formats to convert** you tick: WebP, AVIF, PNG, JPEG, or
  BMP. WebP and AVIF are ticked to begin with. An image already in the chosen
  format is left alone.
- Images saved from the menu, click-to-save, Page Sources, automatic saves, or
  another extension you approved.
- An image whose address does not say what it is, such as a `.jpg` address that
  really serves WebP. Save In asks the server for the type first, which adds one
  small request to such image saves.

The saved name gets the new extension: `photo.webp` becomes `photo.png`, and
`photo` becomes `photo.png`. Photos stored sideways with a rotation tag are saved
upright.

Animated images keep their original format, because converting one would keep
only its first frame. So does any image that can't be fetched or decoded, or
that has more than 100 million pixels, or a side too long for the chosen format
(16,383 pixels for WebP). Those are downloaded as if the option
were off.

If a conversion was attempted and failed, the "Saved" notification says that the
original format was kept.

AVIF can't be chosen as an output, and GIF, HEIC, and JPEG XL can't be converted:
browsers either can't write or read them reliably, or, for GIF, nearly always use
them for animation.

## Choosing the format in a rule

A routing rule can carry one `convert:` clause. It overrides the setting for the
saves that rule wins, so it works even while the setting is **Don't convert**:

```text
pagedomain: ^gallery\.example$
convert: jpeg 80
into: gallery/:filename:

pagedomain: ^scans\.example$
convert: png, bmp -> webp-lossless
into: scans/:filename:

pagedomain: ^archive\.example$
convert: off
into: archive/:filename:
```

| Value                       | Result                                                |
| --------------------------- | ----------------------------------------------------- |
| `convert: png`              | PNG                                                   |
| `convert: webp-lossless`    | Lossless WebP                                         |
| `convert: webp`             | WebP at the quality set in Options                    |
| `convert: jpeg`             | JPEG at the quality set in Options                    |
| `convert: jpeg 80`          | A quality of its own, from 1 to 100; also for `webp`  |
| `convert: png, bmp -> webp` | Converts only the formats listed before `->`          |
| `convert: off`              | Keeps the original format                             |

The formats you can list are `webp`, `avif`, `png`, `jpeg`, and `bmp`. Without a
list, a rule converts the formats ticked in Options. So to turn PNG or JPEG
images into WebP, tick them there or list them in the rule.

In the visual rule editor, choose **Convert images** from the rule's menu.

Only still images are converted, whatever else the rule matches. Automatic rules can use `convert:`. It can't be combined with `exclude:`, or
with `finalfilename:`, which Chrome learns only after the original image has
started downloading.

## How conversion meets the rest of a rule

Rules see the original image. `mime:`, `fileext:`, and `:mimeext:` still say
`webp` for a WebP image, and `:sha256:` is the hash of the file the site sent. The new extension
is applied last, so it also replaces one that a rule wrote. The route debugger
and other previews show the name before conversion.

## Limits

- A PNG with more than 8 bits per color is reduced to 8.
- Embedded details such as camera, location, and copyright are not kept, and
  colors are converted to the standard web color space.
- Save In fetches the image itself, so Chrome uses the filename the server
  suggests only when a routing rule reads it (`filename:`, `finalfilename:`, or
  `actualfileext:`) and the save already looks like an image. Otherwise a
  converted image is named from the address or the page.
- In private windows, images keep their original format unless Save In already
  fetches the file itself. Its requests can't use the private window's sign-in,
  so a site could answer with a different picture.
- An image that turns out not to be convertible, such as an animated one, is
  requested a second time by the browser, so that it keeps the name and type the
  site gives it. An address that works only once may then fail to save; turn
  conversion off for it with `convert: off`.
- With **Include website sign-in cookies** off, Save In fetches images without
  your sign-in. A site that answers with a placeholder image has that saved.
- Ordinary browser downloads are not converted, even by a rule with `convert:`.
  Nor are saves retried after a network failure.
