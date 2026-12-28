# Tests, browsers and limitations

What the tests cover, what was run in which browser, and what the library does not do.

## Tests

```sh
npm test          # unit, codec and metadata tests (Node)
npm run lint      # oxlint
npm run typecheck
npm run size      # bundle size with budgets
npm run bench -- path/to/images 50 75 90
npm run consumers # build the Vite, webpack, Next and no-bundler apps in test/consumers
npm run manual    # local page for checking a real browser
npm run manual:lan # the same page, also reachable from a phone on the same Wi-Fi
npm run manual:lan:https # the same over https (port 4175), for WebCodecs and real times on a phone
```

- **Unit tests** include the own shrinking filter (flat colour, stripes, soft transparent edges, closeness to an area average), its page side and the check of the browser with a canvas made of plain objects, and the state behind both React hooks in every order of finishing, failing, cancelling and replacing.
- **Codec tests** need the libwebp tools (`cwebp`, `dwebp`) on `PATH`. Every encoded file is opened by `dwebp`. Decoded colour must equal the encoder's own reconstruction exactly, and decoded alpha must equal the input exactly. Covered: 1×1, odd sizes, noise, flat colour, soft and hard transparency, 12.6 megapixels, the 16383 px limit, and every one of the ten 4×4 prediction modes.
- **JPEG codec tests** need Python with Pillow. Every encoded file is opened by Pillow, whose decoder shares no code with this library, and compared with the pixels that went in. Covered: 1×1, sides of one pixel, odd sizes, noise, flat colour, quality 0, 1 and 100, both `chroma` settings, transparency over white and over a colour, the structure of the file, Huffman codes for extreme symbol counts, and checksums of four files that the manual page compares in a browser.
- **Metadata tests** need Python with Pillow, and `webpmux`. Pillow and `webpmux` write some of the inputs and read every result, so nothing is checked only by this library's own reader. Covered: 96 combinations of input container, byte order, output and mode; rotation; GPS in EXIF and in XMP; ten thousand damaged EXIF blocks; oversized blocks.
- **Editing tests** use the same tools. For 17 inputs (three containers, with and without EXIF and XMP, both byte orders, lossy, lossless and transparent WebP) every byte outside the metadata blocks must be the same before and after, and Pillow must decode the same pixels and the same ICC profile. Pillow reads the written fields; `webpmux` and `webpinfo` read the WebP results. Also covered: Cyrillic text, removing each field, old values wiped from the file, IPTC, EXIF and XMP that disagree, a field in two XMP notations, twenty edits in a row, damaged and oversized blocks, ten thousand damaged EXIF blocks.
- **Stripping tests**: 20 inputs with EXIF in both byte orders, XMP, extended XMP, IPTC, comments, PNG text chunks and unknown chunks. Nothing a viewer needs may change by a byte, none of the metadata strings may remain in the file, and Pillow must decode the same pixels with the same ICC profile and find no EXIF, XMP or IPTC except the orientation. `webpmux`, `webpinfo` and `dwebp` check the WebP results.
- **HEIC and AVIF tests** read containers put together box by box in the test, and files written by macOS (`sips`, skipped elsewhere). Covered: grids, items in the file and in the `idat` box, property number 0 ("no property"), Display P3 told by the primaries of an ICC profile, several extents, 32- and 64-bit offsets, the codec name for WebCodecs, a file cut at every byte and every byte changed (always `decode-failed`, never another error), no WebCodecs, no HEVC decoder, EXIF and XMP carried into JPEG, WebP and PNG with orientation 1 and with GPS only in `'keep-with-gps'`. The pictures themselves are decoded only in a browser, on the manual page.
- Tests whose tools are missing are skipped, not failed.
- **Browser check** is manual: `npm run manual` serves `packages/image-recode/test/browser/manual.html` on localhost. It also has a form that shows the metadata of your own file, saves changes or removes all metadata, and offers the result for download, and a button that measures the speed of both encoders on generated pictures of 1, 3 and 12 megapixels, with the browser's own JPEG at 12 megapixels for comparison, and gives a result to copy. `npm run manual:lan` serves the same page to the local network and prints the address to open on a phone. For a phone there is also a shorter page, `/test/browser/phone.html`: a built-in animated GIF to GIF and WebP, your own GIF, and a HEIC photo from the phone's library (the file picker asks for HEIC, so iOS does not turn it into JPEG first; the page says which format arrived), each with PASS or FAIL, and a summary to copy that holds no pictures. `/test/browser/limit.html` checks `maxBytes`: a generated 12 MP photo in JPEG, WebP and AVIF at 100 KB to 2 MB, a small picture, transparency, a screenshot, metadata `'keep'`, `'cover'` and `'contain'`, `over-limit`, an abort and a batch, each with its own time limit; and your own photos against a list of limits, in a table with size, share of the limit, quality, pixels, encoder and time. On a phone open it with `npm run manual:lan:https` (https on port 4175, a self-signed certificate made by the system's `openssl` and kept in `node_modules/.cache`, not in git; the phone warns once: "Show Details", then "visit this website"): over plain http Safari 27 on iOS runs the page without JIT (WebKit bug 324968) and the times are not real. Nothing leaves the phone; while it runs, anyone on that network can open the page and the built library, nothing else; stop it with Ctrl+C when done.

Test images and metadata are generated in code (`packages/image-recode/test/fixtures`). The one exception is six small HEIC and AVIF files for the manual page (`test/browser/heif`, 0.6 to 2.5 KB each), written by macOS from pictures generated for it, because a browser cannot make them.

## Browsers

What was run where, for this version:

| Browser | Checked | Not checked |
| --- | --- | --- |
| Chrome 158, macOS | The manual page (all checks), the apps built with Vite, webpack, Next and no bundler, both React hooks, JPEG with the worker blocked; AVIF by the browser and HEIC through the video decoder: tiles, transparency, every turn and mirror, resizing, metadata, 12 megapixels; AVIF output: all checks of the manual page, the JavaScript version under a strict Content-Security-Policy, 1, 2 and 4 workers, speed | Speed of the AVIF encoder as JavaScript |
| Safari 27.2, macOS | The manual page (all checks), JPEG with the worker blocked, the same JPEG bytes as Chrome on 11 photos; quality and speed of shrinking; AVIF and HEIC by the browser; AVIF output: all checks of the manual page, 1, 2 and 4 workers, speed | The apps built with bundlers, the React hooks, HEIC through the video decoder (Safari opens it itself) |
| Firefox | | Everything, the JPEG encoder and AVIF and HEIC input included. Only version 101 was at hand, and it cannot run `convertImage`: it does not know `imageOrientation: 'from-image'` |
| Chrome 159 and Safari 27.2, iPhone | The manual page (all checks, in Chrome and in Safari), speed of both encoders up to 12 megapixels over plain http, with and without Safari's protection for such pages; speed of the AVIF encoder at 12 megapixels with 1, 2 and 4 workers (Safari) | A page served over https, memory with large photos, real HEIC photos from a camera |
| Safari on iPad, Chrome on Android | | Everything, speed and memory with large photos included |

`npm run manual` serves the page that runs these checks in the browser in front of you.

## Limitations

- **Formats.** Output is WebP, JPEG, AVIF and PNG. Input is whatever the browser's `createImageBitmap` can decode, and HEIC where the browser has WebCodecs with an HEVC decoder. No HEIC output, and no animation: one still picture comes out (of a HEIC sequence or burst, the main picture).
- **JPEG is baseline only**: 8 bits, `4:2:0` or `4:4:4`, no progressive scans, no colour profile in the file. Sizes are those of this encoder, not of the browser's, so they differ from version 0.1.
- **The own WebP encoder is lossy only**; how it compares with libwebp is under [Measurements](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#measurements). It is used only where the browser cannot write WebP. A very large detailed picture (tens of megapixels at high quality) is coded with simpler prediction, so that it fits the format, and comes out larger.
- **One picture is decoded in memory at a time**, at full size: about 4 bytes per pixel, more while the own encoder or the own shrinking filter works. Phones limit canvas memory; a photo they cannot hold ends as `too-large` or `encode-failed`.
- **Colour.** Pixels go through a canvas, so the result is 8 bits per channel in sRGB, in every output format, AVIF included; wide-gamut and HDR pictures lose that.
- **Half-transparent HEIC in Chrome** comes out more opaque than stored (a stored 128 becomes about 149), because Chrome's video decoder treats the transparency picture as limited range; see [AVIF and HEIC input](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#avif-and-heic-input).
- **AVIF output on phones** is almost three times slower than on a Mac (4.3 s for 12 megapixels with four workers on an iPhone); its memory with large photos was not measured, nor were real HEIC photos from a camera read there.
- **Screenshots saved as JPEG before they reach the AVIF encoder** may be taken for photos when much of the page is photos or the text is soft: a blog page with photos, saved as JPEG, came out up to 30% larger at equal brightness quality and 38% at equal colour than in the drawing mode; see [pages with photos](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#avif-pages-with-photos-in-them). The mode cannot be chosen through `convertImage`; `chroma` changes only how colour is stored.
- **Metadata** is carried from JPEG, PNG, WebP, AVIF and HEIC, and edited and removed in JPEG, PNG and WebP only, and only EXIF, XMP and (in JPEG) IPTC; what editing does not reach or refuses is listed under [Editing metadata](https://github.com/vitalbadjo/image-recode/blob/main/docs/metadata.md#editing-metadata).

## Requirements

Browsers with `createImageBitmap` (with `imageOrientation: 'from-image'`), module workers and `OffscreenCanvas` or `<canvas>`. For development: Node 22.18 or newer.
