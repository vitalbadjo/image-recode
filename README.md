# image-recode

Convert images in the browser and always get the format you asked for, Safari included.

```js
import { convertImage } from 'image-recode';

const { file, encoder, warnings } = await convertImage(photo, {
  to: 'webp', // 'webp' | 'jpeg' | 'avif' | 'png'
  quality: 80, // 0..100; ignored for 'png'
  resize: { width: 1600 }, // keeps the proportions, never enlarges; see Resizing
  metadata: 'keep', // 'strip' (default) | 'keep' | 'keep-with-gps'
  signal, // optional AbortSignal
});

file.type; // 'image/webp' in every browser
encoder; // 'native' | 'own'
warnings; // metadata that had to be left out; usually []
```

Several files with the same options, one at a time:

```js
import { convertImages } from 'image-recode';

for await (const { source, file, error } of convertImages(input.files, { to: 'webp', resize: { width: 1600 } })) {
  if (error) console.warn(source.name, error.code);
  else upload(file);
}
```

Read and change single metadata fields without re-encoding:

```js
import { editMetadata, readMetadata } from 'image-recode';

await readMetadata(photo); // { author, description, copyright, takenAt, location, orientation }

const { file } = await editMetadata(photo, {
  author: 'Ann Author',
  takenAt: '2024-05-06T07:08:09+02:00',
  location: null, // null removes a field; fields you leave out stay as they are
});
```

Or remove everything, again without re-encoding:

```js
import { stripMetadata } from 'image-recode';

const { file } = await stripMetadata(photo); // keeps the colour profile and the orientation
```

The examples are plain JavaScript and work as they are; TypeScript projects get the types from the same package.

## Two packages

This repository holds two packages:

- **`image-recode`**, described on this page. Its source is in [`packages/image-recode`](https://github.com/vitalbadjo/image-recode/tree/main/packages/image-recode).
- **[`edit-metadata`](https://github.com/vitalbadjo/image-recode/tree/main/packages/edit-metadata)**: the metadata functions alone, for JPEG, PNG and WebP, without the converter. It also tells whether a file can be edited before you try, and works in Node.

## Install

```sh
npm install image-recode
```

ES modules with type declarations, no runtime dependencies. It runs in the browser; see [Requirements](#requirements) and [what was and was not tested](#browsers).

## Why

`canvas.toBlob(callback, 'image/webp')` does not fail in a browser that cannot write WebP. It quietly returns a PNG. Safari does this, so code that "converts to WebP" uploads PNG files from every iPhone.

image-recode lets the browser do what it does well (decoding, EXIF rotation, resizing, PNG encoding, and WebP encoding where it exists). It then checks the first bytes of the result. Only if the browser did not produce WebP does it download its own encoder and run it in a worker.

JPEG is the exception: the library writes it with its own encoder in every browser, because that gives smaller files than the canvas at the same quality, and the same file whichever browser made it. See [JPEG](#jpeg).

## What works today

- `convertImage(file, options)` for WebP, JPEG, AVIF and PNG, with resizing to a width, a box or an exact size (`inside`, `cover`, `contain`).
- `convertImages(files, options)` for several files, one at a time.
- `useConvertImage()` and `useConvertImages()` for React, from `image-recode/react`.
- Shrinking with the library's own filter in browsers whose canvas skips pixels, found out by a check of the browser, not by its name.
- A lossy WebP (VP8) encoder written in TypeScript from [RFC 6386](https://www.rfc-editor.org/rfc/rfc6386) and [RFC 9649](https://www.rfc-editor.org/rfc/rfc9649). No WebAssembly, no runtime dependencies.
- Transparency in WebP. Colour is lossy, the alpha channel is stored exactly.
- A baseline JPEG encoder written in TypeScript from [ITU-T T.81](https://www.itu.int/rec/T-REC-T.81), used in every browser. No WebAssembly either.
- An AVIF encoder for photos and screenshots, written in C from the AV1 specification and built to WebAssembly, in up to four workers, with the same encoder as JavaScript where WebAssembly cannot run. See [AVIF output](#avif-output).
- AVIF and HEIC on input. AVIF is opened by the browser. HEIC is opened by the browser where it can (Safari); elsewhere the library reads the HEIC container itself and hands the coded picture to the browser's video decoder (WebCodecs), as in Chrome on a Mac. See [AVIF and HEIC input](#avif-and-heic-input).
- EXIF and XMP carried from JPEG, PNG, WebP, AVIF and HEIC inputs to any of the four outputs, with or without the place the photo was taken.
- `readMetadata(file)` and `editMetadata(file, edit)` for author, description, copyright, date, place and orientation in JPEG, PNG and WebP. The compressed image is copied byte for byte.
- `stripMetadata(file)` removes all metadata from JPEG, PNG and WebP without re-encoding.
- The encoders and the metadata code are separate lazy chunks. A page that never needs them never downloads them.
- Errors carry a stable `code`. You never get a file in a different format.

Not yet: HEIC output, editing the metadata of AVIF and HEIC files with `editMetadata()`.

## Options

| Option | Applies to | Meaning |
| --- | --- | --- |
| `to` | all | `'webp'`, `'jpeg'`, `'avif'` or `'png'` |
| `quality` | webp, jpeg, avif | 0..100, default 80 |
| `resize` | all | `{ width, height, fit, upscale }`. See [Resizing](#resizing) |
| `background` | jpeg, and `fit: 'contain'` in any format | CSS colour. In JPEG it is painted under transparent areas and in the margins, default `'#ffffff'`. In WebP and PNG it fills only the margins of `'contain'` |
| `chroma` | jpeg, avif | `'4:2:0'` or `'4:4:4'`. JPEG: `'4:2:0'` by default, see [JPEG](#jpeg). AVIF: chosen from the picture, see [AVIF output](#avif-output) |
| `metadata` | all | `'strip'` (default), `'keep'` or `'keep-with-gps'` |
| `editMetadata` | all | Fields to set or remove in the result, as in `editMetadata()` but without `orientation`. See below |
| `signal` | all | Aborts the conversion, also while the worker is encoding |

## JPEG

```js
await convertImage(photo, { to: 'jpeg', quality: 80 });
await convertImage(screenshot, { to: 'jpeg', chroma: '4:4:4' });
```

`to: 'jpeg'` downloads the library's JPEG encoder (3.76 KB) and runs it in a worker; `encoder` in the result is `'own'`.

- **`quality` means what it means in Chrome.** The scale is fitted to Chrome's canvas: on photos, the same number gives the same SSIM between 50 and 90. The file is smaller; by how much is under [Measurements](#measurements). Safari's canvas gives a better and much larger file for the same number, so in Safari the results now look like Chrome's, not like Safari's own. AVIF uses the same scale: at the same number its SSIM is close to this library's WebP. libaom, as jSquash runs it, counts differently: its 60 is about this library's 82; see [the quality scale of AVIF](#the-quality-scale-of-avif).
- **The same pixels give the same bytes** in Chrome, Safari and Node. The pixels themselves still come from the browser's decoder and its resizing, which differ between browsers.
- **`chroma`** is how colour is stored. `'4:2:0'` keeps it at half the resolution, as cameras and most encoders do. `'4:4:4'` keeps it at full resolution: for screenshots, drawings and text in colour, where thin coloured lines would otherwise smear. The file is larger: on the 11 photos of the measurement by 8% to 45%, about 30% on average. With `to: 'webp'` or `'png'` the option is refused as unknown. A wrong value is refused with `invalid-options` when the conversion starts, not when the options are first checked: this check lives with the encoder.
- **Transparent areas** take the `background` colour, white by default, as before.
- **Metadata** works as before: `metadata` and `editMetadata` are applied to the encoded file.
- **The file is baseline JPEG in JFIF**, not progressive, with Huffman tables made for the picture. It has no colour profile and no EXIF of its own; Safari's canvas used to add a small EXIF block, which is gone.
- **If the worker cannot start** (a Content-Security-Policy without `worker-src`, a bundler that does not emit it), the browser's canvas writes the JPEG as in 0.1 and `encoder` is `'native'`. The own encoder is not run on the page's thread: with a large photo it would hold the page.

## AVIF output

```js
const { file } = await convertImage(photo, { to: 'avif', quality: 80, metadata: 'keep' });
```

`to: 'avif'` downloads the library's AVIF encoder (53.25 KB, most of it the WebAssembly module) and runs it in workers; `encoder` in the result is `'own'`.

> **On a phone AVIF is almost three times slower than on a Mac.** A 12-megapixel photo at quality 80 took 4.3 s with four workers on an iPhone (Safari 27.2, 4 cores) against 1.5 s on an Apple M4. For full-size camera photos, shrink them first with `resize`, or take WebP. On the iPhone all checks of the manual page passed in Safari; memory with large photos and real HEIC photos from a camera were not checked there.

**Size.** Against libaom through jSquash at speed 6, at equal brightness quality (SSIM of luma), on 14 open camera photos of 9.7 to 16 megapixels this library's file is a median 2.9% larger, from 0.7% smaller to 22% larger; by colour (PSNR of R, G, B) a median 2.5% larger, from 0.4% smaller to 6% larger. Furthest behind are smooth pictures: snow with one leaf (+22%), white flowers (+11%), and the flat skies of the older test set (up to +32%); photos already saved as JPEG are a median 8% larger by brightness and 12% by colour. A dark night shot is 1% larger. Against libaom at speed 8 the files are up to 37% smaller (on one detailed photo, p05, the same size). Screenshots, by brightness, are 24% to 64% smaller on four of six and 10% to 17% larger on two. The method: at every jSquash quality from 45 to 80, this library's file of the same SSIM is found between its neighbouring qualities, not rounded up to a whole quality, which near 85 changes the size by 5% a step (3% to 16%); rounding up would have shown the camera photos 11% larger at jSquash's quality 60. Details under [Measurements](#avif-on-open-photos).

- **Workers.** A picture is cut into horizontal bands of about 1.5 megapixels, which AV1 codes as independent tiles; up to four workers code them at once, never more than the device reports cores. A picture of one band uses one worker. The bands depend only on the size of the picture, so the bytes are the same with one worker or four. 12 megapixels at quality 80 on an Apple M4: 5.0 s with one worker, 2.7 s with two, 1.55 s with four in Safari 27.2; 5.1, 2.6 and 1.5 s in Chrome 158. On an iPhone (Safari 27.2): 9.4, 5.9 and 4.3 s; see [Measurements](#avif-on-an-iphone). The tiles make the file 0.2% to 0.3% larger than one tile would.
- **Photos.** Each block's lambda follows the variance of its brightness, so flat areas, where errors show, get more bits than busy ones; the header asks the decoder to smooth block edges (deblocking) and to clean up around edges in brightness (CDEF); the transform of the best mode, the colour mode and where each block's coefficients end are chosen by what they really cost.
- **Screenshots and drawings** are told from photos by the encoder itself, from 8×8 blocks of the picture. A drawing has at least 30% of blocks with one colour or up to 8, and either drawn edges (of the blocks whose brightness spans 64 levels or more, at least 35% have one exact colour in 16 of their 64 pixels: the ink of text and lines) or no soft shading (at most 5% of blocks span 4 to 23 levels, and at least 2% span 64 or more). Dark, soft and JPEG-saved photos also have many blocks of few colours, but neither of the other two; version 0.3.0 looked at the first sign alone. Of 141 pictures (the photos and screenshots of [Measurements](#avif-photos-and-screenshots-after-editing) with their dark, noisy, soft, enlarged and re-saved variants) 0.3.0 took 44 of the 99 photos for drawings; now one picture is taken wrongly: a screenshot enlarged 1.5 times and saved as JPEG 75, coded as a photo, 3% larger at equal brightness quality and 13% at equal colour. A drawing is coded with palettes of 2 to 8 shades of brightness, copies of blocks already coded in the same picture (with them the format leaves out the smoothing filters of the whole picture), the identity transform for sharp edges, and its colours at full resolution (4:4:4). On generated screenshots, a logo, a diagram and a page with a photo, at equal quality that made the files 58% to 83% smaller than without these tools and 44% to 76% smaller than this library's WebP. A 1280×800 screenshot takes 0.4 to 1.4 s at qualities 50 to 90 in Node on an Apple M4.
- **`chroma`** decides how colour is stored, as for JPEG: `'4:4:4'` at full resolution (AV1 profile 1, brand `MA1A`), `'4:2:0'` at half. Left out, drawings get `'4:4:4'` and photos `'4:2:0'`. On the screenshots, 4:4:4 made the files 1% to 7% larger at equal brightness quality and 4% to 24% smaller at equal quality of all three colours. Chrome 158 and Safari 27.2 open both.
- **The file** is one 8-bit AV1 picture, 4:2:0 or 4:4:4, with the brands `avif`, `mif1` and `miaf`, and `MA1B` (the baseline profile) for 4:2:0 pictures of at most 8.9 megapixels, which that profile allows, or `MA1A` (the advanced profile) for 4:4:4 up to 35.6 megapixels. 24 and 48 megapixels were coded and opened in Chrome and Safari on a Mac. AV1 allows 65536 pixels per side; beyond that the call ends in `too-large`, as it does when the encoder runs out of memory.
- **Transparency** is a second, grey picture in the same file, coded with finer steps than the colours. Opaque pictures do not get one.
- **Metadata** goes into the file as separate EXIF and XMP parts, by the same rules as in the other formats: `'strip'` by default, `'keep'` without the place, `'keep-with-gps'` with it. The pixels are written upright, and the EXIF says orientation 1, so the turn is not applied twice. The `editMetadata` option works on AVIF output; the `editMetadata()` function does not edit AVIF files yet.
- **Without WebAssembly** the same encoder runs as JavaScript. It is the same C, built without SIMD and translated into JavaScript when the package is built, and it writes the same bytes. The workers fetch it (54.84 KB) only where WebAssembly with SIMD cannot run: older browsers (before Chrome 91, Firefox 89, Safari 16.4), browsers set to run no WebAssembly, and pages whose Content-Security-Policy does not allow `'wasm-unsafe-eval'` in `script-src`. It uses no `eval`, so a strict policy allows it. It is slower: 12 megapixels at quality 80 on an Apple M4 in Safari 27.2 took 13.2 s with one worker and 4.0 s with four, 2.6 times the WebAssembly time, and the page took about 100 to 200 MB more memory with four workers. Only if this version cannot load either does the call end in `encode-failed`, with a message that names `'wasm-unsafe-eval'` where the policy was the cause.
- **If no worker can start**, the encoder runs on the page's thread, and the page is held while it works.
- **Keep the page in front.** Safari slows down the workers of a tab that is not on screen and then stops them: a 12-megapixel picture that takes 3 s in front took 85 s in a hidden tab, and then did not finish at all.
- 8 bits only, sRGB only (no wide colour, no HDR), no lossless mode and no animation. Not checked in Firefox.

## AVIF and HEIC input

Both are accepted as input; nothing changes in the call.

```js
const { file } = await convertImage(photoFromIphone, { to: 'jpeg', metadata: 'keep' });
```

- **AVIF** is decoded by the browser. Where it cannot, the call rejects with `decode-failed` and the message *This browser cannot read AVIF, or the file is damaged.*
- **HEIC** is decoded by the browser where it can (Safari 17 and later). Elsewhere the library reads the container itself ([ISO/IEC 23008-12](https://www.iso.org/standard/83650.html)): it finds the picture, sends its tiles to the browser's `VideoDecoder` (WebCodecs), joins them, and applies the container's own crop, turn and mirror, and its transparency. This needs WebCodecs and an HEVC decoder in the browser; Chrome on a Mac has both. Where one is missing, the call rejects with `decode-failed` and a message that begins *This browser cannot read HEIC*. The library has no HEVC decoder of its own.
- This part is lazy: 4.30 KB in all. A file the browser opens does not download it; any other file downloads 0.59 KB to see what it is, HEIC the decoding part, and `metadata: 'keep'` on an AVIF or HEIC file the container reader and 0.35 KB for its EXIF and XMP.
- **Turning** is done once: by the container's turn and mirror in HEIC and AVIF, by the EXIF orientation in other formats. The EXIF carried from an AVIF or HEIC file gets orientation 1, as from any other input. AVIF files that store the turn only in EXIF (macOS writes them so) are not turned by browsers, as the AVIF specification asks, and come out as they are stored.
- A damaged or cut HEIC file ends in `decode-failed` with *This HEIC or AVIF file is damaged or cut short.*
- In Chrome, half-transparent pixels of a HEIC file come out slightly more opaque (a stored 128 becomes about 149): its video decoder treats the transparency picture as colour. Fully transparent and fully opaque pixels are exact. Safari, which opens HEIC itself, is exact.
- 12 megapixels from HEIC to JPEG took 0.8 s in Chrome and 0.2 s in Safari on an M4 Mac, encoding included.

## Resizing

```js
await convertImage(photo, { to: 'webp', resize: { width: 1600 } }); // at most 1600 wide
await convertImage(photo, { to: 'webp', resize: { width: 1200, height: 1200 } }); // fits into 1200x1200
await convertImage(photo, { to: 'jpeg', resize: { width: 400, height: 400, fit: 'cover' } }); // exactly 400x400, cropped
await convertImage(logo, { to: 'png', resize: { width: 512, height: 512, fit: 'contain' } }); // exactly 512x512, transparent margins
await convertImage(logo, { to: 'png', resize: { width: 512, height: 512, fit: 'contain' }, background: '#fff' });
```

| `fit` | Result size | What happens to the picture |
| --- | --- | --- |
| `'inside'` (default) | Fits within `width` and `height`; one side may be shorter. One of the two is enough | Nothing is cut, the proportions stay |
| `'cover'` | Exactly `width` by `height` | Scaled until it covers the size, the overhang is cut evenly from both sides |
| `'contain'` | Exactly `width` by `height` | The whole picture in the middle; the margins are `background`, or transparent in WebP and PNG, or white in JPEG |

- **Never enlarges** unless `upscale: true`. A picture that is already small enough comes back at its own size with `'inside'`, and sits at its own size in the middle with `'contain'`.
- **`'cover'` on a picture that is too small** crops it to the proportions asked for without enlarging, so the result is smaller than asked, and `warnings` contains `'resize-limited'`. With `upscale: true` it is enlarged to the exact size.
- **`'cover'` and `'contain'` need both sides**, `'inside'` at least one. Sizes are whole pixels above zero. Anything else is `invalid-options`.
- **Sizes are counted after the picture is turned** as its EXIF orientation says: a phone photo stored sideways is resized by the size you see. With `metadata: 'keep'` the size tags in EXIF get the new size.
- **`background` with `'contain'` fills only the margins** in WebP and PNG; transparent parts of the picture itself stay transparent. JPEG has no transparency, so there the colour is under the whole picture, as without resizing.

The browser does the scaling where it does it well. Some browsers skip pixels when they shrink a picture to less than half its size, and thin lines and fine textures then shimmer. So on the first such reduction the library checks the browser (it shrinks a small striped pattern and looks at the result, 0.48 KB of lazy code), and only where pixels are skipped it loads its own filter (Lanczos, in a worker, 1.83 KB more) and uses that. Figures for both are in [Measurements](#measurements).

## Several files

`convertImages(files, options)` takes an array or a `FileList` and the options of `convertImage`. It returns an async iterable that converts one file at a time, in the order given, so memory holds one decoded picture at a time.

```js
const controller = new AbortController();
try {
  for await (const item of convertImages(input.files, { to: 'webp', signal: controller.signal })) {
    item.source; // the input file, always
    item.file; // the result, or undefined
    item.error; // an ImageRecodeError, or undefined
    item.warnings; // as from convertImage
    item.encoder;
  }
} catch (error) {
  error.code; // 'invalid-options' or 'aborted'
}
```

- **A file that fails does not stop the others.** Its item has `error` and no `file`: a broken image, something that is not a file, a picture too large for the format.
- **Wrong options stop everything at once.** `convertImages` throws when it is called, before any file is read. Options that can only be checked while converting, such as a `background` that is not a CSS colour, end the loop with the same error on the first file.
- **To stop early**, leave the loop with `break` or `return`: files not yet reached are never read. Or abort the `signal`: the loop then throws with code `aborted`, also in the middle of a file.

## React

`image-recode/react` has a hook for one image at a time and a hook for several files. React is an optional peer dependency: the main entry does not need it.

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
      {status === 'done' && (
        <p>
          {result.file.name}: {result.file.size} bytes
        </p>
      )}
      {status === 'error' && <p>Could not convert: {error.code}</p>}
    </>
  );
}
```

| Returned | |
| --- | --- |
| `convert(file, options)` | Starts a conversion with the options of `convertImage`. A conversion that is still running is cancelled first. Resolves with the result, or with `undefined` if it failed, was cancelled or was replaced; it never rejects |
| `cancel()` | Stops the running conversion; `status` goes back to `'idle'` |
| `status` | `'idle'`, `'converting'`, `'done'` or `'error'` |
| `result` | What `convertImage` returns, when `status` is `'done'` |
| `error` | An `ImageRecodeError`, when `status` is `'error'` |

- **Nothing runs until you call `convert`.** Options written inline in the component, such as `resize: { width: 1600 }`, are a new object on every render; that never starts a conversion, because the hook does not watch them.
- `convert` and `cancel` are the same functions on every render, so they are safe in dependency lists.
- Leaving the component (unmount) cancels the running conversion.
- A `signal` of your own in the options still works and counts as a cancel, not as an error.
- In Next's App Router use it in a client component (`'use client'`).
- To show the result, make the address once per result and release it: `useEffect(() => { const url = URL.createObjectURL(result.file); setUrl(url); return () => URL.revokeObjectURL(url); }, [result])`. `URL.createObjectURL` written straight into the JSX makes a new address on every render and never frees it.

### Several files

`useConvertImages` runs `convertImages` and keeps the progress: one file at a time, in the order given.

```jsx
import { useConvertImages } from 'image-recode/react';

function UploadMany() {
  const { convert, cancel, status, items, done, total } = useConvertImages();
  return (
    <>
      <input
        type="file"
        accept="image/*"
        multiple
        onChange={(event) => convert(event.target.files, { to: 'webp', resize: { width: 1600 } })}
      />
      {status === 'converting' && (
        <p>
          {done} of {total} <button onClick={cancel}>Cancel</button>
        </p>
      )}
      <ul>
        {items.map((item, index) => (
          <li key={index}>
            {item.source.name}: {item.file ? `${item.file.size} bytes` : `failed (${item.error.code})`}
          </li>
        ))}
      </ul>
    </>
  );
}
```

| Returned | |
| --- | --- |
| `convert(files, options)` | Starts a batch: an array or a `FileList`, and the options of `convertImages`. A batch that is still running is cancelled first, and the list starts empty again. Resolves with the items when every file was tried, or with `undefined` if the batch could not run, was cancelled or was replaced; it never rejects |
| `cancel()` | Stops the running batch. The files already converted stay in `items`; `status` goes back to `'idle'` |
| `status` | `'idle'`, `'converting'`, `'done'` or `'error'` |
| `items` | One entry per file tried so far, in the order given: `{ source, file, error, warnings, … }`, the same as `convertImages` yields. It is a new array each time a file is finished |
| `done`, `total` | How many files were tried so far, and how many the batch has |
| `error` | Only when the batch itself could not run (`status` is `'error'`): wrong options or a wrong list |

- **A file that fails does not stop the others.** Its item has `error` and no `file`, and the batch still ends as `'done'`; look at the items to see whether all of them worked.
- `'done'` after a cancel never happens: a cancelled batch is `'idle'` with `done` below `total`. The file that was being converted at that moment is dropped.
- Nothing runs until `convert` is called, `convert` and `cancel` are the same functions on every render, unmount cancels the batch, and your own `signal` counts as a cancel: the same as in `useConvertImage`.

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
| `exif-too-large`, `xmp-too-large` | The block does not fit into a JPEG segment (64 KB, JPEG output only), or the XMP packet is larger than 256 KB (any output) |
| `metadata-source-unsupported` | The input is not JPEG, PNG, WebP, AVIF or HEIC |
| `metadata-failed` | The result could not take metadata; it has none |

The one exception is the `editMetadata` option together with `'keep'` or `'keep-with-gps'`: the edit is made on the carried blocks, and if it cannot be made safely the conversion rejects with `metadata-invalid` or `metadata-too-large`, as `editMetadata` would.

One warning is about the size, not about metadata: `resize-limited` (see [Resizing](#resizing)).

## Editing metadata

`editMetadata(file, edit)` returns `{ file }`: the same format, the same name, the same compressed image. `readMetadata(file)` returns the fields as they are now, for example to fill a form.

| Field | Value | Where it is written |
| --- | --- | --- |
| `author` | string | EXIF `Artist`, XMP `dc:creator` |
| `description` | string | EXIF `ImageDescription`, XMP `dc:description` |
| `copyright` | string | EXIF `Copyright`, XMP `dc:rights` |
| `takenAt` | `'2024-05-06T07:08:09+02:00'` | EXIF `DateTimeOriginal`, `OffsetTimeOriginal`, `SubSecTimeOriginal`; XMP `exif:DateTimeOriginal`, `photoshop:DateCreated` |
| `location` | `{ latitude, longitude, altitude? }` | EXIF GPS directory, XMP `exif:GPS…` |
| `orientation` | 1..8 | EXIF `Orientation`, XMP `tiff:Orientation`. JPEG and PNG only |

A value sets the field, `null` removes it, a key you leave out is not touched. Text is stored as UTF-8.

- **What `readMetadata` returns can be given back to `editMetadata` as it is.** A date that XMP stores without a time or without seconds is read with the missing part as zero; a date in any other form is left out. For a WebP an `orientation` equal to the one in the file is accepted and changes nothing.
- **`takenAt` is a string, not a `Date`.** EXIF stores the wall-clock time and the UTC offset separately, and a `Date` would lose the first. The offset and fractional seconds are optional; `Z` is written as `+00:00`.
- **Reading:** EXIF wins. XMP is used for a field that EXIF does not have.
- **Writing:** always to EXIF, and to XMP if the file already has an XMP packet. XMP is never created. In XMP a changed field is first removed in every notation (attribute, element, the `tiff:` twin of a `dc:` property) and then written once.
- **IPTC (JPEG):** this library does not write IPTC, but a changed field is removed from the IPTC record so that the old author, caption, date or place does not stay behind. Other IPTC fields stay.
- **`location`** replaces the previous place entirely: the old GPS directory, every place property in XMP (the list under [Metadata](#metadata)), the IPTC city, state and country. The camera's `MakerNote` is removed with it, because cameras often repeat the position there in a format nobody documents. Any other edit leaves `MakerNote` alone, at the same offset.
- **Nothing else changes.** Unknown tags, the thumbnail, the ICC profile and every other block of the file keep their bytes. Inside the EXIF block nothing moves: new values go to the end of the block or into the space of the value they replace, and replaced values are overwritten with zeros, so the old text cannot be recovered from the file.
- **`orientation` is refused for WebP** (`invalid-options`): browsers disagree about it. Safari turns a WebP by its EXIF tag, Chrome does not, so the same file would look different depending on who opens it. Both turn JPEG and PNG.
- The byte order of an existing EXIF block is kept. A file without EXIF gets a little-endian block; a block that ends up empty is removed. When fields are removed, the blanked end of the block is cut off, so the file shrinks again.
- **Files encoded by Safari already have EXIF.** Its JPEG and PNG encoder adds a small block (colour space and size, 68 bytes). Editing keeps those tags, and removing every field you set leaves that block, not a file without metadata.
- **HEIC is not read.** `editMetadata` and `readMetadata` reject it with `unsupported-format`. Note that Safari converts a HEIC photo to JPEG itself when it is picked through an `<input type="file">` whose `accept` does not list HEIC; the page then receives a JPEG with the metadata Safari chose to write.

With `convertImage`, `editMetadata: {...}` applies the same edit to the result. With `metadata: 'strip'` the result carries only the fields you give; with `'keep'` they replace the input's values. `orientation` is not accepted there, because the pixels are already upright.

A field can be stored in more places than the editor writes to. So that no old value stays behind:

- a second XMP packet in a JPEG, and copies of XMP, IPTC or Photoshop data stored as tags inside the EXIF block, are removed by any edit;
- place properties in XMP are found under whatever prefix the packet gives their namespace;
- a PNG that also keeps metadata in text chunks (`tEXt`, `zTXt`, the "Raw profile" chunks ImageMagick writes, compressed or repeated XMP) is refused with `metadata-invalid`;
- a JPEG whose extended XMP (the overflow of a very large packet) names a place is refused when the edit changes `location`. Other edits leave the extended XMP as it is.

Not handled: IPTC outside JPEG, more than one author (the first is read, one is written), and author, description, copyright or date properties written under an unusual namespace prefix. An XMP packet above 256 KB is not edited (`metadata-too-large`). When a file is refused, `stripMetadata` still removes everything.

## Removing all metadata

`stripMetadata(file)` returns `{ file }`: the same format and name, the same compressed image, no metadata. Unlike `convertImage` with `metadata: 'strip'` it does not re-encode, so the picture loses nothing and the file only gets smaller. To add an author afterwards, call `editMetadata` on the result.

| Format | Removed | Kept |
| --- | --- | --- |
| JPEG | EXIF (camera, settings, MakerNote, thumbnail, GPS), XMP and extended XMP, IPTC and the Photoshop block, comments, the JFXX thumbnail, every other application segment | The JFIF header, APP2 (ICC profile, multi-picture index, gain-map data), APP14 (Adobe colour information), all tables and the scan |
| PNG | `eXIf`, every text chunk (`tEXt`, `zTXt`, `iTXt`, so XMP too, compressed or not), `tIME`, and chunks the PNG specification does not define | The image, palette and transparency, colour chunks (`iCCP`, `sRGB`, `gAMA`, `cHRM`, `cICP`, …), `pHYs`, animation chunks |
| WebP | `EXIF`, `XMP `, unknown chunks | `VP8 `, `VP8L`, `ALPH`, `ICCP`, animation chunks |

- **Orientation stays.** If the EXIF block says the picture is stored turned (orientation 2 to 8), the result gets a 26-byte EXIF block with that one tag, so the picture still shows the right way up. Otherwise the result has no EXIF at all.
- **The colour profile stays**, because without it the colours change.
- **Damaged metadata is not an error here.** Blocks are removed whole, so an EXIF block that `editMetadata` refuses, or XMP stored compressed in a PNG, simply goes.
- A file that has nothing to remove comes back unchanged.
- **What comes after the picture goes too**: bytes behind the end of a JPEG (the video of a motion photo, vendor data) or of a PNG, and comments or application segments between the scans of a progressive JPEG. A multi-picture JPEG is the exception, see below. Text inside the colour profile stays with the profile.
- A WebP file that is cut short or has no image data is refused with `metadata-invalid`, by `editMetadata` too: copying the readable part would lose the rest.
- **Multi-picture JPEGs** (a gain map or a depth map stored after the main picture): the pictures behind the first one are not touched, metadata inside them included. Segments behind the multi-picture index are blanked in place, not cut, because the index counts bytes from its own position. An HDR photo whose gain map is described in XMP loses that description and shows as a normal picture.

## Errors

`convertImage`, `editMetadata`, `readMetadata` and `stripMetadata` reject with an `ImageRecodeError` whose `code` is one of:

| Code | Meaning |
| --- | --- |
| `invalid-options` | An image that is not a `File` or `Blob`, unknown format, an option name the library does not know, quality that is not a number from 0 to 100, a `resize` with wrong sizes or an unknown `fit`, `background` that is not a CSS colour, a `signal` that is not an `AbortSignal`, a metadata edit with an unknown field or a wrong value |
| `aborted` | The `signal` was aborted |
| `decode-failed` | The browser could not read the input as an image |
| `too-large` | Larger than the browser's canvas or the format (WebP: 16383 px per side) allows |
| `encode-failed` | No encoder produced the requested format. Some browsers report a canvas that is too large this way too |
| `unsupported-format` | `editMetadata`, `readMetadata` and `stripMetadata`: the file is not JPEG, PNG or WebP |
| `metadata-invalid` | `editMetadata`: the EXIF, XMP or IPTC block that has to change is damaged, or is stored in a way that cannot be edited safely. `editMetadata` and `stripMetadata`: a WebP file that is cut short or has no image data |
| `metadata-too-large` | `editMetadata`: the block would not fit into a JPEG segment (64 KB, JPEG only), or the XMP packet is larger than 256 KB |

`editMetadata` either returns a complete file or rejects; the input is never modified. `readMetadata` does not reject for damaged metadata, it returns the fields it could read.

## Measurements

Everything here was measured on this code, on an Apple M4 with Node 24.

**Download size**, minified and gzipped (`npm run size`):

| Part | When it loads | Size |
| --- | --- | --- |
| Core | Always | 3.07 KB |
| WebP encoder and worker | Only when the browser cannot write WebP | 12.78 KB |
| JPEG encoder and worker | Only for `to: 'jpeg'` | 3.76 KB |
| AVIF encoder, its WebAssembly module and worker | Only for `to: 'avif'` | 53.25 KB |
| AVIF encoder as JavaScript | Only for `to: 'avif'` where WebAssembly with SIMD cannot run | 54.84 KB |
| Reading HEIC and the metadata of AVIF and HEIC | Only for a file the browser cannot open (0.59 KB), the rest only for HEIC and for metadata from AVIF and HEIC | 4.30 KB |
| Check of how the browser shrinks | On the first reduction to less than half the size | 0.48 KB |
| Own filter for shrinking, and its worker | Only where that check finds skipped pixels | 1.83 KB |
| React hooks | Only if you import `image-recode/react` | 1.00 KB |
| Metadata | Only for `metadata: 'keep'` and `'keep-with-gps'`; reading it from AVIF and HEIC is part of the row above | 4.46 KB |
| Metadata editing | Only for `readMetadata`, `editMetadata` and the `editMetadata` option | 9.97 KB |
| Removing metadata | Only for `stripMetadata` | 5.35 KB |

The three metadata rows share code: a page that uses all of them downloads 13.40 KB.

**File size against libwebp 1.6.0** (`npm run bench`). For each image the script finds the `cwebp` quality that gives the same accuracy and compares file sizes. Accuracy is measured twice, so that a gain in one measure is not bought with a loss in the other: PSNR over R, G and B, and SSIM of the luma. The set is 14 opaque photos and textures, 1600 px on the long side, and 5 images with transparency made from them (soft and hard masks, a fade, a flat graphic); none are part of this repository.

| Images | Quality | At equal PSNR: mean | Best | Worst | At equal SSIM: mean |
| --- | --- | --- | --- | --- | --- |
| 14 opaque | 75 | −2.8% | −33.2% | +2.7% | +8.1% |
| 14 opaque | 30, 50 and 90 | −1.8% | −34.0% | +7.9% | +8.3% |
| 5 transparent | 75 | +13.9% | −2.5% | +39.2% | +17.5% |

Before 4×4 prediction the first row read +5.8% (worst +15.9%) at equal PSNR and about +19% at equal SSIM. libwebp tunes for how images look, which SSIM follows more closely than PSNR; read the table as "about the same size at the same numeric error, somewhat larger at the same structural similarity".

On transparent images the colour part is as close to libwebp as on opaque ones. The difference is the alpha channel: both encoders store it without loss, but this one uses a much simpler lossless coder, so a large soft mask (a blurred vignette) takes about twice the bytes; hard-edged masks and plain fades cost about the same as in libwebp.

**Speed:** about 14 megapixels per second in Node on the opaque set at quality 75, 13 on the transparent one (17 and 15 before 4×4 prediction). In a browser every conversion starts a new worker, which adds its start-up and a cold JIT; the manual page measures that on the device in front of you.

**Quality of shrinking.** Measured on a detailed 2400×1800 test picture as closeness (PSNR) to an exact area average of the source; higher is better. Around 20 to 26 dB thin lines and fine textures shimmer and show moiré; above 30 dB the result is clean.

| What shrinks | Browser | ÷3.3 | ÷8 |
| --- | --- | --- | --- |
| `convertImage` | Chrome 158, macOS | 32.5 dB | 51.4 dB |
| `convertImage` | Safari 27.2, macOS | 31.3 dB | 36.6 dB |
| The library's own filter, forced | both | 32.3 dB | 36.7 dB |
| Canvas read while the decoded picture is still open | Safari 27.2 | 20.0 dB | 24.5 dB |
| Canvas without a careful filter (an earlier, similar test picture) | Firefox 101 | 25.6 dB | 21.2 dB |

- In both browsers at hand the check finds a careful filter, so `convertImage` leaves the shrinking to the browser. The own filter was therefore tested only when forced: by the unit tests and by the manual page.
- Safari scales carefully only if the decoded picture (`ImageBitmap`) is closed before the canvas is read or encoded; otherwise it skips pixels (the fourth row). The library closes it first, and the check of the browser keeps the same order, so it sees what `convertImage` will get.
- The own filter is sharper than an area average by design, which is why it scores below Chrome at ÷8; it has no moiré.
- Speed of the own filter on 12 megapixels to 1600×1200, with reading the pixels and the worker: about 0.2 s in Safari and 0.4 s in Chrome on an M-series Mac. The browser's own scaling takes a few milliseconds.
**JPEG file size against the browser's canvas.** 11 photos, 1280 px on the long side, were encoded by the canvas of Chrome 158 and of Safari 27.2 on macOS at 17 qualities, and by this library. For each canvas file the comparison takes this library's file with the same SSIM of the luma (found between two qualities) and compares the sizes. None of the photos are part of this repository.

| Canvas | Its quality | This library's file at equal SSIM: mean of 11 |
| --- | --- | --- |
| Chrome | 60 | −11.7% |
| Chrome | 70 | −14.4% |
| Chrome | 75 | −14.4% |
| Chrome | 80 | −16.5% |
| Chrome | 85 | −18.3% |
| Chrome | 90 | −20.0% |
| Safari | 60 to 90 | −20% to −27% |

- The mean over Chrome's six qualities is −15.9%. Counting colour too (SSIM of Y, Cb and Cr weighted 8:1:1) it is −18.0%.
- Per photo, at Chrome's quality 80, the gain is between −9% and −26%.
- At Chrome's quality 50 the gain is −10%, and it shrinks to about −5% at quality 20.
- At the same quality number, not at equal SSIM, a photo's file is on average (geometric mean) 11% smaller than Chrome's at quality 50, 20% at 80 and 27% at 90, with the same mean SSIM over the set. The gain is uneven: smooth photos shrink more and lose a little SSIM, detailed ones shrink less and gain some. Summed over the set the bytes are 4%, 10% and 17% fewer.
- SSIM is a number, not an eye. No comparison by viewers was made.
- Against mozjpeg 4.1.5 (`cjpeg -sample 2x2`, the same photos and the same comparison at its qualities 60 to 90) the result depends on what mozjpeg is asked to optimise. Tuned for SSIM (`-tune-ssim`) and progressive, its files are 2% smaller than this library's; tuned for SSIM and baseline, 3% larger. With its defaults (progressive, tuned for PSNR-HVS) they are 8% larger by this measure, which is not the one those defaults aim at. So: about level with mozjpeg where both aim at SSIM, and behind it once progressive scans are counted.

**JPEG speed.** 12 megapixels at quality 80 take about 0.4 s in Node 24, 0.35 s in Safari 27.2 and 0.5 s in Chrome 158 on an Apple M4, on one thread. The manual page has a button for this measurement.

### AVIF against libaom

The same 11 photos (1280 px on the long side, 7 detailed and 4 smooth: sky, water, soft gradients) were coded by this library at qualities 50 to 90 and by libaom through jSquash (`@jsquash/avif` 2.1.1) at speeds 6 and 8 and many qualities. Every file was decoded by dav1d with its filters, as a browser shows it. For each of this library's files the comparison takes the libaom file of the same quality, interpolated between its points, once by brightness (SSIM of luma) and once by all colours (PSNR of R, G, B), and reports how much larger (+) or smaller (−) this library's file is; a row is the geometric mean over the five qualities. The last two columns are this encoder before the work on photos (a build during development, never released; version 0.2 had no AVIF output) against speed 6.

| Photo | Kind | Against speed 6: brightness (SSIM) | colour (PSNR of R, G, B) | Against speed 8: brightness | colour | Before the work on photos, against speed 6: brightness | colour |
| --- | --- | --- | --- | --- | --- | --- | --- |
| p01 | smooth | +6.5% | −17.7% | −64.4% | −53.4% | +47.8% | −3.8% |
| p02 | detailed | +3.3% | −1.0% | −7.4% | −20.5% | +13.5% | +11.9% |
| p03 | smooth | +10.3% | −7.3% | −47.9% | −44.2% | +67.1% | +14.0% |
| p04 | detailed | +3.3% | +3.1% | −37.3% | −41.5% | +15.3% | +8.7% |
| p05 | detailed | +2.7% | +3.0% | ±0.0% | −1.6% | +9.8% | +6.3% |
| p06 | detailed | +6.3% | +3.0% | −3.6% | −11.9% | +14.6% | +13.8% |
| p07 | detailed | +3.0% | +6.3% | −1.1% | −1.9% | +10.7% | +10.1% |
| p08 | smooth | −4.4% | −4.3% | −49.0% | −48.9% | +20.1% | +7.4% |
| p09 | smooth | +32.3% | −11.4% | −63.9% | −14.0% | +113.4% | +3.5% |
| p10 | detailed | +3.1% | +1.5% | −4.1% | −4.8% | +9.5% | +3.2% |
| p11 | detailed | +1.6% | +2.0% | −23.1% | −18.6% | +16.1% | +7.9% |
| **Median of 7 detailed** | | **+3.1%** | **+3.0%** | −4.1% | −11.9% | +13.5% | +8.7% |
| **Median of 4 smooth** | | **+8.4%** | **−9.3%** | −56.5% | −46.6% | +57.5% | +5.5% |
| Range of 7 detailed | | +1.6% … +6.3% | −1.0% … +6.3% | −37.3% … ±0.0% | −41.5% … −1.6% | +9.5% … +16.1% | +3.2% … +13.8% |
| Range of 4 smooth | | −4.4% … +32.3% | −17.7% … −4.3% | −64.4% … −47.9% | −53.4% … −14.0% | +20.1% … +113.4% | −3.8% … +14.0% |

```
Brightness (SSIM)                 Colour (PSNR of R, G, B)
       smaller│larger                smaller│larger
p01           │███         +6.5%    █████████│            −17.7%
p02           │██          +3.3%             │            −1.0%
p03           │█████       +10.3%        ████│            −7.3%
p04           │██          +3.3%             │██          +3.1%
p05           │█           +2.7%             │██          +3.0%
p06           │███         +6.3%             │██          +3.0%
p07           │██          +3.0%             │███         +6.3%
p08         ██│            −4.4%           ██│            −4.3%
p09           │██████████› +32.3%      ██████│            −11.4%
p10           │██          +3.1%             │█           +1.5%
p11           │█           +1.6%             │█           +2.0%
One block is 2%; › means the bar goes on.
```

- On detailed photos this encoder is about 3% behind libaom at speed 6 and ahead of it at speed 8. On smooth photos it spends more on brightness and less on colour: a flat sky (p09) is where it is furthest behind, by 32% at equal SSIM.
- SSIM and PSNR are numbers, not eyes. No comparison by viewers was made.
- Only file size is compared here, not time.
- Screenshots (six generated ones, 1280×800, qualities 20 to 90), by brightness against speed 6: −59%, +10%, −64%, −24%, +17% and −38%; by colour: −58%, +2%, −62%, −45%, −6% and −45%.

### AVIF: photos and screenshots after editing

The 11 photos and 6 screenshots above, changed the way pictures are changed before they reach the library: for photos dark (levels down to about a fifth), noisy (σ = 8), soft (Gaussian blur of 3 px) and saved as JPEG 50, 75 and 90 by Pillow; for screenshots enlarged 1.5 times (smooth) and twice (by pixels), saved as JPEG 50, 75 and 90, and enlarged 1.5 times and then saved as JPEG 75. 119 pictures, each coded by this library at qualities 50 to 90 in the mode it chooses, and by libaom through jSquash at speed 6 at qualities 10 to 95, compared as above. 0.3.1 against 0.3.0, the geometric mean of each group, brightness (SSIM) / colour (PSNR of R, G, B), against speed 6:

| Pictures | How many | 0.3.0 took for drawings | 0.3.0 | 0.3.1 |
| --- | --- | --- | --- | --- |
| Photos as they are | 11 | 0 | +5.8% / −2.3% | the same |
| Dark | 11 | 7 | +3.2% / −13.3% | −10.2% / −12.1% |
| Noisy | 11 | 0 | +4.9% / −8.2% | the same |
| Soft | 11 | 2 | +16.4% / −4.1% | +6.3% / −6.5% |
| JPEG 50 | 11 | 7 | +21.4% / +0.6% | +12.3% / +8.3% |
| JPEG 75 | 11 | 5 | +26.7% / +1.1% | +6.9% / +1.6% |
| JPEG 90 | 11 | 5 | +25.4% / +0.1% | +4.3% / −1.9% |
| Screenshots, JPEG 50, 75 and 90 | 18 | 18 | −5.9% … −11.6% / −8.1% … −18.3% | the same |
| Screenshots enlarged 1.5 times | 6 | 6 | −17.4% / −31.2% | the same |
| Screenshots enlarged twice | 6 | 6 | two files of six did not open | −42.4% / −51.6% |
| Screenshots enlarged 1.5 times, JPEG 75 | 6 | 6 | +6.1% / −5.7% | +6.9% / −3.3% |

- The 26 photos that 0.3.0 coded as drawings: at equal SSIM against speed 6 +38.5% on average and up to +180% (p09 as JPEG 75); now +4.7% on average and up to +71% (p09 as JPEG 50, a flat sky, where SSIM barely moves). The drawing mode made them 4% to 95% larger at equal SSIM; by colour it was between 22% smaller and 13% larger, so a photo coded as a photo now loses some colour quality per byte when it is saved as JPEG 50.
- On screenshots the drawing mode stays: coded as photos they would be up to 5.2 times larger at equal SSIM.
- Two screenshots enlarged twice (2560×1600) came out of 0.3.0 as broken files: two neighbouring blocks copied from places more than 2048 pixels apart, a difference AV1 cannot write. dav1d refuses them; Chrome 158 and Safari 27.2 on a Mac show three of the four files (two qualities each) as an empty area of the right size and one as the table with a band of smeared pixels across it. 0.3.1 does not choose such a copy: all 48 files of the six screenshots enlarged 1.5, 2 and 3 times (up to 3840×2400) and enlarged and saved as JPEG, at qualities 50 and 80, open in dav1d, Chrome and Safari, with no pixel off by more than 32 levels in more than 0.03% of the picture.
- The photos made dark or soft and then saved as JPEG 75 were only sorted, not measured against libaom: all 22 are photos now; 0.3.0 took 18 of them for drawings.

### AVIF: pages with photos in them

Six generated web pages with open photos in them (an article with one large photo, a shop of eight products, a gallery of nine photos, a blog with a large photo and four small ones, a report with a photo and a table, a feed of four posts), captured by headless Chrome at 1280×800 and at device scales 1.5 and 2, and each saved as JPEG 50, 75 and 90: 72 pictures. Each was coded in both modes at qualities 50 to 90; the drawing mode against the photo mode at equal SSIM / equal PSNR of R, G, B:

| Page | 0.3.1 codes it as | Drawing mode against photo mode |
| --- | --- | --- |
| Report and feed (24), article but the two below (10) | drawing | −0.6% … −71% / −7% … −73% |
| Article at scale 1, JPEG 50 and 75 | photo | −22% and −30% / −31% and −38% |
| Blog as captured | drawing | −29% … −38% / −42% … −53% |
| Blog as JPEG 50, 75, 90 | photo | +1.5% … −22% / −11% … −36% |
| Shop, all 12 | photo | +0.3% … +7.3% / −9% … −28% |
| Gallery, all 12 | photo | +6.6% … +13.8% / −4% … −14% |

- 0.3.0 coded all 72 as drawings. On galleries and shops, where photos fill most of the page, the photo mode is as good: smaller at equal brightness quality, larger at equal colour quality.
- Where text dominates but the page has passed through a JPEG, the encoder can now take it for a photo and lose up to 30% by brightness and 38% by colour (the blog and the article above). That is the known weak side of the sign; it never cost a factor of several, as taking a real screenshot for a photo does.

### AVIF on open photos

14 camera photos from the [metadata-extractor-images](https://github.com/drewnoakes/metadata-extractor-images) set, 9.7 to 16 megapixels, coded at full size as the camera stored them, and 9 smaller open pictures from scikit-image and the Kodak set, four of them also saved as JPEG 75 by Pillow. This library coded each at 18 qualities from 40 to 95 (every whole number from 82 to 88), libaom through jSquash 2.1.1 at speed 6 at qualities 30 to 95 in steps of 5. Every file was decoded by dav1d with its filters. For every jSquash file from quality 45 to 80, this library's file of the same SSIM of luma, and separately of the same PSNR of R, G, B, is found by interpolation between its two nearest qualities (on the logarithm of the size). A row gives the geometric mean over those eight jSquash qualities, and the value at jSquash's 60 alone. + means this library's file is larger.

| Camera | Megapixels | Picture | Brightness (SSIM), jSquash 45–80 | Colour (PSNR of R, G, B), 45–80 | Brightness at jSquash 60 | Colour at 60 |
| --- | --- | --- | --- | --- | --- | --- |
| Canon EOS 450D | 12.2 | red car, brick wall | +6.9% | +0.9% | +7.6% | +1.9% |
| Canon PowerShot S95 | 10.0 | lake and autumn trees | +0.4% | +2.0% | −0.5% | +0.9% |
| DJI Phantom 4 | 12.0 | forest from above | +3.0% | +4.0% | +1.6% | +3.0% |
| Fujifilm X100 | 12.2 | red post box, dark background | +3.3% | +2.6% | +4.3% | +3.4% |
| Google Pixel 2 | 12.2 | building, blue sky, snow | −0.7% | +2.1% | +0.3% | +2.1% |
| Leica X Vario | 12.2 | moss on wood | +3.0% | +2.3% | −0.7% | −1.4% |
| LG G3 | 9.7 | dry leaves | −0.4% | +4.0% | −0.3% | +4.3% |
| Nikon D3100 | 14.2 | **smooth**: snow with one leaf | +21.6% | +6.1% | +25.6% | +15.6% |
| Nikon D7000 | 16.1 | sculpture against a clear sky | +2.8% | −0.1% | +4.1% | +1.9% |
| Nikon D90 | 12.2 | book on a woven rug | +9.1% | +5.1% | +10.0% | +6.1% |
| Olympus E-M5 | 15.9 | white flowers | +11.0% | +2.8% | +10.7% | +4.0% |
| Panasonic LX7 | 10.0 | a photo of a screen with text | +2.9% | +5.6% | +3.0% | +3.9% |
| Samsung Galaxy S7 edge | 12.2 | **dark**: a building at night | +1.4% | −0.4% | +6.6% | +1.0% |
| Sony NEX-5N | 16.0 | cobblestones | +1.7% | −0.1% | −0.6% | −0.1% |
| **Median of 14** | | | **+2.9%** | **+2.5%** | **+3.6%** | **+2.6%** |
| Range | | | −0.7% … +21.6% | −0.4% … +6.1% | −0.7% … +25.6% | −1.4% … +15.6% |

| Picture | Brightness, 45–80 | Colour, 45–80 | Brightness at 60 | Colour at 60 |
| --- | --- | --- | --- | --- |
| astronaut (scikit-image) | −1.7% | +5.3% | −0.4% | +5.8% |
| cat (scikit-image) | +2.6% | +1.3% | +1.6% | +1.0% |
| coffee (scikit-image) | +1.9% | +2.5% | +2.0% | +3.2% |
| **dark**: Hubble deep field (scikit-image) | +1.9% | +2.2% | +1.8% | −0.6% |
| microscope stain (scikit-image) | +1.0% | +0.6% | +0.7% | +0.7% |
| motorcycle (scikit-image) | +1.7% | +5.3% | +1.7% | +5.8% |
| **dark**: retina (scikit-image) | −2.2% | −2.2% | −0.8% | −2.4% |
| **dark**: rocket at night (scikit-image) | +6.1% | +6.1% | +6.1% | +6.2% |
| kodim20 (Kodak set) | +6.2% | +5.5% | +5.6% | +5.7% |
| astronaut, JPEG 75 | +6.3% | +12.1% | +1.2% | +8.7% |
| kodim20, JPEG 75 | +10.4% | +11.9% | +7.5% | +9.8% |
| retina, JPEG 75 | −1.1% | +1.6% | −1.8% | +3.9% |
| rocket, JPEG 75 | +10.1% | +15.5% | +6.2% | +13.7% |
| **Median of the 9 as they are** | **+1.9%** | **+2.5%** | **+1.7%** | **+3.2%** |
| **Median of the 4 saved as JPEG 75** | **+8.2%** | **+12.0%** | **+3.7%** | **+9.3%** |

- The size of the photo barely matters: the 14 camera photos and the 9 small pictures have about the same median.
- Smooth pictures are where this encoder is furthest behind: snow with one leaf by 22%, white flowers by 11%. Dark ones are not: the night building is 1% larger, the retina 2% smaller, the night rocket 6% larger.
- Photos already saved as JPEG lose more, by colour above all: the blocks and ringing of the JPEG cost this encoder more than libaom.
- How not to measure it: taking this library's smallest whole quality whose SSIM reaches jSquash's makes every comparison look worse, because near 85 one step of quality changes the file by 5% (3% to 16%) on the camera photos. Done that way, the same photos came out a median 10.8% larger at jSquash's 60 (up to 29%) instead of 3.6%.
- 0.3.0 took five of these pictures for drawings: the night rocket, three of the JPEG 75 copies and the Canon photo. Coded that way they were 7% to 49% larger at equal SSIM than coded as photos (rocket +49%, retina as JPEG 75 +42%, Canon +36%, rocket as JPEG 75 +14%, kodim20 as JPEG 75 +7%). 0.3.1 takes all 27 for photos, and the scikit-image logo for a drawing.

### The quality scale of AVIF

`quality` of AVIF follows the same scale as WebP and JPEG here (see [Options](#options)): on the 27 open pictures above, this library's WebP and AVIF at the same number have SSIMs a median 0.001 to 0.003 apart (quality 50 to 90). jSquash and libaom use a scale of their own, so the same number does not mean the same thing. At jSquash's 60 its file was 1.7 times the size of this library's at 60, with SSIM 0.970 against 0.944; at 70 to 90 about twice the size, with higher SSIM too. The qualities that give the same SSIM, median of the 27 pictures and the range:

| jSquash (libaom) | 35 | 40 | 45 | 50 | 55 | 60 | 65 | 70 | 75 | 80 | 85 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| This library | 44 (42–46) | 48 (47–50) | 57 (54–61) | 69 (67–72) | 79 (77–80) | 82 (82–83) | 85 (84–87) | 88 (87–90) | 90 (89–92) | 92 (91–94) | 95 (94–95) |

To compare files with libaom, compare them at equal SSIM or PSNR, not at equal numbers.

### AVIF on an iPhone

Safari 27.2 on an iPhone that reports 4 cores, the manual page over plain http with "Enhanced Security Heuristics" turned off (see below), a 12-megapixel picture at quality 80, two runs each, every run starting new workers:

| Workers | iPhone | Safari 27.2, Apple M4 | Chrome 158, Apple M4 |
| --- | --- | --- | --- |
| 1 | 9.9 s and 8.9 s | 5.0 s | 5.1 s |
| 2 | 5.8 s and 6.0 s | 2.7 s | 2.6 s |
| 4 | 4.1 s and 4.5 s | 1.55 s | 1.5 s |

- The file was 362 KB on the iPhone and in Safari, 352 KB in Chrome: the page draws its test picture with the browser's canvas, which draws it slightly differently.
- `convertImage` from a 12-megapixel JPEG with orientation 6 to AVIF with `metadata: 'keep'` took 4.5 s on the iPhone (352 KB, XMP kept, no warnings) and 1.5 s in Chrome on the Mac.
- With four workers the phone is almost three times slower than the Mac; with one, about twice. For full-size camera photos, shrink first with `resize`, or take WebP: the same picture took 1.3 s as WebP and 0.28 s as JPEG with the library's encoders on the iPhone, and 0.11 s with the browser's JPEG.
- All checks of the manual page passed on the iPhone in Safari 27.2, the small generated HEIC samples among them. Not checked there: memory with large photos, and real HEIC photos from a camera.

**Speed on an iPhone** (Safari 27.2, the manual page, quality 80, medians, every run starts a new worker; measured for version 0.2):

| Picture | Own JPEG | Own WebP | The browser's JPEG |
| --- | --- | --- | --- |
| 1 megapixel | 82 ms | 349 ms | |
| 3 megapixels | 137 ms | 585 ms | |
| 12 megapixels | 314 ms | 1453 ms | 114 ms |

These numbers were taken with the Safari feature flag "Enhanced Security Heuristics" turned off, because the page came over plain http from a computer on the local network. With Safari as it ships, the same page ran dozens of times slower: 15.1 s for the 12-megapixel JPEG and 29.2 s for the WebP, in Safari and in Chrome for iOS alike. iOS 27 runs JavaScript without its compiler on pages that are not served securely, and this is intended: WebKit engineers say so in [WebKit bug 324968](https://bugs.webkit.org/show_bug.cgi?id=324968), as part of the protection that this flag controls. Over https, as a real site is served, the speed was not measured; it is expected to be the fast one. On a page served over plain http, expect the slow one. While encoding, the encoder holds the symbols of the picture until its Huffman tables are known: about three times the size of the finished file (16 MB for a 12-megapixel photo at quality 80), on top of the pixels.

- Not measured: a current Firefox (only version 101 was at hand; it cannot run `convertImage` at all, because it does not know `imageOrientation: 'from-image'`), Chrome on Android, Safari without `OffscreenCanvas`. The manual page shows what the check finds and measures the quality in the browser in front of you.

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
```

- **Unit tests** include the own shrinking filter (flat colour, stripes, soft transparent edges, closeness to an area average), its page side and the check of the browser with a canvas made of plain objects, and the state behind both React hooks in every order of finishing, failing, cancelling and replacing.
- **Codec tests** need the libwebp tools (`cwebp`, `dwebp`) on `PATH`. Every encoded file is opened by `dwebp`. Decoded colour must equal the encoder's own reconstruction exactly, and decoded alpha must equal the input exactly. Covered: 1×1, odd sizes, noise, flat colour, soft and hard transparency, 12.6 megapixels, the 16383 px limit, and every one of the ten 4×4 prediction modes.
- **JPEG codec tests** need Python with Pillow. Every encoded file is opened by Pillow, whose decoder shares no code with this library, and compared with the pixels that went in. Covered: 1×1, sides of one pixel, odd sizes, noise, flat colour, quality 0, 1 and 100, both `chroma` settings, transparency over white and over a colour, the structure of the file, Huffman codes for extreme symbol counts, and checksums of four files that the manual page compares in a browser.
- **Metadata tests** need Python with Pillow, and `webpmux`. Pillow and `webpmux` write some of the inputs and read every result, so nothing is checked only by this library's own reader. Covered: 96 combinations of input container, byte order, output and mode; rotation; GPS in EXIF and in XMP; ten thousand damaged EXIF blocks; oversized blocks.
- **Editing tests** use the same tools. For 17 inputs (three containers, with and without EXIF and XMP, both byte orders, lossy, lossless and transparent WebP) every byte outside the metadata blocks must be the same before and after, and Pillow must decode the same pixels and the same ICC profile. Pillow reads the written fields; `webpmux` and `webpinfo` read the WebP results. Also covered: Cyrillic text, removing each field, old values wiped from the file, IPTC, EXIF and XMP that disagree, a field in two XMP notations, twenty edits in a row, damaged and oversized blocks, ten thousand damaged EXIF blocks.
- **Stripping tests**: 20 inputs with EXIF in both byte orders, XMP, extended XMP, IPTC, comments, PNG text chunks and unknown chunks. Nothing a viewer needs may change by a byte, none of the metadata strings may remain in the file, and Pillow must decode the same pixels with the same ICC profile and find no EXIF, XMP or IPTC except the orientation. `webpmux`, `webpinfo` and `dwebp` check the WebP results.
- **HEIC and AVIF tests** read containers put together box by box in the test, and files written by macOS (`sips`, skipped elsewhere). Covered: grids, items in the file and in the `idat` box, several extents, 32- and 64-bit offsets, the codec name for WebCodecs, a file cut at every byte and every byte changed (always `decode-failed`, never another error), no WebCodecs, no HEVC decoder, EXIF and XMP carried into JPEG, WebP and PNG with orientation 1 and with GPS only in `'keep-with-gps'`. The pictures themselves are decoded only in a browser, on the manual page.
- Tests whose tools are missing are skipped, not failed.
- **Browser check** is manual: `npm run manual` serves `packages/image-recode/test/browser/manual.html` on localhost. It also has a form that shows the metadata of your own file, saves changes or removes all metadata, and offers the result for download, and a button that measures the speed of both encoders on generated pictures of 1, 3 and 12 megapixels, with the browser's own JPEG at 12 megapixels for comparison, and gives a result to copy. `npm run manual:lan` serves the same page to the local network and prints the address to open on a phone; while it runs, anyone on that network can open the page and the built library, nothing else; stop it with Ctrl+C when done.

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
- **The own WebP encoder is lossy only**; how it compares with libwebp is under [Measurements](#measurements). It is used only where the browser cannot write WebP. A very large detailed picture (tens of megapixels at high quality) is coded with simpler prediction, so that it fits the format, and comes out larger.
- **One picture is decoded in memory at a time**, at full size: about 4 bytes per pixel, more while the own encoder or the own shrinking filter works. Phones limit canvas memory; a photo they cannot hold ends as `too-large` or `encode-failed`.
- **Colour.** Pixels go through a canvas, so the result is 8 bits per channel in sRGB, in every output format, AVIF included; wide-gamut and HDR pictures lose that.
- **Half-transparent HEIC in Chrome** comes out more opaque than stored (a stored 128 becomes about 149), because Chrome's video decoder treats the transparency picture as limited range; see [AVIF and HEIC input](#avif-and-heic-input).
- **AVIF output on phones** is almost three times slower than on a Mac (4.3 s for 12 megapixels with four workers on an iPhone); its memory with large photos was not measured, nor were real HEIC photos from a camera read there.
- **Screenshots saved as JPEG before they reach the AVIF encoder** may be taken for photos when much of the page is photos or the text is soft: a blog page with photos, saved as JPEG, came out up to 30% larger at equal brightness quality and 38% at equal colour than in the drawing mode; see [pages with photos](#avif-pages-with-photos-in-them). The mode cannot be chosen through `convertImage`; `chroma` changes only how colour is stored.
- **Metadata** is carried from JPEG, PNG, WebP, AVIF and HEIC, and edited and removed in JPEG, PNG and WebP only, and only EXIF, XMP and (in JPEG) IPTC; what editing does not reach or refuses is listed under [Editing metadata](#editing-metadata).

## Requirements

Browsers with `createImageBitmap` (with `imageOrientation: 'from-image'`), module workers and `OffscreenCanvas` or `<canvas>`. For development: Node 22.18 or newer.

## License

MIT, see [LICENSE](LICENSE).

The AVIF encoder is an implementation of AV1. AV1 is covered by the [Alliance for Open Media Patent License 1.0](https://aomedia.org/license/patent-license/), a royalty-free patent license; its text is in [LICENSE-AV1-PATENTS](LICENSE-AV1-PATENTS) and comes with the npm package, as that license asks. It is a patent license, not a copyright one: the code of this library stays under MIT.
