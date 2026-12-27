# Changelog

## Not released yet (0.3)

**AVIF output** (draft). `to: 'avif'` writes AVIF with the library's own encoder: C built to WebAssembly (53.25 KB gzipped, fetched only for `to: 'avif'`), in up to four workers.

- The picture is cut into bands that AV1 codes as independent tiles, one worker each, at most four and never more than the device's cores. The bytes do not depend on the number of workers. 12 MP at quality 80 on an Apple M4: 1.5 s with four workers in Safari, about three times faster than with one.
- Photos: each block's lambda follows the variance of its luma, the decoder smooths the picture (deblocking, CDEF on luma), and the transforms of the best mode, the chroma modes and the end of each block are chosen by their exact cost. At equal quality the median detailed photo is 3% larger than libaom at speed 6 (was 13.5% by luma, 8.7% by colour); smooth photos are 8% larger by luma and 9% smaller by colour. Photos take 1.6 to 2 times as long as before; screenshots got 1% to 7% smaller and 1.4 to 1.7 times slower.
- Transparency is a second picture in the file; opaque pictures have none.
- Screenshots and drawings are told from photos by the encoder and get palettes, copies of earlier blocks, the identity transform and colour at full resolution (4:4:4, AV1 profile 1, brand `MA1A`): at equal quality 58% to 83% smaller than without, 44% to 76% smaller than this library's WebP, 2 to 3 times slower. Photos give the same bytes as without these tools.
- `chroma` works for AVIF too: `'4:2:0'` or `'4:4:4'`; left out, the encoder chooses by the picture.
- `metadata` and `editMetadata` work as for the other formats: EXIF and XMP as separate parts of the file, the place only with `'keep-with-gps'`, the pixels upright and orientation 1.
- Pictures over 8.9 MP do not carry the baseline-profile brand. 24 and 48 MP open in Chrome and Safari.
- Where WebAssembly with SIMD cannot run (older browsers, browsers set to run no WebAssembly, a Content-Security-Policy without `'wasm-unsafe-eval'`), the same encoder runs as JavaScript, translated from the same C when the package is built: the same bytes, 54.84 KB more to fetch, 2 to 3.5 times slower (12 MP on an Apple M4: 2.7 s instead of 0.8 s with four workers in Chrome, 2.2 s instead of 0.9 s in Safari, measured before the fuller search for photos). Other browsers do not fetch it. Only if it cannot load either does `encode-failed` say so, naming `'wasm-unsafe-eval'` where the policy was the cause.
- Safari slows down and then stops the workers of a hidden tab: keep the page in front while it converts.
- The core stays at 3.07 KB.

**AVIF and HEIC on input.** Nothing changes in the call; files that converted before convert as before.

- AVIF is decoded by the browser. Where it cannot, `decode-failed` now says so: *This browser cannot read AVIF, or the file is damaged.*
- HEIC is decoded by the browser where it can (Safari). Elsewhere the library reads the HEIC container and sends the coded picture to the browser's video decoder (WebCodecs): Chrome on a Mac now converts HEIC. Tiles, crop, turn, mirror and transparency are applied as the container says. Without WebCodecs or an HEVC decoder, `decode-failed` says *This browser cannot read HEIC: …*.
- `metadata: 'keep'` and `'keep-with-gps'` carry EXIF and XMP from AVIF and HEIC into WebP, JPEG and PNG, with orientation 1. Such inputs used to give `metadata-source-unsupported`.
- In Chrome, half-transparent pixels of HEIC come out slightly more opaque; see the README.
- New lazy chunks of 4.30 KB in all, fetched only for a file the browser cannot open (0.59 KB of it), for HEIC, and for metadata from AVIF and HEIC. The core is 3.11 KB (was 3.12 KB); the metadata chunk for the `keep` modes is 4.46 KB (was 4.16 KB).
- Not checked in Firefox.

## 0.2.0 (2026-12-26)

**JPEG files change.** `to: 'jpeg'` is now written by the library's own encoder in every browser, not by the browser's canvas.

- The files are smaller: at the same SSIM, 12% to 20% smaller than Chrome's canvas at its qualities 60 to 90 (16% on average over 11 photos), and 20% to 27% smaller than Safari's.
- `quality` follows Chrome's scale: the same number gives about the same SSIM as Chrome's canvas between 50 and 90. In Safari the same number used to give a better and much larger file; it now gives what Chrome gives.
- The same pixels give the same bytes in every browser. Sizes and bytes differ from 0.1 everywhere: do not compare files with ones made by 0.1.
- `encoder` in the result is `'own'` for JPEG. It is `'native'` only when the encoder's worker cannot start; the browser's canvas then writes the file, as in 0.1.
- The file is baseline JPEG in JFIF without EXIF of its own. Safari's canvas used to add a small EXIF block; it is gone unless `metadata` or `editMetadata` asks for metadata.
- Speed: 12 megapixels take about 0.4 s on a Mac and 0.3 s on an iPhone (Safari 27.2). On iOS 27 a page served over plain http runs JavaScript dozens of times slower (15 s for the same picture); over https it was not measured. Not checked in Firefox.
- New option `chroma` for JPEG: `'4:2:0'` (default) or `'4:4:4'`, colour at full resolution for screenshots and drawings.
- The JPEG encoder is a lazy chunk of 3.76 KB, loaded by the first conversion to JPEG. The core is 3.12 KB (was 3.05 KB).
- WebP, PNG, resizing and metadata work as before.

The metadata code moved to a second package of this repository, `edit-metadata`, and is compiled into this one as before: the same exports, types, error codes and lazy loading, and still no dependencies.

## 0.1.1 (2026-12-26)

The same code as 0.1.0. The first version released from GitHub: the workflow stages it on npm and the maintainer approves it.

## 0.1.0 (2026-12-26)

First release.

- `convertImage(file, options)`: WebP, JPEG and PNG output in every browser with `createImageBitmap`. Where the browser cannot write WebP, a lossy WebP (VP8) encoder written in TypeScript runs in a worker; the result is never a file in another format.
- Transparency in WebP, with the alpha channel stored exactly.
- `resize` with `fit: 'inside'`, `'cover'` and `'contain'`. In browsers whose canvas skips pixels when it shrinks, the library's own filter is used.
- `convertImages(files, options)`: several files, one at a time, as an async iterable.
- `metadata: 'strip'`, `'keep'` and `'keep-with-gps'` for EXIF and XMP between JPEG, PNG and WebP.
- `readMetadata`, `editMetadata` and `stripMetadata`: read, change or remove metadata without re-encoding the image.
- `image-recode/react`: `useConvertImage` and `useConvertImages`.
- Errors with a stable `code`; cancelling with an `AbortSignal`; unknown option names are refused.
- ES modules with type declarations. No runtime dependencies.
