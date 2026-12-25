// Report the minified + gzipped weight of what a visitor downloads:
//   core     everything `import { convertImage } from 'image-recode'` pulls in
//   encoder  the WebP encoder and its worker, fetched only when the browser
//            cannot write WebP itself
//   metadata the EXIF/XMP code, fetched only for metadata: 'keep' modes
//   editing  what readMetadata / editMetadata fetch (shares code with the above)
//   strip    what stripMetadata fetches (shares code with both)
// Run `npm run size` (it builds first). Exits with 1 when a budget is exceeded.

import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';

const BUDGET = { core: 3 * 1024, encoder: 15 * 1024 };

const result = await build({
  entryPoints: ['dist/index.js', 'dist/webp/worker.js'],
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

const total = { core: 0, encoder: 0, metadata: 0 };
for (const [name, output] of Object.entries(outputs)) {
  const bytes = sizeOf(name.replace(/^out\//, ''));
  const inputs = Object.keys(output.inputs);
  const part = core.has(name) ? 'core' : inputs.some((file) => file.includes('/metadata/')) ? 'metadata' : 'encoder';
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
console.log(`metadata ${kb(download('dist/metadata/index.js'))} for 'keep' modes, ${kb(download('dist/metadata/edit.js'))} for editing, ${kb(download('dist/metadata/strip.js'))} for stripMetadata, ${kb(total.metadata)} all together`);
const coreBytes = total.core;
const encoderBytes = total.encoder;
if (coreBytes > BUDGET.core || encoderBytes > BUDGET.encoder) {
  console.error('size budget exceeded');
  process.exit(1);
}
