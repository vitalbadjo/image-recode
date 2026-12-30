# How it works

What the package does, how the encoders are built, module formats, bundlers and Content-Security-Policy.

## What works today

- `convertImage(file, options)` for WebP, JPEG, AVIF and PNG, with resizing to a width, a box or an exact size (`inside`, `cover`, `contain`).
- `convertImages(files, options)` for several files, one at a time.
- `useConvertImage()` and `useConvertImages()` for React, from `image-recode/react`.
- Shrinking with the library's own filter in browsers whose canvas skips pixels, found out by a check of the browser, not by its name.
- A lossy WebP (VP8) encoder written in TypeScript from [RFC 6386](https://www.rfc-editor.org/rfc/rfc6386) and [RFC 9649](https://www.rfc-editor.org/rfc/rfc9649). No WebAssembly, no runtime dependencies.
- Transparency in WebP. Colour is lossy, the alpha channel is stored exactly.
- A baseline JPEG encoder written in TypeScript from [ITU-T T.81](https://www.itu.int/rec/T-REC-T.81), used in every browser. No WebAssembly either.
- An AVIF encoder for photos and screenshots, written in C from the AV1 specification and built to WebAssembly, in up to four workers, with the same encoder as JavaScript where WebAssembly cannot run. See [AVIF output](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#avif-output).
- AVIF and HEIC on input. AVIF is opened by the browser. HEIC is opened by the browser where it can (Safari); elsewhere the library reads the HEIC container itself and hands the coded picture to the browser's video decoder (WebCodecs), as in Chrome on a Mac. See [AVIF and HEIC input](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#avif-and-heic-input).
- SVG on input, drawn by the browser through an `<img>` at the size of the result, so an icon can be made any size; on a page only. See [SVG input](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#svg-input).
- EXIF and XMP carried from JPEG, PNG, WebP, AVIF and HEIC inputs to any of the four outputs, with or without the place the photo was taken.
- `readMetadata(file)` and `editMetadata(file, edit)` for author, description, copyright, date, place and orientation in JPEG, PNG and WebP. The compressed image is copied byte for byte.
- `stripMetadata(file)` removes all metadata from JPEG, PNG and WebP without re-encoding.
- The encoders and the metadata code are separate lazy chunks. A page that never needs them never downloads them.
- Errors carry a stable `code`. You never get a file in a different format.

Not yet: HEIC output, editing the metadata of AVIF and HEIC files with `editMetadata()`.

## How the encoder works

`packages/image-recode/src/webp/vp8.ts` is one pass over 16×16 macroblocks:

1. RGB to YUV 4:2:0 (BT.601), padded to whole macroblocks.
2. For each macroblock, predict the luma in two ways and keep the cheaper one, counting both the error and an estimate of the bits: as one 16×16 block (four modes), or as sixteen 4×4 blocks with ten modes each, where every block predicts from the ones already rebuilt. Flat macroblocks skip the 4×4 search, and the 16×16 version is tried only where its prediction is not clearly worse. Chroma always uses one of four 8×8 modes.
3. Transform the residual (4×4 DCT; for 16×16 macroblocks also a Walsh–Hadamard transform over the 16 luma DCs, with a slightly coarser step than the format's default) and quantize.
4. Rebuild the pixels with the exact inverse transforms from the RFC, because the next macroblock predicts from them.
5. Count how often each branch of the token tree is taken, send better probabilities where that saves bits, then write the tokens through the boolean entropy coder.

Left out on purpose for now: segments, several token partitions and a rate-distortion search over coefficients.

`packages/image-recode/src/webp/alpha.ts` stores transparency as a lossless image stream in an `ALPH` chunk: one of four prediction filters, then literals and copies from the pixel on the left or above, then prefix codes. Colour under fully transparent pixels is replaced with the nearest visible colour of the row, so that soft edges do not pick up a dark fringe.

`packages/image-recode/src/jpeg/encode.ts` is the JPEG encoder, one pass over the picture, sixteen rows of pixels at a time:

1. RGB to YCbCr; colour averaged over 2×2 pixels unless `chroma` is `'4:4:4'`. The right and bottom edges are repeated to fill whole blocks.
2. A forward DCT of each 8×8 block, in floating point.
3. Quantization with the encoder's own step tables. They are flatter than the example tables of the standard: the step grows from the lowest to the highest frequency by a factor of 1.7 for luma and 2 for colour.
4. For each block, the coefficients are chosen for the least `error + lambda × bits`: every coefficient may be rounded to the nearer level, to the one below it, or to zero, and the cheapest path through the block is found with the cost of zero runs counted. Lambda is larger in busy blocks, where an error shows less, and smaller in smooth ones. The first coefficient of a block (its mean) is only rounded.
5. The symbols are kept, about two bytes each, until the picture is done. Then Huffman tables are built for exactly these symbols (Annex K.2 of the standard) and the file is written.

The bit costs in step 4 come from the symbols coded so far; costs from the finished picture would save 0.3% more and take a second pass. The parameters were chosen by measuring SSIM on photos. Left out: progressive scans (1% in a trial), restart markers, arithmetic coding, anything but 8 bits and three components.

Only `+`, `−`, `×`, `÷` and square roots touch the samples and the constants are written out, which is why every engine gives the same bytes. No code or tables were taken from other JPEG encoders.

The probability and quantizer tables in `packages/image-recode/src/webp/tables.ts` are generated from the text of RFC 6386 by `packages/image-recode/scripts/gen-tables.mjs`. No code or tables were taken from libwebp or other packages.

## JavaScript, TypeScript and module formats

The package ships compiled JavaScript (ES modules) with type declarations next to it. Nothing in it needs TypeScript or a build step:

- **A bundler without TypeScript** (Vite, webpack, Next): `import { convertImage } from 'image-recode'`.
- **No bundler:** a page with `<script type="module">` can import `node_modules/image-recode/dist/index.js` directly, or by name through an import map. The encoder, its worker and the metadata code are still loaded only when needed.
- **CommonJS:** the package is ES modules only. `require('image-recode')` works in bundlers, and in Node 22.12 or newer (also 20.19), where `require` can load ES modules. Older Node and tools that turn `import` into `require` without that support (some Jest setups) need `await import('image-recode')`.
- **Without type checking** the library checks its arguments itself: a path, a URL, an `ArrayBuffer` or an `<img>` in place of the `File`, an unknown format, a misspelt option name or a quality given as a string all reject with `invalid-options` and a message that says what was expected.

`packages/image-recode/test/consumers` holds a plain JavaScript app for each of these, built against the packed package.

The package depends on nothing. The code that reads, edits and removes metadata is shared with `edit-metadata`, the second package of this repository; it is compiled into this one, not installed beside it.

## Bundlers and Content-Security-Policy

The worker is loaded with `new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })`. Vite, webpack 5 and Next (Turbopack) all recognise this and emit the worker as a separate file; `packages/image-recode/test/consumers` builds an app with each and runs it in a browser. The Next app also uses both React hooks.

The worker file comes from your own origin, so `worker-src 'self'` is enough. A worker built from a `blob:` URL would need `worker-src blob:`, which strict policies do not allow. If the worker cannot start at all, the WebP encoder runs on the main thread instead, and JPEG is written by the browser's canvas.

SVG input is the one part that needs more than `'self'`: the file, with its size written in, is given to an `<img>` as a `blob:` address, so `img-src` has to allow `blob:`; an SVG with `foreignObject` goes as a `data:` address and needs `data:` there. Without them the call rejects with `decode-failed`, and the message names the policy. Under `default-src 'self'; img-src 'self' blob:` an SVG without `foreignObject` was converted in Chromium 156.
