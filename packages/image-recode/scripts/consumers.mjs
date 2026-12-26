// Build the consumer apps in test/consumers against a packed copy of
// this package, the way a real project would install it: `npm run consumers`.
// Then open them in a browser (see test/consumers/README.md).

import { execFileSync } from 'node:child_process';
import { readdirSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const consumers = root + 'test/consumers/';
const run = (cwd, ...args) => execFileSync('npm', args, { cwd, stdio: 'inherit' });

run(root, 'run', 'build');
run(root, 'pack', '--pack-destination', consumers);
const packed = readdirSync(consumers).find((name) => /^image-recode-.*\.tgz$/.test(name));
if (!packed) throw new Error('npm pack produced no tarball');
renameSync(consumers + packed, consumers + 'image-recode.tgz');

// 'plain' has no bundler: a page with <script type="module"> loads the installed files as they are.
for (const app of ['vite', 'webpack', 'next', 'plain']) {
  console.log(`\n=== ${app}`);
  run(consumers + app, 'install', '--no-audit', '--no-fund');
  // The tarball keeps its name and version between runs, and npm then keeps
  // the copy it already unpacked. Naming the file makes it unpack again.
  run(consumers + app, 'install', '--no-audit', '--no-fund', '--no-save', '--force', '../image-recode.tgz');
  if (app !== 'plain') run(consumers + app, 'run', 'build');
}
console.log('\nBuilt. See test/consumers/README.md for the browser check.');
