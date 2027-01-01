# Changelog

## 0.6.0 (2027-01-01)

**SVG input.** `convertImage` and `convertImages` take SVG files; the call is the same. 0.5.0 answered `decode-failed`: a browser's `createImageBitmap` does not take an SVG file. The library now draws it through an `<img>` at the size of the result, in a lazy part of 2.32 KB that only an SVG downloads.

- **`resize` enlarges an SVG**, without `upscale`: a 24×24 icon at `{ width: 1024 }` is 1024×1024 and sharp (in Chromium 156 the same, pixel for pixel, as the same shapes drawn on a canvas at 1024; 24 pixels enlarged differ in 28% of the pixels). `upscale: false` keeps its own size. Photos are not enlarged, as before. `'cover'`, `'contain'`, `background` and `maxBytes` work as for photos; `maxBytes` draws the SVG again at each smaller size.
- **Recognised** by the type `image/svg+xml`, and without it by what is inside: XML with `<svg>` at its root.
- **Size:** `width` and `height` in px, in, cm, mm, Q, pt or pc; else the `viewBox`, one side given keeping the proportions; else 300×150. A file without a `viewBox` gets one, and the size of the result is written into the root element before it is drawn, so `'cover'` cuts the part it should.
- **`'svg-external-lost'`**, a new warning: `image`, `feImage` and `use` that point at other files are removed before drawing (Chrome draws a broken-picture sign there). What is written into the file as `data:` or used by `#id` stays.
- **Always the light colour scheme:** the `<img>` stands in the page inside a block with `color-scheme: only light`, and its styles are worked out before it is drawn, without waiting for a frame, which a tab in the background never gets.
- **`foreignObject`** goes through a `data:` address: from `blob:` Chrome lets nobody read the canvas afterwards.
- **`too-large`** for a canvas the browser cannot make (it stays empty without an error, so one pixel is painted and read back) and for more than 100,000 copies through nested `use`, counted before drawing: that many held Chromium 156 for 3 s, from a file under 2 KB.
- **`decode-failed`** with a message that says what is wrong: XML that is not well-formed, no `xmlns`, a call from a worker (an SVG needs a page).
- An animation gives its first frame. Fonts and style sheets in other files are not loaded. UTF-16 and an encoding named in the XML declaration are read.
- Under a Content-Security-Policy, `img-src` has to allow `blob:`, and `data:` for an SVG with `foreignObject`.
- The core grows from 3,317 to 3,340 bytes (budget 3,344, was 3,320): a file typed as SVG goes past `createImageBitmap`, and the size asked for and the warnings pass between the core and the code that opens what the browser refused. Reading HEIC is 4.88 KB (was 4.77), of it 0.70 KB (was 0.59) for any file the browser cannot open: that check now knows SVG.
- `test/browser/svg.html`: 92 checks with PASS or FAIL, and your own SVG. `test/unit/svg.test.ts`: the sizes, in Node.
- Checked: SVG input in Chromium 156 on Linux, on a light and on a dark system, 92 of 92 checks of the page. On an iPhone the page was run and passed, without figures taken from it. Not checked: Safari on a Mac, Firefox, Android, a tab in the background.

**Fixed: `chroma` for AVIF where no worker can start.** Under a Content-Security-Policy without `worker-src`, with a bundler that does not emit the worker, or with no `Worker` at all, the picture is coded on the page's thread, and that call passed only the quality: `chroma: '4:4:4'` on a photo came out at half colour resolution (AV1 profile 0), and `'4:2:0'` on a screenshot at full (profile 1). With workers the option was kept. JPEG in the same place is written by the browser's canvas, which takes no `chroma`: that is as before, and now said in docs/usage.md.

## 0.5.0 (2026-12-28)

**Video to GIF or WebP.** `convertVideo(file, { to: 'gif' | 'webp', start, end, fps, resize, quality, dither, signal, onProgress })` in `image-recode/gif`. Written from ISO/IEC 14496-12 and 14496-15, the AV1 and VP9 codec ISOBMFF bindings, the GIF89a specification, RFC 9649 and ITU-R BT.2100 and BT.2408. 20.57 KB gzipped past the entry, its worker included (of it 4.19 KB the GIF writer shared with `convertGif`, 6 KB the MP4 reader and the two ways of reading frames, 2 KB HDR colour). A short MP4 is much lighter than either result (on a 6-second clip at 480×270: 60 KB, against 253 KB of WebP and 544 KB of GIF, at better SSIM); the README says so.

- **Frames:** MP4 and QuickTime are read in pieces by the library (`stbl` with `stts`, `ctts`, `stsz`/`stz2`, `stsc`, `stco`/`co64`, `stss`; fragments with `moof`, `tfdt`, `trun`; `elst`; the turn of `tkhd`; `avcC`, `hvcC`, `av1C`, `vpcC`, `colr`) and decoded with WebCodecs; from one key picture before the first one needed, so open-GOP HEVC works. Anything else the browser plays, WebM included, by seeking a `<video>`; a WebM of unknown length (`Infinity`) is measured first. The picture shown at time t is the last frame that starts at or before t: checked by a frame number drawn into each frame at 24, 29.97, 30 and 60 frames a second, a variable rate, HEVC, a fragmented MP4, AV1 and VP9 in MP4 and VP9 in WebM, at 10, 24 and 30 pictures a second, with no frame wrong.
- **HDR (HLG and PQ, 10 bits)** gets the same colours in every browser where they can be read: BT.2408 reference white becomes SDR white, brighter light is rolled off up to 1000 cd/m², BT.2020 colours are pulled into sRGB. Chrome's own drawing of HLG is about one stop darker; the library measures its curve on a generated grey ramp and undoes it. Otherwise the warning `'browser-colours'`.
- **GIF:** a palette per picture (median cut and k-means) kept while it fits; noise averaged over up to the 6 next pictures; pixels that barely change stay transparent; Floyd–Steinberg on smooth shading only; the lossy LZW coder of `convertGif`.
- **WebP:** only the changed 8×8 blocks of each picture, one lossy frame with alpha blended over the ones before. The same `quality` gives about the same picture as GIF; at equal SSIM the WebP is 1.8 to 2.9 times lighter.
- **Defaults:** 480 pixels on the longer side, never enlarged; 10 pictures a second. **Limits:** 60 seconds, 600 pictures, 30 a second, 1280 pixels a side, checked before decoding starts (`too-large`, `invalid-options`); nothing is cut short. Frames are not kept. Runs in a worker; VideoFrames are moved to it, or pixels where a frame cannot be. Aborts with `signal`. Damaged files: 3000 damaged MP4 indexes in Node, and 3000 damaged videos (seven files of six codecs and containers, cut, overwritten, zeroed, given huge sizes) converted in Chrome, ended only in `decode-failed`, `too-large` or `unsupported-format`.
- Speed in Chrome 158 on an Apple M4, 6 s of 1080p to 480×270 at 10 pictures a second: GIF 0.98 s, WebP 0.71 s; HDR HEVC 1.03 s and 1.02 s.
- **Nothing waits forever:** the `<video>` reader starts and stops a muted inline video, so that iOS loads it; a seek is tried twice, 10 s each; a decoder that gives no frame for 20 s, like a file with no picture in 15 s, ends in `decode-failed`; `signal` stops every wait.
- **`timings`** in the result: milliseconds of reading, colour, scaling and encoding.
- **`onProgress(done, total)`:** pictures written so far, counted in the worker; 0 first, `total` last when the file is ready, `done` only grows. An error thrown in it does not stop the conversion.
- **Nothing stays behind a thin thing that moved.** A frame is compared with what is shown as well as with what was written: VP8's rebuilt colours for WebP (a smooth block it left off by more than a little is written once more, also while it was written next to something moving, for VP8's loop filter), the palette's colours for GIF (once per pixel, from quality 65 up). On thin lines over a sky, dots that stayed to the end, off by up to 51 of 255, are gone; files 1.6% smaller to 2.2% larger for WebP on camera video, GIF 18% smaller to 3.2% larger at qualities 80 and 90.
- HLG in Safari 27.2: the frames hold the HLG codes in 8 bits under a BT.709 / sRGB label; the file's description wins, checked on `test/browser/hlg-patches.mov` (eight fields of known codes, made by `scripts/hlg-patches.mjs`).
- `npm run manual:lan:https`: the test pages over https for a phone, with a self-signed certificate from the system's `openssl`, outside git.
- The GIF entry is 11.07 KB (was 10.74); WebP output from it 3.65 KB more (was 3.35). The result of `convertVideo` is made in the video code, not in the entry. `convertVideo` leaves the core unchanged.

**A size limit: `maxBytes`** in `convertImage` and `convertImages`, for every format. The file is never larger, EXIF and XMP included. `quality` becomes the highest quality tried; below it the quality goes down to 60, then the picture is drawn smaller from the original, with the quality kept between 60 and the highest. `fit: 'cover'` and `'contain'` keep their size and may go below 60 instead; PNG only changes its size. Above 3 megapixels the quality is first chosen on 1 megapixel of tiles taken over the whole picture, corrected after each full encode. A smaller size keeps the curve of quality and bytes already found, with the side scaled by the power 1.5 (1.3 for AVIF), and a second reduction uses the power measured between the two sizes. A picture that cannot fit rejects with the new code `'over-limit'`; a wrong `maxBytes` is `'invalid-options'`; `signal` stops the search between passes. Details and the cost in passes: docs/usage.md.

- The result now also has `width`, `height` and, except for PNG, `quality`: what the file was encoded with.
- The search is loaded only with `maxBytes`: 1.85 KB gzipped. The core grows from 3,198 to 3,317 bytes (budget 3,320): the check of the option, the new fields of the result, and the encoding split into steps the search can repeat.
- Checked: `maxBytes` in Node, Chrome 158 and Safari 27.2 on macOS; on an iPhone the page was run, without figures. `convertVideo` in Chrome 158 and Safari 27.2 on macOS, and on an iPhone in Safari 27.2 over https before the fix for dots behind moving things, which was checked in Chrome on a Mac only. Not checked: Firefox, Android. GIF from video below quality 65 may keep such dots. AVIF is still slow on phones.
- Reading HEIC is 4.77 KB (was 4.55): the code that names the HEVC codec is shared with `convertVideo` now, in a chunk of its own.
- `test/browser/limit.html`: a page to check `maxBytes` in a browser and on a phone, with a summary to copy and your own photos; `npm run manual:lan:https` serves it over https on port 4175, for real times on an iPhone.

## 0.4.0 (2026-12-27)

**Animated GIF.** A new entry, `image-recode/gif`: `convertGif(file, { to: 'gif' | 'webp', quality, resize, dither, signal })`. Written from the GIF89a specification and RFC 9649, in a worker, 10.74 KB gzipped (WebP output 3.35 KB more, plus the WebP encoder). Nothing of it reaches pages that do not import it.

- **Reading:** LZW, interlaced frames, local and global colour tables, transparency, disposal 2 (to transparent) and 3 (to the previous picture), loop count. Lenient where browsers are: a missing trailer, a last frame cut short, indices past the table. Frames without any colour table are black, as in Chrome. Limits: 256 MB, 16.7 MP per screen, 20,000 frames; beyond them `too-large`. Damaged files end in `decode-failed`: 9,000 damaged files from the Pillow test GIFs gave no other error.
- **GIF to GIF:** only the changed rectangle of each frame, unchanged pixels transparent, the disposal of each frame chosen for the next; equal frames joined; a frame's own colour table where shorter. Below quality 100 the LZW coder may take a close colour where that gives a longer string, never on flat areas. A frame that would not come out shorter is copied as it was. The result is never larger than the input (`'source-kept'`). At quality 100 every one of 38 readable Pillow test GIFs and 5 open GIFs shows the same pixels for the same time, in Chrome's own decoder too.
- **GIF to WebP:** ANIM and ANMF, frame by frame the smallest of VP8 and two lossless VP8L frames from a new encoder: only the changed pixels blended over the frame before, or the whole rectangle replacing it, which wins on scrolling text. VP8L: a colour table of up to 256 colours sorted by brightness, with packed pixels; LZ77 over the whole frame with copies up to 4096 pixels and a look one pixel ahead; colour cache. A terminal recording of 1200×600 comes out 62% smaller than the GIF (152,634 bytes; gif2webp without loss: 202,652). Delays of 0 and 1 hundredths play as 100 ms. Lossless at quality 100.
- **`dither`:** where colours are chosen again (mostly `resize` to GIF). `true`: Floyd–Steinberg; `false`: nearest colour; left out: Floyd–Steinberg on smooth areas only, none on flat backgrounds and text. Pixels that do not change between frames keep their colour, so still parts do not flicker (without that, plain Floyd–Steinberg changed 0.3% to 26% of the still pixels from frame to frame). Chosen by measurement on two videos and two terminal recordings halved in size; ordered (Bayer) dithering lost. The table is in docs/usage.md.
- Speed: a 1776×764 terminal recording of 55 frames to WebP in 3.2 s in Safari and 3.5 s in Chrome on an Apple M4. At quality 100, video takes up to twice as long as frames with few changes, for files 3% to 22% smaller.
- **`convertImage` on an animated GIF** still takes the first frame, and now says so: the warning `'animation-lost'`. The core stays at 3.12 KB (3199 of 3200 bytes).
- Worker errors keep their code (`too-large`, `decode-failed`) instead of becoming `encode-failed`.
- The WebP encoder is 13.35 KB (was 13.12): the GIF entry shares its bit writer and RIFF code, which moves a few functions into their own chunk.

**HEIC fixes.**

- Photos from Samsung phones (seen on a Galaxy S24 FE) ended in `decode-failed`: among the property numbers of the main picture they have 0, which ISO/IEC 23008-12 reserves for "no property", and the reader took it for damage. Number 0 is now skipped; a number past the properties is still an error. The reader is shared with `edit-metadata`, whose behaviour does not change: it never looks up properties.
- iPhone photos came out paler in Chrome: their colour is given only by a Display P3 ICC profile, which was read as sRGB. A profile whose red, green and blue are those of Display P3 (compared by numbers, not by name) now makes the video decoder use P3 primaries with the sRGB curve. On a Display P3 HEIC written by macOS, the difference from Safari inside the bands of a test picture went from up to 115 of 255 (27 on average) to up to 21 (2 on average), the rest at the edge of sRGB; sRGB files, files with `nclx` and files without a colour box come out byte for byte as before. Reading HEIC is 4.55 KB (was 4.27).
- `test/browser/phone.html`: a short page for a phone on the local network (`npm run manual:lan`): GIF to GIF and WebP, a HEIC photo from the phone, PASS or FAIL, a summary to copy without pictures.

**Also in this version:**

- `stripMetadata` on a multi-picture JPEG (an HDR photo with its gain map, a second view) now also cleans the pictures after the first: their EXIF, XMP, comments and other application segments become empty comments of the same length, so the index stays right. Before, GPS of a second picture stayed. XMP that describes an HDR gain map keeps only those properties, so an HDR photo stays HDR; before, the first picture lost them. A damaged index is an error (`metadata-invalid`). Changing or removing the place also removes it from the other pictures.
- Download sizes: removing metadata 7.44 KB (was 5.43), metadata editing 12.04 KB (was 10.43), all metadata code together 16.04 KB (was 14.34); the box reader of HEIC and AVIF is now shared with `edit-metadata`, 4.27 KB (was 4.26).

## 0.3.2 (2026-12-27)

**Documentation only, the code is the same as in 0.3.1.**

- The README of 0.3.1 was 74 KB, and npm keeps only the first 64 KB, so its end was cut off.
- The README is short now. Everything it held is in [docs](https://github.com/vitalbadjo/image-recode/tree/main/docs): options and formats, the React hooks, metadata, all measurements, how the encoders work, tests and browsers.
- The download sizes in it are measured again: the WebP encoder is 13.12 KB, not 12.78, and the metadata code 4.59 KB for `'keep'` and 14.34 KB in all, not 4.46 and 13.40. They grew in earlier versions; the table had not followed.
- `npm run size` and packing fail when a README is longer than 60 KB.

## 0.3.1 (2026-12-27)

**AVIF fixes.**

- Dark, soft and JPEG-saved photos are coded as photos again. 0.3.0 took a picture for a drawing when 30% of its 8×8 blocks had at most 8 colours, as such photos have too, and coded them with the screen tools: up to 2.8 times larger than libaom at speed 6 at equal SSIM. The encoder now also wants drawn edges (blocks of high contrast where one exact colour fills 16 of 64 pixels) or no soft shading. Of 99 photos made from the 11 test photos (dark, noisy, soft, JPEG 50, 75 and 90), 0.3.0 took 44 for drawings, 0.3.1 none; screenshots, enlarged and saved as JPEG too, keep the drawing mode, all but one of 42 (enlarged 1.5 times and saved as JPEG 75, now 3% larger at equal SSIM). On the 26 photos measured, the file at equal SSIM against libaom at speed 6 went from +38.5% on average (up to +180%) to +4.7% (up to +71%).
- **Some AVIF files made by 0.3.0 are broken: make them again.** It concerns pictures wider than 2048 pixels that 0.3.0 coded as drawings: screenshots of large screens (a Retina screenshot of 2560×1600, for example) and, more rarely, wide dark or JPEG-saved photos that 0.3.0 took for drawings. Not every such file is broken; of six test screenshots of 2560×1600, two were. A broken file shows as an empty area of the right size in Chrome and Safari, or as the picture with a band of smeared pixels across it; dav1d refuses it ("Invalid argument"). The cause: the encoder could copy a block from a place more than 2048 pixels away from where its neighbour copied, which an AV1 file cannot hold. 0.3.1 no longer does that. Files of 2048 pixels wide or less are not affected.
- README: AVIF against libaom on 14 open camera photos of 9.7 to 16 megapixels and 13 other open pictures (a median 2.9% larger at equal SSIM, from 0.7% smaller to 22% larger on a smooth snow photo), with the method; how the `quality` of AVIF compares with libaom's (libaom's 60 is about this library's 82); photos and screenshots after editing; pages with photos in them; the four outputs, the iPhone checks. `avif` and `heic` among the package keywords.

## 0.3.0 (2026-12-27)

**AVIF output.** `to: 'avif'` writes AVIF with the library's own encoder: C built to WebAssembly (53.25 KB gzipped, fetched only for `to: 'avif'`), in up to four workers.

- The picture is cut into bands that AV1 codes as independent tiles, one worker each, at most four and never more than the device's cores. The bytes do not depend on the number of workers. 12 MP at quality 80 with four workers: 1.55 s in Safari and 1.5 s in Chrome on an Apple M4, 4.3 s on an iPhone (Safari 27.2), almost three times slower; for full-size camera photos on a phone, shrink first with `resize` or take WebP. On the iPhone (Safari 27.2) all checks of the manual page passed; memory with large photos and real HEIC photos from a camera were not checked there.
- Photos: each block's lambda follows the variance of its brightness, the decoder smooths the picture (deblocking, CDEF on brightness), and the transform of the best mode, the colour modes and the end of each block are chosen by their exact cost. At equal quality, against libaom through jSquash at speed 6, the median of 7 detailed photos is 3.1% larger by brightness (SSIM) and 3.0% by colour (PSNR of R, G, B); 4 smooth photos are 8.4% larger by brightness and 9.3% smaller by colour. Against speed 8 every median is smaller. See the README.
- Transparency is a second picture in the file; opaque pictures have none.
- Screenshots and drawings are told from photos by the encoder and get palettes, copies of earlier blocks, the identity transform and colour at full resolution (4:4:4, AV1 profile 1, brand `MA1A`): at equal quality 58% to 83% smaller than without, 44% to 76% smaller than this library's WebP.
- `chroma` works for AVIF too: `'4:2:0'` or `'4:4:4'`; left out, the encoder chooses by the picture.
- `metadata` and `editMetadata` work as for the other formats: EXIF and XMP as separate parts of the file, the place only with `'keep-with-gps'`, the pixels upright and orientation 1.
- Pictures over 8.9 MP do not carry the baseline-profile brand. 24 and 48 MP open in Chrome and Safari.
- Where WebAssembly with SIMD cannot run (older browsers, browsers set to run no WebAssembly, a Content-Security-Policy without `'wasm-unsafe-eval'`), the same encoder runs as JavaScript, translated from the same C when the package is built: the same bytes, 54.84 KB more to fetch, 2.6 to 2.8 times slower (12 MP in Safari on an Apple M4: 4.0 s instead of 1.55 s with four workers). Only if it cannot load either does `encode-failed` say so, naming `'wasm-unsafe-eval'` where the policy was the cause.
- Safari slows down and then stops the workers of a hidden tab: keep the page in front while it converts.
- The core stays at 3.07 KB.
- The package now carries `LICENSE-AV1-PATENTS`, the Alliance for Open Media Patent License 1.0, which covers AV1. The library stays MIT.
- 8 bits and sRGB only, as for the other formats.

**AVIF and HEIC on input.** Nothing changes in the call; files that converted before convert as before.

- AVIF is decoded by the browser. Where it cannot, `decode-failed` now says so: *This browser cannot read AVIF, or the file is damaged.*
- HEIC is decoded by the browser where it can (Safari). Elsewhere the library reads the HEIC container and sends the coded picture to the browser's video decoder (WebCodecs): Chrome on a Mac now converts HEIC. Tiles, crop, turn, mirror and transparency are applied as the container says. Without WebCodecs or an HEVC decoder, `decode-failed` says *This browser cannot read HEIC: …*.
- `metadata: 'keep'` and `'keep-with-gps'` carry EXIF and XMP from AVIF and HEIC into WebP, JPEG and PNG, with orientation 1. Such inputs used to give `metadata-source-unsupported`.
- In Chrome, half-transparent pixels of HEIC come out slightly more opaque; see the README.
- New lazy chunks of 4.30 KB in all, fetched only for a file the browser cannot open (0.59 KB of it), for HEIC, and for metadata from AVIF and HEIC. The core was 3.12 KB and is 3.07 KB with all of 0.3; the metadata chunk for the `keep` modes is 4.46 KB (was 4.16 KB).
- Not checked in a current Firefox.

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
