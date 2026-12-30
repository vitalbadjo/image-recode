// Report the minified + gzipped weight of what a visitor downloads:
//   core     everything `import { convertImage } from 'image-recode'` pulls in
//   encoder  the WebP encoder and its worker, fetched only when the browser
//            cannot write WebP itself
//   jpeg     the JPEG encoder and its worker, fetched for `to: 'jpeg'`
//   avif     the AVIF encoder, its workers and the WebAssembly module in them,
//            fetched for `to: 'avif'`
//   avifjs   the same encoder as JavaScript (wasm2js), fetched by those workers
//            only where WebAssembly with SIMD cannot run
//   heif     what a file the browser cannot open fetches: the check of what it
//            is, and for HEIC the container reader that feeds the video decoder
//   metadata the EXIF/XMP code, fetched only for metadata: 'keep' modes
//   editing  what readMetadata / editMetadata fetch (shares code with the above)
//   strip    what stripMetadata fetches (shares code with both)
//   resize   the check of how the browser shrinks, and our own filter where it shrinks badly
//   limit    the search of quality and size for `maxBytes`, fetched only with that option
//   react    the image-recode/react entry
//   gif      the image-recode/gif entry: convertGif, its worker and the GIF writer;
//            gifwebp what its worker fetches more for to: 'webp' (VP8L, the
//            container; the VP8 encoder is shared with the WebP encoder above)
// Run `npm run size` (it builds first). Exits with 1 when a budget is exceeded.

import { build, transform } from 'esbuild';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

// The core was 3072 B until it learnt to refuse unknown option names, and 3200 B until `maxBytes`
// (its check, the result's size and quality, the encoding split into steps the search can repeat).
// AVIF: 45 and 50 KB until the tools for screenshots (palettes, copies of blocks, the identity transform, 4:4:4) added 7.9 and 9.3 KB;
// the weights of blocks, the decoder's filters and the exact choice of transforms and of the end of blocks 2.7 and 1.6 KB more.
// 55 KB is the limit.
// GIF: 11 and 3.5 KB until convertVideo joined the entry (its options, 0.3 KB) and the WebP writer learnt frames of changed blocks (0.15 KB).
// Video: 19 KB, of it 4.2 KB the GIF writer shared with convertGif, 6 KB the MP4 index and the readers, 2 KB HDR colours;
// 19.5 KB until the result told where the time went, the <video> reader learnt to start a video on iOS and to stop on abort, and a stalled decoder to end (0.2 KB).
// 19.75 KB until frames compared what is shown with the picture, so that nothing stays behind a thin thing that moved: VP8's rebuilt colours for WebP, the palette's for GIF (0.55 KB).
// 20.5 KB until `onProgress`, counted in the worker, and the result made in the video code instead of the entry, which is convertGif's too (0.25 KB; the entry is 0.08 KB smaller).
// maxBytes: 1.5 KB was the aim; the step back up after too strong a reduction and keeping the search off one side of a bent curve took it to 1.56 KB.
// 1.6 KB until the curve was kept across a change of size, the power per format and measured between sizes, and the step back up aimed at the middle quality (0.3 KB).
// 3320 B until SVG input: the core sends a file typed as SVG past createImageBitmap (a browser that took it there would give
// its own size, too small to enlarge), hands the size asked for to the code that opens what the browser refused, and
// gets warnings back from it (23 B). SVG itself is 2.3 KB, loaded for an SVG only; the check that sends a file there is 0.1 KB.
const BUDGET = { core: 3344, encoder: 15 * 1024, jpeg: 4 * 1024, heif: 5 * 1024, avif: 54 * 1024, avifjs: 55 * 1024, gif: 11.5 * 1024, gifwebp: 3.75 * 1024, video: 20.75 * 1024, limit: 1.9 * 1024, svg: 2.5 * 1024 };

const result = await build({
  entryPoints: ['dist/index.js', 'dist/webp/worker.js', 'dist/jpeg/worker.js', 'dist/resize/worker.js', 'dist/avif/client.js', 'dist/avif/worker.js', 'dist/gif/index.js', 'dist/gif/worker.js', 'dist/video/worker.js'],
  bundle: true,
  splitting: true,
  format: 'esm',
  minify: true,
  target: 'es2022',
  outdir: 'out',
  write: false,
  metafile: true,
});

const gzip = new Map(result.outputFiles.map((f) => [f.path, gzipSync(f.contents, { level: 9 }).length]));
const outputs = result.metafile.outputs;
const sizeOf = (name) => {
  for (const [path, bytes] of gzip) if (path.endsWith('/' + name)) return bytes;
  throw new Error(`no output ${name}`);
};

// Files reachable from the entry through static imports form the core.
const core = new Set();
const visit = (name) => {
  if (core.has(name)) return;
  core.add(name);
  for (const imp of outputs[name].imports) if (imp.kind === 'import-statement') visit(imp.path);
};
visit('out/index.js');

// The HEIF container reader is shared with edit-metadata and built into dist/metadata, but it is part of the HEIC decoder.
const sharedHeif = /\/metadata\/image\/heif-[a-z]+\.js$/;
const total = { core: 0, encoder: 0, jpeg: 0, avif: 0, avifjs: 0, heif: 0, svg: 0, metadata: 0, resize: 0, gif: 0, video: 0, limit: 0 };
for (const [name, output] of Object.entries(outputs)) {
  const bytes = sizeOf(name.replace(/^out\//, ''));
  // A chunk that only re-exports a lazily imported file of the video code has no inputs of its own: it goes with that file.
  const inputs = [...Object.keys(output.inputs), ...(output.entryPoint?.includes('/video/') ? [output.entryPoint] : [])];
  const part = core.has(name) ? 'core' : inputs.some((file) => file.includes('/svg/')) ? 'svg' : inputs.some((file) => file.includes('/limit/')) ? 'limit' : inputs.some((file) => file.includes('/jpeg/')) ? 'jpeg' : inputs.some((file) => file.endsWith('/avif/plain.js')) ? 'avifjs' : inputs.some((file) => file.includes('/avif/')) ? 'avif' : inputs.some((file) => file.includes('/heif/') || sharedHeif.test(file)) && !inputs.some((file) => file.includes('/metadata/') && !sharedHeif.test(file)) ? 'heif' : inputs.some((file) => file.includes('/metadata/')) ? 'metadata' : inputs.some((file) => file.includes('/resize/')) || name.includes('lanczos') ? 'resize' : inputs.some((file) => file.includes('/gif/')) ? 'gif' : inputs.some((file) => file.includes('/video/')) ? 'video' : 'encoder';
  total[part] += bytes;
  console.log(`${part.padEnd(8)} ${name.replace(/^out\//, '').padEnd(28)} ${String(bytes).padStart(6)} B gzip`);
}
// What one lazy entry downloads: its chunk plus the chunks it imports, minus the core.
const download = (source) => {
  const seen = new Set();
  const walk = (name) => {
    if (seen.has(name) || core.has(name)) return;
    seen.add(name);
    for (const imp of outputs[name].imports) if (imp.kind === 'import-statement') walk(imp.path);
  };
  for (const [name, output] of Object.entries(outputs)) if (output.entryPoint === source) walk(name);
  if (!seen.size) throw new Error(`no lazy chunk for ${source}`);
  return [...seen].reduce((sum, name) => sum + sizeOf(name.replace(/^out\//, '')), 0);
};
const kb = (n) => (n / 1024).toFixed(2) + ' KB';
console.log(`\ncore     ${kb(total.core)} (budget ${kb(BUDGET.core)})`);
console.log(`encoder  ${kb(total.encoder)} (budget ${kb(BUDGET.encoder)})`);
console.log(`jpeg     ${kb(total.jpeg)} (budget ${kb(BUDGET.jpeg)})`);
console.log(`avif     ${kb(total.avif)} (budget ${kb(BUDGET.avif)}); ${kb(download('dist/avif/client.js') + download('dist/avif/worker.js'))} downloaded for one picture, the worker included`);
console.log(`avifjs   ${kb(total.avifjs)} (budget ${kb(BUDGET.avifjs)}), only where WebAssembly with SIMD cannot run`);
console.log(`heif     ${kb(total.heif)} (budget ${kb(BUDGET.heif)}); ${kb(download('dist/heif/open.js'))} of it for any file the browser cannot open`);
console.log(`svg      ${kb(total.svg)} (budget ${kb(BUDGET.svg)}) for an SVG input, on top of the check of a file the browser cannot open`);
console.log(`resize   ${kb(download('dist/resize/probe.js'))} for the check of the browser, on the first strong reduction; ${kb(download('dist/resize/client.js') + download('dist/resize/worker.js'))} more where the browser shrinks badly`);
console.log(`limit    ${kb(total.limit)} (budget ${kb(BUDGET.limit)}) for maxBytes`);
console.log(`metadata ${kb(download('dist/metadata/index.js'))} for 'keep' modes, ${kb(download('dist/metadata/edit.js'))} for editing, ${kb(download('dist/metadata/strip.js'))} for stripMetadata, ${kb(total.metadata)} all together`);
// The GIF entry stands on its own: what it and its worker download, shared chunks included.
const closure = (names) => {
  const seen = new Set();
  const walk = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const imp of outputs[name].imports) if (imp.kind === 'import-statement') walk(imp.path);
  };
  for (const name of names) walk(name);
  return seen;
};
const bytesOf = (set) => [...set].reduce((sum, name) => sum + sizeOf(name.replace(/^out\//, '')), 0);
const entryChunk = (source) => Object.keys(outputs).find((name) => outputs[name].entryPoint === source);
const gifSet = closure([entryChunk('dist/gif/index.js'), entryChunk('dist/gif/worker.js')]);
const animChunk = Object.keys(outputs).find((name) => Object.keys(outputs[name].inputs).some((file) => file.endsWith('/gif/anim.js')));
const webpSet = new Set([...closure([animChunk])].filter((name) => !gifSet.has(name)));
const vp8 = [...webpSet].filter((name) => Object.keys(outputs[name].inputs).some((file) => file.endsWith('/webp/vp8.js')));
const gifBytes = bytesOf(gifSet);
const gifWebpBytes = bytesOf(webpSet) - bytesOf(new Set(vp8));
console.log(`gif      ${kb(gifBytes)} (budget ${kb(BUDGET.gif)}) for convertGif to GIF, the worker included; to WebP ${kb(gifWebpBytes)} more (budget ${kb(BUDGET.gifwebp)}) and the VP8 encoder (${kb(bytesOf(new Set(vp8)))}, shared with the WebP encoder)`);
// convertVideo: the reader and its worker (MP4 index, frames, colours, palette, GIF writer), past the entry it shares with convertGif.
const entryOnly = new Set([entryChunk('dist/gif/index.js')]);
const runChunk = Object.keys(outputs).find((name) => Object.keys(outputs[name].inputs).some((file) => file.endsWith('/video/run.js')));
const videoSet = new Set([...closure([runChunk, entryChunk('dist/video/worker.js')])].filter((name) => !entryOnly.has(name)));
const videoWebp = new Set([...webpSet].filter((name) => !videoSet.has(name) && !vp8.includes(name)));
const videoBytes = bytesOf(videoSet);
const pixelsChunk = Object.keys(outputs).find((name) => Object.keys(outputs[name].inputs).some((file) => file.endsWith('/video/pixels.js')));
console.log(`video    ${kb(videoBytes)} (budget ${kb(BUDGET.video)}) for convertVideo to GIF past the entry, the worker included; to WebP ${kb(bytesOf(videoWebp))} more and the VP8 encoder; of it ${kb(bytesOf(new Set([pixelsChunk])))} for pictures from frames, loaded on the page too where a frame cannot go to the worker`);
// The React entry on top of the core; React itself belongs to the app.
let hook = 0;
for (const file of ['dist/react.js', 'dist/conversion.js']) {
  const { code } = await transform(readFileSync(file, 'utf8'), { minify: true, target: 'es2022' });
  hook += gzipSync(code, { level: 9 }).length;
}
console.log(`react    ${kb(hook)} for both hooks, on top of the core`);
const coreBytes = total.core;
const encoderBytes = total.encoder;
if (coreBytes > BUDGET.core || encoderBytes > BUDGET.encoder || total.jpeg > BUDGET.jpeg || total.heif > BUDGET.heif || total.avif > BUDGET.avif || total.avifjs > BUDGET.avifjs || gifBytes > BUDGET.gif || gifWebpBytes > BUDGET.gifwebp || videoBytes > BUDGET.video || total.limit > BUDGET.limit || total.svg > BUDGET.svg) {
  console.error('size budget exceeded');
  process.exit(1);
}
