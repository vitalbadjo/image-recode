# Consumer builds

Minimal apps in plain JavaScript that install this package from a tarball, to
check that the lazy encoder and its worker survive real bundlers, and that the
package also works with no bundler at all (`plain`: a page with
`<script type="module">` and an import map).

```sh
npm run consumers                        # pack, install, build
node scripts/serve.mjs                   # then open:
#   http://localhost:4173/test/consumers/vite/dist/index.html
#   http://localhost:4173/test/consumers/webpack/index.html
#   http://localhost:4173/test/consumers/plain/index.html
PORT=4174 node scripts/serve.mjs test/consumers/next/out   # http://localhost:4174/
```

Each page makes the browser behave like Safari (canvas returns PNG when asked
for WebP), converts a generated image and prints a report. Expected:
`"ok": true, "encoder": "own", "riff": "RIFFWEBP", "workers": 4, "metadata": "ok", "jpeg": "own image/jpeg ffd8 640x400"`,
`"avif": "own image/avif ftypavif 640x400"`
(four conversions, one worker each: two to WebP, one to JPEG, one to AVIF, whose small picture is one band), and
`"heic": "library image/png 64x48"` in Chrome (read through the video decoder),
`"browser image/png 64x48"` in Safari, and
`"gif": "image/webp VP8X 24x16, image/gif 12x8, 2 workers, animation-lost"`
(convertGif from `image-recode/gif`, and convertImage on the same animation), and
`"video": "image/gif 64x48, 5 frames, webcodecs, 1 worker"` (convertVideo from the same entry).
In Safari `"metadata"` is `"unexpected"`, and that is right: its canvas puts an
`eXIf` chunk into the PNG the check starts from, and `metadata: 'keep'` carries it.

The Next app also uses `useConvertImage` from `image-recode/react`: it cancels
one conversion, replaces another, finishes a third and fails on a broken file.
Expected in `document.body.dataset.hook`:
`"outcomes":["nothing","nothing","hook.webp image/webp own"]`, `"sameFunctions":true`,
`"statuses":"idle,converting,done,converting,error"`.
Then `useConvertImages`: three files with a broken one in the middle, and a batch
cancelled after its first file. Expected in `document.body.dataset.batch`:
`"all":["hook.webp own","decode-failed","hook.webp own"]`, `"cancelled":true`, and a
`progress` that ends with `converting 1/3, idle 1/3`.
Last, AVIF through both hooks. Expected in `document.body.dataset.avif`:
`"hook":"hook.avif image/avif own"`, `"batch":["hook.avif own","hook.avif own"]`.

`CSP=1 node scripts/serve.mjs` serves the same files with
`script-src 'self'; worker-src 'self'`, to check a strict Content-Security-Policy.
That policy forbids WebAssembly, so AVIF is written by the JavaScript version of the
encoder (`avif/plain`), with the same report: `"avif": "own image/avif ftypavif 640x400"`.
(The Next export uses inline scripts of its own and needs a nonce-based policy.)

The apps' `node_modules`, lock files and build output are not committed.
