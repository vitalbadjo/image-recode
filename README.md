# image-recode

Convert images in the browser and always get the format you asked for, Safari included.

```ts
import { convertImage } from 'image-recode';

const { file, encoder, warnings } = await convertImage(photo, {
  to: 'webp', // 'webp' | 'jpeg' | 'png'
  quality: 80, // 0..100; not accepted for 'png'
  maxWidth: 1600, // never upscales
  metadata: 'keep', // 'strip' (default) | 'keep' | 'keep-with-gps'
  signal, // optional AbortSignal
});

file.type; // 'image/webp' in every browser
encoder; // 'native' | 'own'
warnings; // metadata that had to be left out; usually []
```

> **Status: work in progress.** The package is private and not published to npm.

## Why

`canvas.toBlob(callback, 'image/webp')` does not fail in a browser that cannot write WebP. It quietly returns a PNG. Safari does this, so code that "converts to WebP" uploads PNG files from every iPhone.

image-recode lets the browser do everything it can do (decoding, EXIF rotation, resizing, JPEG and PNG encoding, and WebP encoding where it exists). It then checks the first bytes of the result. Only if the browser did not produce WebP does it download its own encoder and run it in a worker.

## What works today

- `convertImage(file, options)` for WebP, JPEG and PNG.
- A lossy WebP (VP8) encoder written in TypeScript from [RFC 6386](https://www.rfc-editor.org/rfc/rfc6386) and [RFC 9649](https://www.rfc-editor.org/rfc/rfc9649). No WebAssembly, no runtime dependencies.
- Transparency in WebP. Colour is lossy, the alpha channel is stored exactly.
- EXIF and XMP carried from JPEG, PNG and WebP inputs to any of the three outputs, with or without the place the photo was taken.
- The encoder and the metadata code are separate lazy chunks. A page that never needs them never downloads them.
- Errors carry a stable `code`. You never get a file in a different format.

Not yet: AVIF and HEIC output, a React hook, metadata from HEIC inputs.

## Options

| Option | Applies to | Meaning |
| --- | --- | --- |
| `to` | all | `'webp'`, `'jpeg'` or `'png'` |
| `quality` | webp, jpeg | 0..100, default 80 |
| `maxWidth` | all | Downscale to this width, keeping the aspect ratio. Never upscales |
| `background` | jpeg | CSS colour painted under transparent areas. Default `'#ffffff'` |
| `metadata` | all | `'strip'` (default), `'keep'` or `'keep-with-gps'` |
| `signal` | all | Aborts the conversion, also while the worker is encoding |

## Metadata

The input is always rotated as its EXIF orientation says, in every mode.

| Mode | EXIF and XMP | Place (GPS) |
| --- | --- | --- |
| `'strip'` (default) | not carried over | not carried over |
| `'keep'` | carried over | removed from EXIF and from XMP |
| `'keep-with-gps'` | carried over | kept |

In both `keep` modes:

- **Orientation is set to 1**, because the pixels are already upright. Size tags are set to the new size.
- **Never carried over:** the EXIF thumbnail, MakerNote, an ICC profile, the XMP thumbnail, and XMP/IPTC/Photoshop blocks stored inside EXIF.
- **"Place" in XMP** means every `GPS…` property, `photoshop:City`, `State`, `Country`, `Iptc4xmpCore:Location`, `CountryCode`, and `Iptc4xmpExt:LocationCreated` and `LocationShown`.
- The byte order of the EXIF block is kept as it was.

Metadata never costs you the image. If a block cannot be carried over, the conversion still succeeds and `warnings` says what was left out:

| Warning | Meaning |
| --- | --- |
| `exif-invalid` | The EXIF block could not be read. Single unreadable entries are skipped silently |
| `xmp-invalid` | The XMP packet is not UTF-8 XMP |
| `exif-too-large`, `xmp-too-large` | The block does not fit into a JPEG segment (64 KB). JPEG output only |
| `metadata-source-unsupported` | The input is not JPEG, PNG or WebP |
| `metadata-failed` | The result could not take metadata; it has none |

## Errors

`convertImage` rejects with an `ImageRecodeError` whose `code` is one of:

| Code | Meaning |
| --- | --- |
| `invalid-options` | Unknown format, quality outside 0..100, bad `maxWidth`, `background` that is not a CSS colour |
| `aborted` | The `signal` was aborted |
| `decode-failed` | The browser could not read the input as an image |
| `too-large` | Larger than the browser's canvas or the format (WebP: 16383 px per side) allows |
| `encode-failed` | No encoder produced the requested format |

## Measurements

Everything here was measured on this code, on an Apple M4 with Node 24.

**Download size**, minified and gzipped (`npm run size`):

| Part | When it loads | Size |
| --- | --- | --- |
| Core | Always | 2.01 KB |
| WebP encoder and worker | Only when the browser cannot write WebP | 8.97 KB |
| Metadata | Only for `metadata: 'keep'` and `'keep-with-gps'` | 3.29 KB |

**File size against libwebp 1.6.0** (`npm run bench`). For each image the script finds the `cwebp` quality that gives the same PSNR and compares file sizes. The set is 14 opaque photos and textures, 1600 px on the long side, which are not part of this repository.

| Quality | Mean | Best | Worst |
| --- | --- | --- | --- |
| 75 | +5.8% | −25.3% | +15.9% |
| 30, 50 and 90 | +6.9% | −27.6% | +20.5% |

PSNR is a blunt metric, and libwebp tunes for how images look rather than for PSNR. Read these numbers as "about the same size at the same numeric error", not as a claim about visual quality.

**Speed:** about 16 megapixels per second in Node on the same set. Not yet measured in Safari, on a phone, or for transparent images.

## How the encoder works

`src/webp/vp8.ts` is one pass over 16×16 macroblocks:

1. RGB to YUV 4:2:0 (BT.601), padded to whole macroblocks.
2. For each macroblock, try the four 16×16 intra modes and keep the one with the smallest residual.
3. Transform the residual (4×4 DCT, then a Walsh–Hadamard transform over the 16 luma DCs) and quantize.
4. Rebuild the pixels with the exact inverse transforms from the RFC, because the next macroblock predicts from them.
5. Count how often each branch of the token tree is taken, send better probabilities where that saves bits, then write the tokens through the boolean entropy coder.

Left out on purpose for now: 4×4 luma prediction, segments, rate-distortion optimisation. The files are valid; they are a few percent larger than a tuned encoder's.

`src/webp/alpha.ts` stores transparency as a lossless image stream in an `ALPH` chunk: one of four prediction filters, then literals and copies from the pixel on the left or above, then prefix codes. Colour under fully transparent pixels is replaced with the nearest visible colour of the row, so that soft edges do not pick up a dark fringe.

The probability and quantizer tables in `src/webp/tables.ts` are generated from the text of RFC 6386 by `scripts/gen-tables.mjs`. No code or tables were taken from libwebp or other packages.

## Bundlers and Content-Security-Policy

The worker is loaded with `new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })`. Vite, webpack 5 and Next (Turbopack) all recognise this and emit the worker as a separate file; `test/consumers` builds an app with each and runs it in a browser.

The worker file comes from your own origin, so `worker-src 'self'` is enough. A worker built from a `blob:` URL would need `worker-src blob:`, which strict policies do not allow. If the worker cannot start at all, the encoder runs on the main thread instead.

## Tests

```sh
npm test          # unit, codec and metadata tests (Node)
npm run typecheck
npm run size      # bundle size with budgets
npm run bench -- path/to/images 50 75 90
npm run consumers # build the Vite, webpack and Next apps in test/consumers
npm run manual    # local page for checking a real browser
```

- **Codec tests** need the libwebp tools (`cwebp`, `dwebp`) on `PATH`. Every encoded file is opened by `dwebp`. Decoded colour must equal the encoder's own reconstruction exactly, and decoded alpha must equal the input exactly. Covered: 1×1, odd sizes, noise, flat colour, soft and hard transparency, 12.6 megapixels and the 16383 px limit.
- **Metadata tests** need Python with Pillow, and `webpmux`. Pillow and `webpmux` write some of the inputs and read every result, so nothing is checked only by this library's own reader. Covered: 96 combinations of input container, byte order, output and mode; rotation; GPS in EXIF and in XMP; ten thousand damaged EXIF blocks; oversized blocks.
- Tests whose tools are missing are skipped, not failed.
- **Browser check** is manual: `npm run manual` serves `test/browser/manual.html` on localhost.

Test images and metadata are generated in code (`test/fixtures`), so the repository holds no binary fixtures.

## Requirements

Browsers with `createImageBitmap`, module workers and `OffscreenCanvas` or `<canvas>`.

## License

MIT
