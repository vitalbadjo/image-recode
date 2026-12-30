# Measurements

File sizes, speed and quality, with the way each was measured. The main figures are in the [README](https://github.com/vitalbadjo/image-recode/blob/main/README.md#measurements).

Everything here was measured on this code, on an Apple M4 with Node 24.

**Download size**, minified and gzipped (`npm run size`):

| Part | When it loads | Size |
| --- | --- | --- |
| Core | Always | 3.07 KB |
| WebP encoder and worker | Only when the browser cannot write WebP | 13.12 KB |
| JPEG encoder and worker | Only for `to: 'jpeg'` | 3.76 KB |
| AVIF encoder, its WebAssembly module and worker | Only for `to: 'avif'` | 53.35 KB |
| AVIF encoder as JavaScript | Only for `to: 'avif'` where WebAssembly with SIMD cannot run | 54.93 KB |
| Reading HEIC and the metadata of AVIF and HEIC | Only for a file the browser cannot open (0.59 KB), the rest only for HEIC and for metadata from AVIF and HEIC | 4.27 KB |
| SVG input | Only for an SVG, after the check of a file the browser cannot open (0.70 KB with it) | 2.32 KB |
| Check of how the browser shrinks | On the first reduction to less than half the size | 0.48 KB |
| Own filter for shrinking, and its worker | Only where that check finds skipped pixels | 1.83 KB |
| React hooks | Only if you import `image-recode/react` | 1.00 KB |
| Metadata | Only for `metadata: 'keep'` and `'keep-with-gps'`; reading it from AVIF and HEIC is part of the row above | 4.54 KB |
| Metadata editing | Only for `readMetadata`, `editMetadata` and the `editMetadata` option | 12.04 KB |
| Removing metadata | Only for `stripMetadata` | 7.44 KB |

The three metadata rows share code: a page that uses all of them downloads 16.04 KB.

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

## AVIF against libaom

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

## AVIF: photos and screenshots after editing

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

## AVIF: pages with photos in them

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

## AVIF on open photos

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

## The quality scale of AVIF

`quality` of AVIF follows the same scale as WebP and JPEG here (see [Options](https://github.com/vitalbadjo/image-recode/blob/main/docs/usage.md#options)): on the 27 open pictures above, this library's WebP and AVIF at the same number have SSIMs a median 0.001 to 0.003 apart (quality 50 to 90). jSquash and libaom use a scale of their own, so the same number does not mean the same thing. At jSquash's 60 its file was 1.7 times the size of this library's at 60, with SSIM 0.970 against 0.944; at 70 to 90 about twice the size, with higher SSIM too. The qualities that give the same SSIM, median of the 27 pictures and the range:

| jSquash (libaom) | 35 | 40 | 45 | 50 | 55 | 60 | 65 | 70 | 75 | 80 | 85 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| This library | 44 (42–46) | 48 (47–50) | 57 (54–61) | 69 (67–72) | 79 (77–80) | 82 (82–83) | 85 (84–87) | 88 (87–90) | 90 (89–92) | 92 (91–94) | 95 (94–95) |

To compare files with libaom, compare them at equal SSIM or PSNR, not at equal numbers.

## AVIF on an iPhone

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
