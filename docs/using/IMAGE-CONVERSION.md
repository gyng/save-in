# Converting images

**Options → Advanced → Files and downloads → Convert WebP and AVIF images to**
saves those images as PNG or JPEG instead. It is off by default. The conversion
runs inside the browser; no image is sent anywhere.

| Choice        | Result                                                                          |
| ------------- | ------------------------------------------------------------------------------- |
| Don't convert | Images are saved exactly as the site sent them (the default)                    |
| PNG           | No further quality loss and transparency is kept, but files are often larger    |
| JPEG          | Smaller files; transparent areas become white. **JPEG quality** defaults to 92   |

## What is converted

- Still WebP and AVIF images saved from the menu, click-to-save, Page Sources,
  automatic saves, or another extension you approved.
- An image whose address does not say it is WebP or AVIF, such as a `.jpg`
  address that really serves WebP. Save In asks the server for the type first,
  which adds one small request to such image saves.

The saved name gets the new extension: `photo.webp` becomes `photo.png`, and
`photo` becomes `photo.png`.

Animated images keep their original format, because converting one would keep
only its first frame. So does any image that can't be fetched or decoded, or
that has more than 100 million pixels. Those are downloaded as if the option
were off.

## Choosing the format in a rule

A routing rule can carry one `convert:` clause. It overrides the setting for the
saves that rule wins, so it works even while the setting is **Don't convert**:

```text
pagedomain: ^gallery\.example$
convert: jpeg 80
into: gallery/:filename:

pagedomain: ^archive\.example$
convert: off
into: archive/:filename:
```

| Value              | Result                                             |
| ------------------ | -------------------------------------------------- |
| `convert: png`     | PNG                                                |
| `convert: jpeg`    | JPEG at the **JPEG quality** set in Options        |
| `convert: jpeg 80` | JPEG at quality 80; any whole number from 1 to 100 |
| `convert: off`     | Keeps the original format                          |

In the visual rule editor, choose **Convert images** from the rule's menu.

Only still WebP and AVIF images are converted, whatever else the rule matches.
Automatic rules can use `convert:`. It can't be combined with `exclude:`, or
with `finalfilename:`, which Chrome learns only after the original image has
started downloading.

## How conversion meets the rest of a rule

Rules see the original image. `mime:`, `fileext:`, and `:mimeext:` still say
`webp`, and `:sha256:` is the hash of the file the site sent. The new extension
is applied last, so it also replaces one that a rule wrote. The route debugger
and other previews show the name before conversion.

## Limits

- Embedded details such as camera, location, and copyright are not kept, and
  colors are converted to the standard web color space.
- Save In fetches the image itself, so a filename the server suggests is not
  used for a converted image in Chrome. The name comes from the address or the
  page instead.
- With **Include website sign-in cookies** off, and in private windows, images
  behind a sign-in are saved in their original format.
- Ordinary browser downloads are not converted, even by a rule with `convert:`.
  Nor are saves retried after a network failure.
