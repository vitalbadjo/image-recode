// Remove build folders before a build: `node scripts/clean.mjs dist .build`.
// Only folders inside the current package, by name.
import { rmSync } from 'node:fs';

for (const name of process.argv.slice(2)) {
  if (!/^\.?[\w-]+$/.test(name)) throw new Error(`not a folder name: ${name}`);
  rmSync(name, { recursive: true, force: true });
}
