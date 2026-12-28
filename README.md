# image-recode

Convert, resize and compress images in the browser, and always get the format you asked for, Safari included. WebP, JPEG, AVIF and PNG out; whatever the browser opens, plus HEIC, in. Animated GIF to smaller GIF or animated WebP, and a part of a video to either. No runtime dependencies, no server.

Try it on your own pictures: [webtricks.dev/image-recode](https://webtricks.dev/image-recode).

```js
import { convertImage } from 'image-recode';

const { file, encoder, warnings } = await convertImage(photo, {
  to: 'webp', // 'webp' | 'jpeg' | 'avif' | 'png'
  quality: 80, // 0..100; ignored for 'png'
  resize: { width: 1600 }, // keeps the proportions, never enlarges
  metadata: 'keep', // 'strip' (default) | 'keep' | 'keep-with-gps'
  maxBytes: 1_000_000, // optional: never larger than this
  signal, // optional AbortSignal
});

file.type; // 'image/webp' in every browser
encoder; // 'native' | 'own'
warnings; // metadata that had to be left out; usually []
```

## Why

`canvas.toBlob(callback, 'image/webp')` does not fail in a browser that cannot write WebP. It quietly returns a PNG. Safari does this, so code that "converts to WebP" uploads PNG files from every iPhone.

image-recode lets the browser do what it does well: decoding, turning by EXIF, resizing, PNG, and WebP where it exists. Then it checks the first bytes of the result. Only if the browser did not produce WebP does it download its own encoder and run it in a worker. JPEG and AVIF always come from the library's own encoders, so JPEG files are smaller than the canvas makes them, and AVIF works in browsers that cannot write it.

- **The WebP, JPEG and AVIF encoders are written for this library** from the specifications, and each one is downloaded only when it is needed. The core is 3 KB.
- **Metadata is under your control.** By default it is removed. You can keep it without the place, or with it, and change single fields without re-encoding.
- **Errors carry a stable `code`.** You never get a file in a different format.

## Install

```sh
npm install image-recode
```

ES modules with type declarations. The examples are plain JavaScript and work as they are; TypeScript projects get the types from the same package.

## Several files

One at a time, so memory holds one decoded picture. A file that fails does not stop the others.

```js
import { convertImages } from 'image-recode';

for await (const { source, file, error } of convertImages(input.files, { to: 'webp', resize: { width: 1600 } })) {
  if (error) console.warn(source.name, error.code);
  else upload(file);
}
```

## Options

| Option | Applies to | Meaning |
| --- | --- | --- |
| `to` | all | `'webp'`, `'jpeg'`, `'avif'` or `'png'` |
| `quality` | webp, jpeg, avif | 0..100, default 80 |
| `resize` | all | `{ width, height, fit, upscale }`, see [Resizing](#resizing) |
| `background` | jpeg, and `fit: 'contain'` in any format | CSS colour for transparent areas in JPEG (default white) and for margins |
| `chroma` | jpeg, avif | `'4:2:0'` or `'4:4:4'`. JPEG uses `'4:2:0'` unless told otherwise; take `'4:4:4'` for screenshots and coloured text. AVIF chooses from the picture |
| `metadata` | all | `'strip'` (default), `'keep'` or `'keep-with-gps'` |
| `editMetadata` | all | Fields to set or remove in the result |
| `maxBytes` | all | The largest file allowed, metadata included. See [A size limit](#a-size-limit) |
| `signal` | all | Aborts the conversion, also while the worker is encoding |

All formats and options in detail: [docs/usage.md](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md). Error codes: [docs/usage.md#errors](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#errors).

## Resizing

```js
await convertImage(photo, { to: 'webp', resize: { width: 1600 } }); // at most 1600 wide
await convertImage(photo, { to: 'webp', resize: { width: 1200, height: 1200 } }); // fits into 1200x1200
await convertImage(photo, { to: 'jpeg', resize: { width: 400, height: 400, fit: 'cover' } }); // cropped to 400x400
await convertImage(logo, { to: 'png', resize: { width: 512, height: 512, fit: 'contain' } }); // 512x512 with margins
```

Nothing is enlarged unless you add `upscale: true`; a picture too small for `'cover'` is only cropped to the proportions. Sizes are counted after the picture is turned as its EXIF says. Some browsers skip pixels when they shrink a picture a lot; the library checks for that and then uses its own filter. [More about resizing](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#resizing).

## A size limit

```js
const { file, quality, width, height } = await convertImage(photo, { to: 'jpeg', maxBytes: 1_000_000 });
```

The file is never larger than `maxBytes`, EXIF and XMP included. `quality` (default 80) is the highest quality tried. If the file does not fit, the quality goes down to 60 (or to your `quality`, if that is lower). If it still does not fit, the picture is made smaller, drawn again from the original, with the quality kept between 60 and the highest. A result between 90% and 100% of the limit is good enough. The result tells you what was chosen: `quality`, `width` and `height`.

- With `fit: 'cover'` or `'contain'` the size stays as asked, and the quality may go below 60 instead. With `'inside'` the width and height are the largest size.
- PNG has no quality: only the size changes.
- If it cannot fit, for example when the metadata alone is larger, the promise rejects with `'over-limit'`. The `signal` stops the search between passes.
- Each pass encodes the picture again, so it costs time: one full encode in most cases, two or three when the limit is far below the picture (those on a smaller picture). Above 3 megapixels the quality is first chosen on 1 megapixel of tiles taken over the whole picture.

[How the size is chosen, and what it costs](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#a-size-limit).

## Animated GIF

```js
import { convertGif } from 'image-recode/gif';

const { file, warnings } = await convertGif(gif, {
  to: 'webp', // 'webp' (animated) | 'gif'
  quality: 80, // 100 keeps every pixel
  resize: { width: 480 }, // as in convertImage
  dither: true, // optional: left out, the library decides
});
```

GIF to GIF writes only what changed in each frame and never returns a larger file (`'source-kept'`). GIF to WebP takes, frame by frame, the smaller of lossy and lossless. `dither` matters where colours are chosen again, mostly with `resize` to GIF; left out, the library dithers smooth areas only, never flat backgrounds or text, and keeps still parts still. `convertImage` on an animated GIF takes the first frame and warns `'animation-lost'`. [Details, limits and measurements](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#animated-gif).

## Video to GIF or WebP

```js
import { convertVideo } from 'image-recode/gif';

const { file, warnings } = await convertVideo(video, {
  to: 'webp', // 'webp' (animated) | 'gif'
  start: 2, // seconds
  end: 6,
  fps: 10, // the default; at most 30
  resize: { width: 480, height: 480 }, // the default, never enlarged; at most 1280
  onProgress: (done, total) => (bar.value = done / total), // optional: pictures written so far
});
```

**An MP4 is lighter.** The same 6 seconds at 480×270 came out 60 KB as an H.264 MP4, 253 KB as animated WebP and 544 KB as GIF, and the MP4 was the closest to the original. Where a page can show a `<video autoplay muted loop playsinline>`, use that. Make a GIF or WebP for the places that take only pictures.

MP4 and QuickTime (H.264, HEVC, AV1, VP9) are read by the library and decoded with WebCodecs; other videos the browser plays, WebM included, by seeking a `<video>`, which is slower. HDR from phones (HLG, PQ) gets the same colours in every browser, by ITU-R BT.2408, instead of Chrome's darker drawing. GIF: a palette per picture, noise averaged over the next frames, unchanged pixels transparent, dithering only on smooth shading. WebP: only the changed 8×8 blocks. At most 60 seconds, 600 pictures and 1280 pixels a side; longer is an error before anything is decoded, never a quiet cut. [Details and measurements](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#video-to-gif-or-webp).

## React

```jsx
import { useConvertImage } from 'image-recode/react';

function Upload() {
  const { convert, cancel, status, result, error } = useConvertImage();
  return (
    <>
      <input
        type="file"
        accept="image/*"
        onChange={(event) => convert(event.target.files[0], { to: 'webp', resize: { width: 1600 } })}
      />
      {status === 'converting' && <button onClick={cancel}>Cancel</button>}
      {status === 'done' && <p>{result.file.name}: {result.file.size} bytes</p>}
      {status === 'error' && <p>Could not convert: {error.code}</p>}
    </>
  );
}
```

`useConvertImages` does the same for a list of files and adds `items`, `done` and `total` for progress. React is an optional peer dependency. [Both hooks in full](https://github.com/vitalbadjo/image-recode/blob/main/docs/react.md).

## Metadata

| Mode | EXIF and XMP | Place (GPS) |
| --- | --- | --- |
| `'strip'` (default) | not carried over | not carried over |
| `'keep'` | carried over | removed from EXIF and from XMP |
| `'keep-with-gps'` | carried over | kept |

The picture is always turned upright, and the orientation tag is set to match. Metadata never costs you the image: what cannot be carried over is named in `warnings`. [All rules and warnings](https://github.com/vitalbadjo/image-recode/blob/main/docs/metadata.md).

## Editing metadata

JPEG, PNG and WebP, without re-encoding: the compressed image is copied byte for byte.

```js
import { editMetadata, readMetadata, stripMetadata } from 'image-recode';

await readMetadata(photo); // { author, description, copyright, takenAt, location, orientation }

const { file } = await editMetadata(photo, {
  author: 'Ann Author',
  takenAt: '2024-05-06T07:08:09+02:00',
  location: null, // null removes a field; fields you leave out stay as they are
});

const { file: clean } = await stripMetadata(photo); // keeps the colour profile and the orientation
```

Where each field is written, what is refused and why: [docs/metadata.md](https://github.com/vitalbadjo/image-recode/blob/main/docs/metadata.md#editing-metadata).

Only need metadata? [`edit-metadata`](https://github.com/vitalbadjo/image-recode/tree/main/packages/edit-metadata), the second package of this repository, has these functions without the converter, also edits and cleans HEIC and AVIF, and works in Node.

## Measurements

**What a page downloads**, minified and gzipped:

| Part | When it loads | Size |
| --- | --- | --- |
| Core | Always | 3.24 KB |
| Size limit | Only with `maxBytes` | 1.85 KB |
| WebP encoder | Only when the browser cannot write WebP | 13.35 KB |
| GIF | Only if you import `image-recode/gif`; WebP output adds 3.65 KB and the WebP encoder | 11.07 KB |
| Video | Only for `convertVideo`, on top of the GIF entry; WebP output as above | 20.57 KB |
| JPEG encoder | Only for `to: 'jpeg'` | 3.76 KB |
| AVIF encoder | Only for `to: 'avif'` | 53.35 KB |
| Reading HEIC | Only for a file the browser cannot open, and for metadata from AVIF and HEIC | 4.55 KB |
| Metadata | Only for the `'keep'` modes | 4.54 KB |
| React hooks | Only if you import `image-recode/react` | 1.00 KB |

**File size at equal quality** (SSIM of brightness; a number, not an eye):

| Output | Compared with | This library's file |
| --- | --- | --- |
| JPEG, 11 photos | Chrome's canvas, quality 60 to 90 | 16% smaller on average |
| JPEG, 11 photos | mozjpeg tuned for SSIM | from 2% larger (progressive) to 3% smaller (baseline) |
| WebP, 14 photos and textures | libwebp at quality 75 | 8% larger on average |
| WebP with transparency, 5 images | libwebp at quality 75 | 17.5% larger on average |
| AVIF, 14 camera photos | libaom at speed 6 (jSquash) | a median 3% larger, from 1% smaller to 22% larger on a smooth picture |
| AVIF, 6 screenshots | libaom at speed 6 (jSquash) | 24% to 64% smaller on four, 10% and 17% larger on two |

**Animated GIF** (five open GIFs; time in Safari 27.2 on an Apple M4):

| GIF | GIF at quality 80 | WebP at quality 75 |
| --- | --- | --- |
| Video of a person, 540×304, 2.0 MB | −1.8%, 2.2 s | −61.8%, 1.0 s |
| Video of a dancer, 4.4 MB | 0% (kept), 9 s in Node | −25.3%, 3.7 s in Node |
| Animated faces, 768×256, 5.6 MB | −74.7%, 1.9 s | −91.5%, 1.1 s |
| Terminal recording, 1776×764, 1.0 MB | −54.8%, 3.3 s | −67.1%, 3.2 s |
| Terminal recording, 1200×600, 0.4 MB | −45.9%, 1.2 s | −62.2%, 0.8 s |

**Time for 12 megapixels** at quality 80, with the library's encoders:

| Output | Apple M4 | iPhone, Safari 27.2 |
| --- | --- | --- |
| JPEG | 0.35 s in Safari, 0.5 s in Chrome | 0.3 s |
| WebP | about 0.9 s in Node | 1.5 s |
| AVIF, four workers | 1.5 s | 4.3 s |

The iPhone figures were taken with a Safari protection turned off that slows JavaScript down on pages served over plain http. With it on, such a page was dozens of times slower; a page over https was not measured.

**What `quality` means.** JPEG at a given number comes out as close to the original as Chrome's JPEG at that number, and AVIF about as close as this library's WebP. libaom counts differently: quality 60 in jSquash is about 82 here.

Every table, photo by photo, with the methods: [docs/measurements.md](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md). The table of AVIF qualities: [the quality scale](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#the-quality-scale-of-avif).

## Browsers

| Browser | State |
| --- | --- |
| Chrome 158, macOS | Checked, with apps built by Vite, webpack, Next and without a bundler, and both React hooks |
| Safari 27.2, macOS | Checked; not the bundled apps and the hooks |
| Safari 27.2 and Chrome 159, iPhone | Checked over plain http, the encoders' speed too; not memory with large photos and not real HEIC photos from a camera |
| Firefox | A current version was not checked. Version 101 cannot run `convertImage` |
| Chrome on Android, Safari on iPad | Not checked |

It needs `createImageBitmap` (with `imageOrientation: 'from-image'`), module workers and `OffscreenCanvas` or `<canvas>`. A strict Content-Security-Policy works with `worker-src 'self'`; for AVIF at full speed add `'wasm-unsafe-eval'` to `script-src`, otherwise a slower JavaScript version of the same encoder runs. What exactly was run where: [docs/testing.md](https://github.com/vitalbadjo/image-recode/blob/main/docs/testing.md#browsers). Bundlers and policies: [docs/how-it-works.md](https://github.com/vitalbadjo/image-recode/blob/main/docs/how-it-works.md#bundlers-and-content-security-policy).

## Limitations

- **AVIF is slow on phones**, almost three times slower than on a Mac. For full-size camera photos shrink first with `resize`, or take WebP.
- **AVIF files wider than 2048 pixels made by version 0.3.0 may be broken.** Make them again with 0.3.1 or later. It concerns screenshots above all, and some dark or JPEG-saved photos.
- **Screenshots saved as JPEG** before they become AVIF may be taken for photos and come out up to 30% larger than they could be.
- **8 bits per channel, sRGB.** Wide colour and HDR are lost, in AVIF too. No HEIC output. Animation only through `image-recode/gif`, from GIF or video. HDR video becomes 8-bit sRGB too.
- **HEIC on input** needs a browser that opens it (Safari) or has a video decoder for it (Chrome on a Mac). Elsewhere the call ends in `decode-failed`.
- **JPEG is baseline**, not progressive. The library's WebP is lossy only, with an exact alpha channel.
- **Editing and removing metadata** covers JPEG, PNG and WebP, not AVIF and HEIC.
- One picture is decoded in memory at a time, at full size: about 4 bytes per pixel and more. A photo a phone cannot hold ends in `too-large` or `encode-failed`.

[All limitations](https://github.com/vitalbadjo/image-recode/blob/main/docs/testing.md#limitations).

## More

- [How the encoders work](https://github.com/vitalbadjo/image-recode/blob/main/docs/how-it-works.md)
- [Changes by version](https://github.com/vitalbadjo/image-recode/blob/main/packages/image-recode/CHANGELOG.md)
- [How to contribute](https://github.com/vitalbadjo/image-recode/blob/main/CONTRIBUTING.md)

## License

MIT, see [LICENSE](https://github.com/vitalbadjo/image-recode/blob/main/LICENSE). Written by [Vitaliy Zhalnin](https://vitaliy.webtricks.dev) ([GitHub](https://github.com/vitalbadjo)).

The AVIF encoder is an implementation of AV1, which is covered by the [Alliance for Open Media Patent License 1.0](https://aomedia.org/license/patent-license/), a royalty-free patent license. Its text comes with the package in [LICENSE-AV1-PATENTS](https://github.com/vitalbadjo/image-recode/blob/main/LICENSE-AV1-PATENTS). The code of this library stays under MIT.
