# Consumer builds

Three minimal apps that install this package from a tarball and bundle it, to
check that the lazy encoder and its worker survive real bundlers.

```sh
npm run consumers                        # pack, install, build all three
node scripts/serve.mjs                   # then open:
#   http://localhost:4173/test/consumers/vite/dist/index.html
#   http://localhost:4173/test/consumers/webpack/index.html
PORT=4174 node scripts/serve.mjs test/consumers/next/out   # http://localhost:4174/
```

Each page makes the browser behave like Safari (canvas returns PNG when asked
for WebP), converts a generated image and prints a report. Expected:
`"ok": true, "encoder": "own", "riff": "RIFFWEBP", "workers": 2, "metadata": "ok"`
(two conversions, one worker each).

`CSP=1 node scripts/serve.mjs` serves the same files with
`script-src 'self'; worker-src 'self'`, to check a strict Content-Security-Policy.
(The Next export uses inline scripts of its own and needs a nonce-based policy.)

The apps' `node_modules`, lock files and build output are not committed.
