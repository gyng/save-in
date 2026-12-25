# Converting images

**Options → Advanced → Files and downloads → Convert WebP and AVIF images to**
saves those images as PNG or JPEG instead. It is off by default. The conversion
runs inside the browser; no image is sent anywhere.

| Choice        | Result                                                                          |
| ------------- | ------------------------------------------------------------------------------- |
| Don't convert | Images are saved exactly as the site sent them (the default)                    |
| PNG           | No further quality loss and transparency is kept, but files are often larger    |
| JPEG          | Smaller files at 92% quality; transparent areas become white                    |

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

## With routing rules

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
- Ordinary browser downloads are not converted, including those routed by Save
  In, nor are saves retried after a network failure.
