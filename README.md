# image-recode

Convert images in the browser and always get the format you asked for, Safari included.

```ts
import { convertImage } from 'image-recode';

const { file, encoder } = await convertImage(photo, {
  to: 'webp', // 'webp' | 'jpeg' | 'png'
  quality: 80, // 0..100; not accepted for 'png'
  maxWidth: 1600,
  signal, // optional AbortSignal
});

file.type; // 'image/webp' in every browser
encoder; // 'native' | 'own'
```

> **Status: work in progress.** This is the first milestone. The package is private and not published to npm.

## Why

`canvas.toBlob(callback, 'image/webp')` does not fail in a browser that cannot write WebP. It quietly returns a PNG. Safari does this, so code that "converts to WebP" uploads PNG files from every iPhone.

image-recode lets the browser do everything it can do (decoding, EXIF rotation, resizing, JPEG and PNG encoding, and WebP encoding where it exists). It then checks the first bytes of the result. Only if the browser did not produce WebP does it download its own encoder and run it in a worker.

## What works today

- `convertImage(file, options)` for WebP, JPEG and PNG.
- A lossy WebP (VP8) encoder written in TypeScript from [RFC 6386](https://www.rfc-editor.org/rfc/rfc6386). No WebAssembly, no runtime dependencies.
- The encoder is a separate lazy chunk. Browsers that write WebP themselves never download it.
- Errors carry a stable `code` (see below). You never get a file in a different format.

Not yet:

- **Transparency in the own encoder.** A transparent image in a browser without native WebP rejects with `alpha-unsupported`.
- **Metadata.** `metadata: 'keep'` and `'keep-with-gps'` are typed but reject with `metadata-unsupported`. Canvas drops EXIF and XMP, which is the `'strip'` behaviour.
- AVIF and HEIC output, a React hook.

## Errors

`convertImage` rejects with an `ImageRecodeError` whose `code` is one of:

| Code | Meaning |
| --- | --- |
| `invalid-options` | Unknown format, quality outside 0..100, bad `maxWidth` |
| `aborted` | The `signal` was aborted |
| `decode-failed` | The browser could not read the input as an image |
| `too-large` | Larger than the browser's canvas or the format (WebP: 16383 px per side) allows |
| `alpha-unsupported` | Transparent input and the own encoder was needed |
| `metadata-unsupported` | A metadata mode other than `'strip'` |
| `encode-failed` | No encoder produced the requested format |

## Measurements

Everything here was measured on this code, on an Apple M4 with Node 24.

**Download size**, minified and gzipped (`npm run size`):

| Part | When it loads | Size |
| --- | --- | --- |
| Core | Always | 1.73 KB |
| WebP encoder and worker | Only when the browser cannot write WebP | 6.94 KB |

**File size against libwebp 1.6.0** (`npm run bench`). For each image the script finds the `cwebp` quality that gives the same PSNR and compares file sizes. The set is 14 photos and textures, 1600 px on the long side, which are not part of this repository.

| Quality | Mean | Best | Worst |
| --- | --- | --- | --- |
| 75 | +5.8% | −25.3% | +15.9% |
| 30, 50 and 90 | +6.9% | −27.6% | +20.5% |

PSNR is a blunt metric, and libwebp tunes for how images look rather than for PSNR. Read these numbers as "about the same size at the same numeric error", not as a claim about visual quality.

**Speed:** about 16 megapixels per second in Node on the same set. Not yet measured in Safari or on a phone.

## How the encoder works

`src/webp/vp8.ts` is one pass over 16×16 macroblocks:

1. RGB to YUV 4:2:0 (BT.601), padded to whole macroblocks.
2. For each macroblock, try the four 16×16 intra modes and keep the one with the smallest residual.
3. Transform the residual (4×4 DCT, then a Walsh–Hadamard transform over the 16 luma DCs) and quantize.
4. Rebuild the pixels with the exact inverse transforms from the RFC, because the next macroblock predicts from them.
5. Count how often each branch of the token tree is taken, send better probabilities where that saves bits, then write the tokens through the boolean entropy coder.

Left out on purpose for now: 4×4 luma prediction, segments, rate-distortion optimisation. The files are valid; they are a few percent larger than a tuned encoder's.

The probability and quantizer tables in `src/webp/tables.ts` are generated from the text of the RFC by `scripts/gen-tables.mjs`. No code or tables were taken from libwebp or other packages.

## Tests

```sh
npm test          # unit and codec tests (Node)
npm run typecheck
npm run size      # bundle size with budgets
npm run bench -- path/to/images 50 75 90
npm run manual    # local page for checking a real browser
```

- **Codec tests** need the libwebp tools (`cwebp`, `dwebp`) on `PATH` and are skipped without them. Every encoded file is opened by `dwebp`, and the decoded samples must equal the encoder's own reconstruction exactly. Covered: 1×1, odd sizes, noise, flat colour, 12.6 megapixels and the 16383 px limit.
- **Browser check** is manual for now: `npm run manual` serves `test/browser/manual.html` on localhost. It reports what the browser's canvas returns for WebP, which encoder ran, and whether the encoder chunk was downloaded.

Test images are generated in code (`test/fixtures/synthetic.ts`), so the repository holds no binary fixtures.

## Requirements

Browsers with `createImageBitmap`, module workers and `OffscreenCanvas` or `<canvas>`. If the worker cannot start (a strict CSP, an unusual bundler), the encoder runs on the main thread instead.

## License

MIT
