// Report the minified + gzipped weight of what an application ships when it
// imports from 'edit-metadata/image' or 'edit-metadata/pdf': everything, and each function alone
// (a bundler leaves out what is not imported). Run `npm run size`; it builds first.

import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));

async function weigh(names, entry = 'image') {
  const result = await build({
    stdin: { contents: `export { ${names.join(', ')} } from './dist/${entry}/index.js';`, resolveDir: root },
    bundle: true,
    format: 'esm',
    minify: true,
    target: 'es2022',
    write: false,
  });
  return gzipSync(result.outputFiles[0].contents, { level: 9 }).length;
}

const kb = (n) => (n / 1024).toFixed(2) + ' KB';
const all = ['readMetadata', 'editMetadata', 'stripMetadata', 'inspectMetadata', 'listMetadata', 'MetadataError'];
console.log(`image    ${kb(await weigh(all))} for everything`);
for (const name of all.slice(0, 5)) console.log(`         ${kb(await weigh([name]))} for ${name} alone`);
console.log(`pdf      ${kb(await weigh(all, 'pdf'))} for everything`);
for (const name of all.slice(0, 5)) console.log(`         ${kb(await weigh([name], 'pdf'))} for ${name} alone`);
