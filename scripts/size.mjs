// Report the minified + gzipped weight of what a visitor downloads:
//   core     everything `import { convertImage } from 'image-recode'` pulls in
//   encoder  the WebP encoder and its worker, fetched only when the browser
//            cannot write WebP itself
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

let coreBytes = 0;
let encoderBytes = 0;
for (const name of Object.keys(outputs)) {
  const bytes = sizeOf(name.replace(/^out\//, ''));
  const part = core.has(name) ? 'core   ' : 'encoder';
  if (core.has(name)) coreBytes += bytes;
  else encoderBytes += bytes;
  console.log(`${part} ${name.replace(/^out\//, '').padEnd(28)} ${String(bytes).padStart(6)} B gzip`);
}
const kb = (n) => (n / 1024).toFixed(2) + ' KB';
console.log(`\ncore    ${kb(coreBytes)} (budget ${kb(BUDGET.core)})`);
console.log(`encoder ${kb(encoderBytes)} (budget ${kb(BUDGET.encoder)})`);
if (coreBytes > BUDGET.core || encoderBytes > BUDGET.encoder) {
  console.error('size budget exceeded');
  process.exit(1);
}
