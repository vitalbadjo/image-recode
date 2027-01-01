# Converting images

Everything about `convertImage` and `convertImages`: options, formats, resizing, errors. The short version is in the [README](https://github.com/vitalbadjo/image-recode/blob/main/README.md).

## Options

| Option | Applies to | Meaning |
| --- | --- | --- |
| `to` | all | `'webp'`, `'jpeg'`, `'avif'` or `'png'` |
| `quality` | webp, jpeg, avif | 0..100, default 80 |
| `resize` | all | `{ width, height, fit, upscale }`. See [Resizing](#resizing); an SVG is enlarged too, see [SVG input](#svg-input) |
| `background` | jpeg, and `fit: 'contain'` in any format | CSS colour. In JPEG it is painted under transparent areas and in the margins, default `'#ffffff'`. In WebP and PNG it fills only the margins of `'contain'` |
| `chroma` | jpeg, avif | `'4:2:0'` or `'4:4:4'`. JPEG: `'4:2:0'` by default, see [JPEG](#jpeg). AVIF: chosen from the picture, see [AVIF output](#avif-output) |
| `metadata` | all | `'strip'` (default), `'keep'` or `'keep-with-gps'` |
| `editMetadata` | all | Fields to set or remove in the result, as in `editMetadata()` but without `orientation`. See [Editing metadata](https://github.com/vitalbadjo/image-recode/blob/main/docs/metadata.md#editing-metadata) |
| `maxBytes` | all | The largest file allowed, in bytes, metadata included. A whole number above 0. See [A size limit](#a-size-limit) |
| `signal` | all | Aborts the conversion, also while the worker is encoding |

The result has `file`, `encoder`, `warnings`, the size in pixels `width` and `height`, and, except for PNG, the `quality` the file was encoded with.

Input is whatever the browser opens as a picture, and HEIC and SVG, which the library opens another way: see [AVIF and HEIC input](#avif-and-heic-input) and [SVG input](#svg-input).

## JPEG

```js
await convertImage(photo, { to: 'jpeg', quality: 80 });
await convertImage(screenshot, { to: 'jpeg', chroma: '4:4:4' });
```

`to: 'jpeg'` downloads the library's JPEG encoder (3.76 KB) and runs it in a worker; `encoder` in the result is `'own'`.

- **`quality` means what it means in Chrome.** The scale is fitted to Chrome's canvas: on photos, the same number gives the same SSIM between 50 and 90. The file is smaller; by how much is under [Measurements](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#measurements). Safari's canvas gives a better and much larger file for the same number, so in Safari the results now look like Chrome's, not like Safari's own. AVIF uses the same scale: at the same number its SSIM is close to this library's WebP. libaom, as jSquash runs it, counts differently: its 60 is about this library's 82; see [the quality scale of AVIF](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#the-quality-scale-of-avif).
- **The same pixels give the same bytes** in Chrome, Safari and Node. The pixels themselves still come from the browser's decoder and its resizing, which differ between browsers.
- **`chroma`** is how colour is stored. `'4:2:0'` keeps it at half the resolution, as cameras and most encoders do. `'4:4:4'` keeps it at full resolution: for screenshots, drawings and text in colour, where thin coloured lines would otherwise smear. The file is larger: on the 11 photos of the measurement by 8% to 45%, about 30% on average. With `to: 'webp'` or `'png'` the option is refused as unknown. A wrong value is refused with `invalid-options` when the conversion starts, not when the options are first checked: this check lives with the encoder.
- **Transparent areas** take the `background` colour, white by default, as before.
- **Metadata** works as before: `metadata` and `editMetadata` are applied to the encoded file.
- **The file is baseline JPEG in JFIF**, not progressive, with Huffman tables made for the picture. It has no colour profile and no EXIF of its own; Safari's canvas used to add a small EXIF block, which is gone.
- **If the worker cannot start** (a Content-Security-Policy without `worker-src`, a bundler that does not emit it), the browser's canvas writes the JPEG as in 0.1 and `encoder` is `'native'`. The canvas takes no `chroma`: the option is then not applied, without a warning, and `encoder` is how to tell. The own encoder is not run on the page's thread: with a large photo it would hold the page.

## AVIF output

```js
const { file } = await convertImage(photo, { to: 'avif', quality: 80, metadata: 'keep' });
```

`to: 'avif'` downloads the library's AVIF encoder (53.34 KB, most of it the WebAssembly module) and runs it in workers; `encoder` in the result is `'own'`.

> **On a phone AVIF is almost three times slower than on a Mac.** A 12-megapixel photo at quality 80 took 4.3 s with four workers on an iPhone (Safari 27.2, 4 cores) against 1.5 s on an Apple M4. For full-size camera photos, shrink them first with `resize`, or take WebP. On the iPhone all checks of the manual page passed in Safari; memory with large photos and real HEIC photos from a camera were not checked there.

**Size.** Against libaom through jSquash at speed 6, at equal brightness quality (SSIM of luma), on 14 open camera photos of 9.7 to 16 megapixels this library's file is a median 2.9% larger, from 0.7% smaller to 22% larger; by colour (PSNR of R, G, B) a median 2.5% larger, from 0.4% smaller to 6% larger. Furthest behind are smooth pictures: snow with one leaf (+22%), white flowers (+11%), and the flat skies of the older test set (up to +32%); photos already saved as JPEG are a median 8% larger by brightness and 12% by colour. A dark night shot is 1% larger. Against libaom at speed 8 the files are up to 37% smaller (on one detailed photo, p05, the same size). Screenshots, by brightness, are 24% to 64% smaller on four of six and 10% to 17% larger on two. The method: at every jSquash quality from 45 to 80, this library's file of the same SSIM is found between its neighbouring qualities, not rounded up to a whole quality, which near 85 changes the size by 5% a step (3% to 16%); rounding up would have shown the camera photos 11% larger at jSquash's quality 60. Details under [Measurements](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#avif-on-open-photos).

- **Workers.** A picture is cut into horizontal bands of about 1.5 megapixels, which AV1 codes as independent tiles; up to four workers code them at once, never more than the device reports cores. A picture of one band uses one worker. The bands depend only on the size of the picture, so the bytes are the same with one worker or four. 12 megapixels at quality 80 on an Apple M4: 5.0 s with one worker, 2.7 s with two, 1.55 s with four in Safari 27.2; 5.1, 2.6 and 1.5 s in Chrome 158. On an iPhone (Safari 27.2): 9.4, 5.9 and 4.3 s; see [Measurements](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#avif-on-an-iphone). The tiles make the file 0.2% to 0.3% larger than one tile would.
- **Photos.** Each block's lambda follows the variance of its brightness, so flat areas, where errors show, get more bits than busy ones; the header asks the decoder to smooth block edges (deblocking) and to clean up around edges in brightness (CDEF); the transform of the best mode, the colour mode and where each block's coefficients end are chosen by what they really cost.
- **Screenshots and drawings** are told from photos by the encoder itself, from 8×8 blocks of the picture. A drawing has at least 30% of blocks with one colour or up to 8, and either drawn edges (of the blocks whose brightness spans 64 levels or more, at least 35% have one exact colour in 16 of their 64 pixels: the ink of text and lines) or no soft shading (at most 5% of blocks span 4 to 23 levels, and at least 2% span 64 or more). Dark, soft and JPEG-saved photos also have many blocks of few colours, but neither of the other two; version 0.3.0 looked at the first sign alone. Of 141 pictures (the photos and screenshots of [Measurements](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#avif-photos-and-screenshots-after-editing) with their dark, noisy, soft, enlarged and re-saved variants) 0.3.0 took 44 of the 99 photos for drawings; now one picture is taken wrongly: a screenshot enlarged 1.5 times and saved as JPEG 75, coded as a photo, 3% larger at equal brightness quality and 13% at equal colour. A drawing is coded with palettes of 2 to 8 shades of brightness, copies of blocks already coded in the same picture (with them the format leaves out the smoothing filters of the whole picture), the identity transform for sharp edges, and its colours at full resolution (4:4:4). On generated screenshots, a logo, a diagram and a page with a photo, at equal quality that made the files 58% to 83% smaller than without these tools and 44% to 76% smaller than this library's WebP. A 1280×800 screenshot takes 0.4 to 1.4 s at qualities 50 to 90 in Node on an Apple M4.
- **`chroma`** decides how colour is stored, as for JPEG: `'4:4:4'` at full resolution (AV1 profile 1, brand `MA1A`), `'4:2:0'` at half. Left out, drawings get `'4:4:4'` and photos `'4:2:0'`. On the screenshots, 4:4:4 made the files 1% to 7% larger at equal brightness quality and 4% to 24% smaller at equal quality of all three colours. Chrome 158 and Safari 27.2 open both.
- **The file** is one 8-bit AV1 picture, 4:2:0 or 4:4:4, with the brands `avif`, `mif1` and `miaf`, and `MA1B` (the baseline profile) for 4:2:0 pictures of at most 8.9 megapixels, which that profile allows, or `MA1A` (the advanced profile) for 4:4:4 up to 35.6 megapixels. 24 and 48 megapixels were coded and opened in Chrome and Safari on a Mac. AV1 allows 65536 pixels per side; beyond that the call ends in `too-large`, as it does when the encoder runs out of memory.
- **Transparency** is a second, grey picture in the same file, coded with finer steps than the colours. Opaque pictures do not get one.
- **Metadata** goes into the file as separate EXIF and XMP parts, by the same rules as in the other formats: `'strip'` by default, `'keep'` without the place, `'keep-with-gps'` with it. The pixels are written upright, and the EXIF says orientation 1, so the turn is not applied twice. The `editMetadata` option works on AVIF output; the `editMetadata()` function does not edit AVIF files yet.
- **Without WebAssembly** the same encoder runs as JavaScript. It is the same C, built without SIMD and translated into JavaScript when the package is built, and it writes the same bytes. The workers fetch it (54.93 KB) only where WebAssembly with SIMD cannot run: older browsers (before Chrome 91, Firefox 89, Safari 16.4), browsers set to run no WebAssembly, and pages whose Content-Security-Policy does not allow `'wasm-unsafe-eval'` in `script-src`. It uses no `eval`, so a strict policy allows it. It is slower: 12 megapixels at quality 80 on an Apple M4 in Safari 27.2 took 13.2 s with one worker and 4.0 s with four, 2.6 times the WebAssembly time, and the page took about 100 to 200 MB more memory with four workers. Only if this version cannot load either does the call end in `encode-failed`, with a message that names `'wasm-unsafe-eval'` where the policy was the cause.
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
- **Colour.** The container's `nclx` box says how the samples become colours. A photo described only by an ICC profile, as iPhones write it, is read as Display P3 when the profile's red, green and blue are those of Display P3, whatever the profile is called; any other profile, and a file with no colour box, is read as sRGB. In Chrome the P3 colours then come out as Safari shows them, apart from colours beyond sRGB, which the two browsers bring into sRGB a little differently (up to 21 of 255 in the most saturated colours).
- Property number 0 in the container, which Samsung phones write, means "no property" and is skipped.
- This part is lazy: 4.88 KB in all (4.55 KB in 0.4.0: the code that names the HEVC codec is now shared with `convertVideo` and comes as a chunk of its own, and the check of what a file is now knows SVG). A file the browser opens does not download it; any other file downloads 0.70 KB to see what it is, HEIC the decoding part, and `metadata: 'keep'` on an AVIF or HEIC file the container reader and 0.35 KB for its EXIF and XMP.
- **Turning** is done once: by the container's turn and mirror in HEIC and AVIF, by the EXIF orientation in other formats. The EXIF carried from an AVIF or HEIC file gets orientation 1, as from any other input. AVIF files that store the turn only in EXIF (macOS writes them so) are not turned by browsers, as the AVIF specification asks, and come out as they are stored.
- A damaged or cut HEIC file ends in `decode-failed` with *This HEIC or AVIF file is damaged or cut short.*
- In Chrome, half-transparent pixels of a HEIC file come out slightly more opaque (a stored 128 becomes about 149): its video decoder treats the transparency picture as colour. Fully transparent and fully opaque pixels are exact. Safari, which opens HEIC itself, is exact.
- 12 megapixels from HEIC to JPEG took 0.8 s in Chrome and 0.2 s in Safari on an M4 Mac, encoding included.

## SVG input

```js
const { file, warnings } = await convertImage(icon, { to: 'png', resize: { width: 1024 } });
```

`convertImage` and `convertImages` take an SVG like any picture; nothing changes in the call. A browser's `createImageBitmap` does not take an SVG file (0.5.0 answered `decode-failed`), so the library draws it through an `<img>`, at the size of the result: the vectors are drawn at that size, never drawn small and then stretched.

- **Recognised** by the type `image/svg+xml`. Without it (a `Blob` with no type, `text/plain` from a server) by what is inside: a file that starts as XML and has `<svg>` at its root. Other XML and HTML stay "not an image".
- **Its own size** is `width` and `height` of the root element: a number alone or `px`, and `in`, `cm`, `mm`, `Q`, `pt`, `pc` at 96 pixels to the inch. Without them, the size of the `viewBox`; with one of them and a `viewBox`, the other side follows the proportions. With nothing, 300×150, as in browsers. A percentage, `em`, `ex` and other units that depend on something outside the file give no size. A size with a fraction is rounded to whole pixels. A browser showing such a file in an `<img>` counts a little differently where there is only a `viewBox`, a percentage or `em` (Chromium 156 makes a file with `viewBox="0 0 24 24"` alone 150×150); here the `viewBox` decides, as in most converters.
- **A file without a `viewBox` gets one** before it is drawn, `0 0 width height`, so that the drawing grows with the size and does not stay in the corner.
- **`resize` enlarges an SVG**, without `upscale`: `{ width: 1024 }` makes a 24×24 icon 1024×1024, in Chromium 156 the same pixel for pixel as the same shapes drawn on a canvas at that size. `upscale: false` keeps it at its own size where that is smaller, by the rules of a photo: `'inside'` gives its own size, `'cover'` crops to the proportions and warns `'resize-limited'`. `'cover'`, `'contain'` and `background` work as for photos. Photos are not enlarged, as before; in `convertImages` every file goes by its own rule.
- **[`maxBytes`](#a-size-limit)** draws the SVG again at each smaller size it tries, from the vectors.
- **Parts in other files are left out.** `image`, `feImage` and `use` that point at another file or address are removed before drawing, and `warnings` has `'svg-external-lost'`, once. Browsers do not load them for a picture, and Chrome draws a broken-picture sign in their place. A picture written into the file as `data:` stays, and so does `use` of a part by `#id`. Fonts and style sheets in other files are not loaded either, without a warning: text is drawn with the fonts of the device. Scripts do not run.
- **Always the light colour scheme.** A drawing with rules for `prefers-color-scheme` comes out the same on a dark system and on a dark page.
- **Animation** (SMIL or CSS) gives its first frame, without a warning.
- **`foreignObject`** is drawn in Chrome. The file is then given to the `<img>` as a `data:` address: after an SVG with `foreignObject` from a `blob:` address Chrome lets nobody read the canvas. Where a browser refuses to hand out such a drawing at all, the call rejects with `decode-failed`.
- **On a page only.** A worker has no `<img>`: there the call rejects with `decode-failed` and *An SVG can be converted on a page only, not in a worker*. While a file is drawn, one hidden element of no size stands at the end of the page; it is removed afterwards, also after an error.
- **Errors.** `decode-failed`: XML that is not well-formed (the message has the parser's line and column), an `<svg>` without `xmlns="http://www.w3.org/2000/svg"` (browsers do not draw such a file), another root element, a worker, a file the browser cannot draw. `too-large`: a size beyond the browser's canvas, or too many copies through `use`.
- **A canvas too large** does not fail in a browser: it takes every drawing and stays empty. The library paints one pixel, reads it back, and rejects with `too-large` if it is not there. In Chromium 156 a canvas of 16384×16384 worked and one of 20000×20000 did not; phones allow less.
- **Nested `use`** multiplies: a part that uses ten copies of a part that uses ten copies, five levels deep, is 100,000 copies in a file under 2 KB, and Chromium 156 stood still for 3 s drawing it; a sixth level would hold the page for minutes. The copies are counted before anything is drawn, and above 100,000 the call rejects with `too-large`. Shapes that are written out are not counted, however many.
- **Text encodings:** UTF-8, UTF-16 with a byte order mark, and an encoding named in the XML declaration.
- **Metadata.** An SVG has no EXIF: `metadata: 'keep'` gives the warning `metadata-source-unsupported`. `editMetadata` writes its fields into the result as for any input.
- **Content-Security-Policy:** `img-src` has to allow `blob:`, and `data:` for an SVG with `foreignObject`.
- This part is lazy: 2.32 KB, loaded only for an SVG, after the 0.70 KB that any file the browser cannot open downloads to see what it is.
- Checked with `packages/image-recode/test/browser/svg.html` in Chromium 156 on Linux, on a light and on a dark system. On an iPhone the page was run and passed, without figures taken from it. Not run in Safari on a Mac, in Firefox or on Android.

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

- **Never enlarges** unless `upscale: true`. A picture that is already small enough comes back at its own size with `'inside'`, and sits at its own size in the middle with `'contain'`. An SVG has no pixels to run out of: it is drawn at the size asked for, and only `upscale: false` keeps it at its own size. See [SVG input](#svg-input).
- **`'cover'` on a picture that is too small** crops it to the proportions asked for without enlarging, so the result is smaller than asked, and `warnings` contains `'resize-limited'`. With `upscale: true` it is enlarged to the exact size.
- **`'cover'` and `'contain'` need both sides**, `'inside'` at least one. Sizes are whole pixels above zero. Anything else is `invalid-options`.
- **Sizes are counted after the picture is turned** as its EXIF orientation says: a phone photo stored sideways is resized by the size you see. With `metadata: 'keep'` the size tags in EXIF get the new size.
- **`background` with `'contain'` fills only the margins** in WebP and PNG; transparent parts of the picture itself stay transparent. JPEG has no transparency, so there the colour is under the whole picture, as without resizing.

The browser does the scaling where it does it well. Some browsers skip pixels when they shrink a picture to less than half its size, and thin lines and fine textures then shimmer. So on the first such reduction the library checks the browser (it shrinks a small striped pattern and looks at the result, 0.48 KB of lazy code), and only where pixels are skipped it loads its own filter (Lanczos, in a worker, 1.84 KB more) and uses that. Figures for both are in [Measurements](https://github.com/vitalbadjo/image-recode/blob/main/docs/measurements.md#measurements).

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

## Animated GIF

`convertGif(file, options)` from `image-recode/gif` keeps the animation. `convertImage` draws only the first frame of a GIF, and then says so with the warning `'animation-lost'`.

```js
import { convertGif } from 'image-recode/gif';

const { file, warnings } = await convertGif(gif, {
  to: 'webp', // 'webp' (animated WebP) | 'gif'
  quality: 80, // 0..100, default 80; 100 keeps every pixel
  resize: { width: 480 }, // as in convertImage
  dither: true, // optional; left out, the library decides
  signal, // optional AbortSignal
});
warnings; // [], or 'source-kept', 'resize-limited'
```

| Option | Meaning |
| --- | --- |
| `to` | `'webp'` or `'gif'` |
| `quality` | 100: every frame shows exactly the pixels of the original, for the same time. Lower: colours may move a little where that makes the file smaller. Flat areas never change, so no blotches appear on even backgrounds |
| `resize` | `{ width, height, fit, upscale }`, the same sizes as `convertImage`. A GIF takes its new colours from the colour table of each frame, so no new colours appear |
| `dither` | `true` or `false`. Matters only where the colours are chosen again, that is mostly with `resize` to GIF; for WebP and for GIF without `resize` the file is the same either way. See below |
| `signal` | Aborts the conversion, also in the worker |

**GIF to GIF.** Each frame writes only the rectangle that changed, with unchanged pixels transparent; equal frames are joined, their times added. A frame gets its own small colour table where that is shorter. With `quality` below 100, the compressor may write a close colour in place of the exact one when that makes a longer run. The result is never larger than the input: if it would be, `convertGif` returns the input itself with the warning `'source-kept'` (not with `resize`).

**GIF to WebP.** An animated WebP, frame by frame the smallest of lossy (VP8) and two lossless (VP8L) frames: only the changed pixels drawn over the frame before, or the whole changed rectangle in place of it, which is shorter for scrolling text. Screen recordings and text come out lossless; video comes out lossy. At quality 100 every frame is lossless. A frame time of 0 or 1 hundredths of a second plays as 100 ms, as browsers play such GIFs. The loop count is kept; a GIF without one plays once.

**`dither`.** When a picture is shrunk, its new pixels are blends that the colour table may not hold. Without dithering each takes the nearest colour, which leaves bands in smooth gradients. With `dither: true` the error spreads to the next pixels (Floyd–Steinberg), which hides the bands and costs bytes. Left out, the library dithers only smooth areas: pixels whose neighbours are close but not equal. Flat backgrounds and text get no dots. A pixel that does not change from one frame to the next keeps its colour from the frame before, dithered or not, so still parts do not flicker. Measured on four GIFs halved in size, at quality 80 (bytes, and PSNR in dB after a 3×3 blur, which is close to how the eye sees fine dots):

| File | Without dither | With dither | Left to the library |
| --- | --- | --- | --- |
| Video of a person (540×304) | 479,597 B, 40.2 dB | 604,826 B, 45.0 dB | 568,268 B, 42.8 dB |
| Animated faces (768×256) | 385,786 B, 52.5 dB | 394,133 B, 55.6 dB | 390,821 B, 54.6 dB |
| Terminal recording (1776×764) | 138,052 B, 54.8 dB | 178,690 B, 56.8 dB | 138,303 B, 54.9 dB |
| Terminal recording (1200×600) | 100,197 B, 49.1 dB | 106,011 B, 52.3 dB | 101,631 B, 49.1 dB |

Ordered dithering (a Bayer matrix) was measured too and lost to Floyd–Steinberg on both size and quality.

**Limits.** Files up to 256 MB, a screen of up to 16.7 megapixels, 20,000 frames, 2^31 pixels across all frames; WebP also needs both sides at most 16383. Beyond that, `too-large`. A file that is not a GIF is `unsupported-format`; a damaged one is `decode-failed`, but a file cut short in its last frame still converts with what it has, as browsers show it. Frames without any colour table are drawn black, as Chrome draws them.

## Video to GIF or WebP

`convertVideo(file, options)`, also from `image-recode/gif`, makes an animated GIF or WebP of a part of a video.

```js
import { convertVideo } from 'image-recode/gif';

const { file, width, height, frames, reader, warnings, timings } = await convertVideo(video, {
  to: 'webp', // 'webp' (animated WebP) | 'gif'
  start: 2, // seconds; default 0
  end: 6, // seconds; default the end of the video
  fps: 10, // pictures per second, at most 30; default 10
  resize: { width: 480, height: 480 }, // the default: the longer side at most 480, never enlarged
  quality: 80, // 0..100, default 80
  dither: true, // GIF only; left out, the library decides
  signal, // optional AbortSignal
  onProgress: (done, total) => {}, // optional: pictures written so far, of `frames`
});
reader; // 'webcodecs' or 'video'
warnings; // [], or 'resize-limited', 'browser-colours'
timings; // { read, colour, resize, encode }: milliseconds, see below
```

**Think twice before you need it.** A short MP4 is far lighter than either animation, and every browser plays it in a `<video autoplay muted loop playsinline>`. A 6-second clip at 480×270 and 10 pictures a second (from a 1080p video):

| Output | Size | SSIM of brightness |
| --- | --- | --- |
| MP4, H.264 (ffmpeg, `-crf 33`) | 60.5 KB | 0.938 |
| Animated WebP, quality 80 | 253 KB | 0.896 |
| GIF, quality 80 | 544 KB | 0.906 |

So the MP4 is four times lighter than the WebP and nine times lighter than the GIF, and closer to the original. GIF and animated WebP are for the places where a video cannot go: chat apps, e-mail, issue trackers, `<img>` tags you do not control.

**Reading the frames.** MP4 and QuickTime files (H.264, HEVC, AV1, VP9 in them) are read by the library, in pieces, never whole: the sample tables (`stbl`), fragments (`moof`), edit lists (`elst`), the order of B-frames (`ctts`), the turn of a phone video (`tkhd`) and the decoder configuration (`avcC`, `hvcC`, `av1C`, `vpcC`). The browser decodes them with WebCodecs. Any other video the browser plays (WebM, and MP4 where WebCodecs is missing or refuses the file) is read by seeking a `<video>` element, which is much slower: on a 720p HEVC clip in Chrome, 112 frames a second against 2970 with WebCodecs, 26 times. The conversion as a whole slows down less than that, because only the frames it needs are sought. A WebM whose length is unknown (recorded in a browser) is measured by seeking to its end first. The picture on screen at a time *t* is the last frame that starts at or before *t*, whatever the frame rate of the video, fixed or variable.

**Progress.** `onProgress(done, total)` is called with 0 once the length is known, then each time more pictures of the animation are written, and last with `total` (the result's `frames`) when the file is ready; `done` only grows. The pictures are written in the worker and counted there. Writing runs six pictures behind reading, since each picture is compared with the next ones, so `done` jumps from `total` − 6 to `total` at the end. An error thrown in the function is caught and the conversion goes on. On 8 seconds of 640×360 at 10 pictures a second, Chrome 158 and Safari 27.2 called it 76 times, about every 13 and 47 ms.

**Nothing waits forever.** The `<video>` element is muted, inline, started and stopped at once: iOS Safari may load nothing of a video that has not played, and then sends neither `loadeddata` nor `seeked`. A file that shows no picture in 15 s ends in `decode-failed`; a seek that does not end in 10 s is tried once more, then `decode-failed`. A decoder that gives no frame for 20 s ends in `decode-failed` too. `signal` stops every wait at once.

**Where the time goes.** `timings` gives milliseconds of reading and decoding the frames (on the page), turning colours into sRGB, scaling, and making the animation (in the worker, beside the reading, so the four do not add up to the whole). An HLG iPhone-like clip, 1080×1920, 11.8 s, to 270×480 at 10 pictures a second (118 pictures), on an Apple M4:

| Browser | Output | Whole | Read | Colour | Resize | Encode |
| --- | --- | --- | --- | --- | --- | --- |
| Chrome 158 | GIF | 2.27 s | 0.17 | 0.57 | 0.45 | 1.19 |
| Chrome 158 | WebP | 2.09 s | 0.17 | 0.54 | 0.41 | 1.10 |
| Safari 27.2 | GIF | 7.70 s | 0.16 | 2.54 | 0.92 | 4.13 |
| Safari 27.2 | WebP | 7.44 s | 0.14 | 2.46 | 0.85 | 3.95 |

Colours are turned after the frame is halved in 2×2 blocks, at twice the output size, then Lanczos-3 to the size: not on the whole frame. Safari 27 on iOS runs a page served by plain http on a network address without JIT (WebKit bug 324968), and is then about 20 times slower: measure over https.

**HDR.** Phones record HDR video (HLG, 10 bits, on an iPhone). Browsers draw it on an ordinary canvas each in their own way; Chrome 158 makes it about one stop darker than the same scene recorded in SDR. The library decides the colour itself, by ITU-R BT.2408: reference white (203 cd/m², 75% of an HLG signal) becomes the white of the GIF or WebP, brighter light up to 1000 cd/m² is rolled off smoothly instead of clipped, keeping its hue, and BT.2020 colours outside sRGB are pulled towards grey. With WebCodecs it reads the 10-bit planes where the browser gives them, and elsewhere measures the browser's own curve on a generated grey ramp and undoes it. The file's colour description wins over the frame's: Safari 27.2 hands over the HLG codes of such a video in 8 bits (NV12, full range) labelled BT.709 with the sRGB curve, so drawn as they are they look flat and grey; checked on a clip of known fields, the codes are the HLG ones sent, cut to 8 bits, and the library's colours from them are within 1 of 255 of the expected ones. On a test clip the average brightness came out within 2 of 255 of the SDR original in Chrome, against 28 darker in Chrome's own drawing. Where neither is possible, the result keeps the browser's colours and the warning is `'browser-colours'`.

**GIF.** Each picture gets its own palette of up to 255 colours (median cut, then two rounds of k-means), kept for the next pictures as long as it still fits them. Noise (film grain, sensor noise) is averaged over up to the six next pictures, pixel by pixel, stopping at the first one where the pixel really changes, so moving parts do not smear. A pixel that barely changed stays transparent and shows the picture before; lower `quality` lets more pass. Dithering (Floyd–Steinberg) goes only on smooth shading and not on pixels that stay, so skies and walls get no bands and still parts do not flicker. The LZW coder may take a close colour where that makes a longer run, as in `convertGif`. A pixel that stays close to what was written for it, but that the palette showed more than 3200 away (by the error of `distance`: 40 levels of blue, 23 of grey), is written once more: the soft edge of a thin thing that passed would otherwise stay on screen. Not below quality 65, where the lossy LZW would keep such a colour anyway.

**WebP.** Each picture writes only the blocks of 8×8 pixels that changed, as one lossy frame with an alpha mask, blended over the pictures before. `quality` is scaled so that the same number gives about the same picture as GIF (SSIM of brightness 0.824 against 0.827 at 60, 0.896 against 0.906 at 80); at 100 the frames are lossless. At equal SSIM the WebP is 1.8 to 2.9 times lighter than the GIF, more at high quality. A block whose change stays within VP8's own error is not written again, so WebP keeps more of the picture before than GIF does. The next picture is also compared with what VP8 rebuilt, not only with what was written: VP8 errs most in a block that shares its 16×16 macroblock with a sharp edge, in colour more than in brightness, and its loop filter carries such an edge a few pixels across. So a smooth block (brightness within 24 levels) is written once more when what is shown is off by more than 3200, and while it was just written next to something that moved. Thin dark lines of 2 to 5 pixels moving over a smooth sky for 8 s (640×360) left dots off by up to 51 of 255 that stayed to the end at quality 80, 30 pictures a second, and up to 47 at quality 50; now no pixel where a line passed is off by more than 22 at 80 and 90, 40 at 50. Files were 1.6% smaller to 2.2% larger on three camera videos, 0.4% to 1.2% larger on the lines.

**Limits.** At most 60 seconds, 600 pictures, 30 pictures a second, 1280 pixels a side. Past them the call rejects before it decodes anything: `too-large` for the length, `invalid-options` for `fps` and `resize`. Nothing is cut short quietly. Frames are not kept: each one is drawn, sent to the worker and closed. A file the browser cannot open is `unsupported-format`; a damaged one is `decode-failed`. A `<video>` that shows nothing for 15 seconds, or stops seeking for 10, counts as damaged.

**Speed** (Chrome 158 on an Apple M4, 6 s of 1080p at 30 pictures a second, to 480×270 at 10):

| Video | GIF | WebP |
| --- | --- | --- |
| H.264, 30 pictures a second | 0.98 s, 544 KB | 0.71 s, 253 KB |
| H.264, 24 | 0.98 s, 541 KB | 0.70 s, 242 KB |
| H.264, 60 | 0.99 s, 556 KB | 0.73 s, 254 KB |
| HEVC, 30 | 0.98 s, 538 KB | 0.72 s, 247 KB |
| H.264, portrait (turned 90°), to 270×480 | 1.00 s, 613 KB | 0.65 s, 228 KB |
| HEVC HLG, 10 bits | 1.03 s, 255 KB | 1.02 s, 199 KB |
| VP9 in WebM, 4 s, through `<video>` (40 pictures) | 0.68 s | 0.68 s |

Most of the time of a GIF goes into the LZW coder with its search for longer runs and into putting each frame together. The quality 80 default and 6 seconds at 10 pictures a second make 60 pictures.

## A size limit

```js
const { file, quality, width, height } = await convertImage(photo, { to: 'webp', maxBytes: 500_000 });
```

`file.size` is never larger than `maxBytes`. EXIF and XMP count: with `metadata: 'keep'` the picture gets the room that is left.

**What is tried, in order:**

1. `quality` (default 80). If it fits, that is the result.
2. A lower quality, down to 60, or down to `quality` if that is lower. Between two tries the next quality comes from a straight line through ln(bytes) of the two nearest, aimed at 95% of the limit. A result between 90% and 100% of the limit is taken.
3. A smaller picture, drawn again from the original, not from the last try (an SVG from its vectors). Its side is scaled by (0.95 × limit / bytes)^(1/1.5) for JPEG and WebP and ^(1/1.3) for AVIF, with the bytes of a full pass at the quality nearest 70. The curve of quality and bytes found at the larger size is kept: it is multiplied by the ratio of the areas to that power, and the first full pass at the new size corrects that factor, so no new probe is made. Once two full passes are known at a size, the line through them is used. If it has to be made smaller a second time, the power is the one measured between the two sizes already tried. If the picture came out so small that even the highest quality leaves more than 10% of the limit unused, one step back up is tried, aimed at quality 70, with a power of at least 1.8; if nothing fits there, the best earlier result is kept.

**Large pictures.** Above 3 megapixels the quality is first chosen on a probe: 64 tiles of 128×128 pixels taken evenly over the picture, edges included, 1 megapixel in all. Its bytes are multiplied by the ratio of the areas. After each full encode that factor is corrected by what the whole picture really took. On 14 photos the tiles were off by −20% to +12%, the same at every quality. So when the probe says the lowest quality misses by less than 30%, the whole picture is tried at that quality before it is made smaller.

**`fit: 'cover'` and `'contain'`** keep the size you asked for. The quality may then go below 60, down to 0. **`fit: 'inside'`** and a size without `fit`: the width and height are the largest size, and it may come out smaller. **PNG** has no quality; only the size changes. **GIF** (`convertGif`) has no `maxBytes`.

**Errors.** A `maxBytes` that is not a whole number above 0 is `invalid-options`, before any work. A picture that cannot fit is `over-limit`: the metadata alone is larger, `'cover'` or `'contain'` at quality 0 is still larger, or a 1×1 picture is. `signal` is looked at before every pass. In `convertImages` an `over-limit` file is an item with `error`, and the other files go on.

**Cost.** Every pass encodes again. Measured in Node on an Apple M4 with the library's own encoders, on 14 pictures of 12 megapixels (4032×3024), quality 80: 8 photos from Keynote's templates and 3 from macOS wallpapers, cropped to 4:3 and scaled to that size (some of them up to twice), and 3 graphic wallpapers of macOS. A pass on a smaller picture counts in the second column by its share of the area:

| Format, limit | Full passes, mean / worst | By area, mean / worst | Time, mean / worst | Share of the limit where it applied |
| --- | --- | --- | --- | --- |
| JPEG 100 KB | 2.36 / 4 | 0.45 / 1.78 | 0.58 / 0.95 s | 95.0% (14 of 14) |
| JPEG 200 KB | 1.86 / 4 | 0.48 / 1.23 | 0.44 / 0.74 s | 96.6% (11) |
| JPEG 500 KB | 1.71 / 3 | 1.10 / 2.28 | 0.61 / 1.67 s | 95.9% (11) |
| JPEG 1 MB | 1.29 / 2 | 1.26 / 2.00 | 0.44 / 1.17 s | 96.0% (7) |
| JPEG 2 MB | 1.00 / 1 | 1.00 / 1.00 | 0.27 / 0.34 s | fits at quality 80 |
| WebP 100 KB | 2.21 / 4 | 0.47 / 2.00 | 0.75 / 1.19 s | 95.6% (12) |
| WebP 200 KB | 2.07 / 4 | 0.69 / 2.00 | 0.91 / 1.54 s | 93.9% (11) |
| WebP 500 KB | 1.64 / 2 | 1.21 / 2.00 | 1.25 / 2.20 s | 96.6% (10) |
| WebP 1 MB | 1.07 / 2 | 1.07 / 2.00 | 0.92 / 1.92 s | 95.5% (5) |
| WebP 2 MB | 1.00 / 1 | 1.00 / 1.00 | 0.92 / 1.17 s | fits at quality 80 |
| AVIF 100 KB | 2.00 / 4 | 0.46 / 1.00 | 2.48 / 3.26 s | 96.0% (11) |
| AVIF 200 KB | 1.71 / 3 | 0.75 / 1.90 | 3.58 / 7.26 s | 95.3% (10) |
| AVIF 500 KB | 1.29 / 3 | 1.19 / 2.36 | 5.51 / 15.49 s | 95.3% (7) |
| AVIF 1 and 2 MB | 1.00 / 1 | 1.00 / 1.00 | 4.32 / 6.73 s | fits at quality 80 |

No file came out larger than its limit. Where the limit applied, the smallest share was 90.8%. AVIF here runs in one thread, about 4 s a pass at 12 megapixels; in the browser it uses up to four workers, about 1.5 s a pass on an Apple M4 in Chrome 158 and Safari 27.2. The worst AVIF case, 15.5 s, is a photo that needed a full pass at quality 60, too large, then two passes at a smaller size. 8 photos straight from cameras (Pixel 2, OnePlus 8, Nikon D300 and D90, Panasonic DMC-TZ10, Pentax Q-S1, a DJI drone; 12 megapixels each) gave the same picture: 1.13 to 2.75 full passes on average by format and limit, never over the limit. In Chrome 158 with `metadata: 'keep'`, all 120 conversions of them were within the limit; the date and description came through in JPEG and WebP.

A Chrome window in the background, or one a browser extension is debugging (as tools that drive the browser do), is several times slower: the same AVIF pass took 3.9 s with the debugger on in every worker and 7.4 s in a background window with it, against 1.4 s without.

The tiles add about one twelfth of a full pass each, usually two to five of them. The power is not fixed: on these photos it was 0.85 to 1.5 between 12 and 6 megapixels, 1.6 to 2.7 near 1 megapixel, and 1.3 to 1.8 over the whole way from 12 to 0.75 megapixels; for screenshots it is lower. So the first smaller size is often a little off, and the passes on average are about as many as with a fixed 1.7: fewer at 200 and 500 KB, more at 100 KB for JPEG and WebP.

## Errors

`convertImage`, `convertGif`, `convertVideo`, `editMetadata`, `readMetadata` and `stripMetadata` reject with an `ImageRecodeError` whose `code` is one of:

| Code | Meaning |
| --- | --- |
| `invalid-options` | An image that is not a `File` or `Blob`, unknown format, an option name the library does not know, quality that is not a number from 0 to 100, a `maxBytes` that is not a whole number above 0, a `resize` with wrong sizes or an unknown `fit`, `background` that is not a CSS colour, a `signal` that is not an `AbortSignal`, a metadata edit with an unknown field or a wrong value |
| `aborted` | The `signal` was aborted |
| `decode-failed` | The browser could not read the input as an image. An SVG: broken XML, no `xmlns`, or a call from a worker; the message says which |
| `too-large` | Larger than the browser's canvas or the format (WebP: 16383 px per side) allows. An SVG that copies its parts through `use` more than 100,000 times. `convertVideo`: longer than 60 seconds or 600 pictures |
| `encode-failed` | No encoder produced the requested format. Some browsers report a canvas that is too large this way too |
| `unsupported-format` | `editMetadata`, `readMetadata` and `stripMetadata`: the file is not JPEG, PNG or WebP. `convertGif`: the file is not a GIF. `convertVideo`: the browser cannot open the video |
| `metadata-invalid` | `editMetadata`: the EXIF, XMP or IPTC block that has to change is damaged, or is stored in a way that cannot be edited safely. `editMetadata` and `stripMetadata`: a WebP file that is cut short or has no image data |
| `metadata-too-large` | `editMetadata`: the block would not fit into a JPEG segment (64 KB, JPEG only), or the XMP packet is larger than 256 KB |
| `over-limit` | `maxBytes`: the picture does not fit, not even at the lowest quality and size allowed. See [A size limit](#a-size-limit) |

`editMetadata` either returns a complete file or rejects; the input is never modified. `readMetadata` does not reject for damaged metadata, it returns the fields it could read.
