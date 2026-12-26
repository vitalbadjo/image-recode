// Second half of `npm run build`. The metadata code is shared with the
// edit-metadata package and is compiled together with this one, so that the
// published package carries it and depends on nothing. The compiler writes
// both source trees to .build; this script lays them out as dist:
//   .build/image-recode/src/**   ->  dist/**
//   .build/edit-metadata/src/**  ->  dist/metadata/**
// and points the imports that crossed between the two at the new places.

import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const built = join(root, '.build');
const dist = join(root, 'dist');
const shared = join(dist, 'metadata');

const files = (folder) =>
  readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

rmSync(dist, { recursive: true, force: true });
cpSync(join(built, 'image-recode', 'src'), dist, { recursive: true });
const own = files(dist);
const from = join(built, 'edit-metadata', 'src');
for (const file of files(from)) {
  const to = join(shared, relative(from, file));
  if (existsSync(to)) throw new Error(`both packages have ${relative(dist, to)}`);
  cpSync(file, to);
}

// '../../../edit-metadata/src/image/tiff.js' in dist/metadata/edit.js becomes './image/tiff.js'.
// Declarations keep the '.ts' of the source in their imports, as they did before; the file there is '.d.ts'.
const crossing = /(['"])(?:\.\.\/)+edit-metadata\/src\/([^'"]+)\1/g;
for (const file of own) {
  const text = readFileSync(file, 'utf8');
  const fixed = text.replace(crossing, (_, quote, rest) => {
    const target = join(shared, rest);
    if (!existsSync(target) && !existsSync(target.replace(/\.[jt]s$/, '.d.ts'))) throw new Error(`${relative(dist, file)} imports ${rest}, which was not built`);
    const path = relative(dirname(file), target).split(sep).join('/');
    return quote + (path.startsWith('.') ? path : `./${path}`) + quote;
  });
  if (fixed !== text) writeFileSync(file, fixed);
}

// A file of this package that only passes on a shared one (`export * from`)
// is code the core loads at once, and the core may not reach into the lazy
// part. So the two change places: the code goes where the core expects it,
// and the shared path passes it on to the lazy part.
const passesOn = /^(?:\s*\/\/[^\n]*\n)*\s*export \* from '(\.[^']+)';\s*$/;
for (const file of own) {
  const found = passesOn.exec(readFileSync(file, 'utf8'));
  if (!found) continue;
  const declaration = file.endsWith('.d.ts');
  const target = join(dirname(file), declaration ? found[1].replace(/\.[jt]s$/, '.d.ts') : found[1]);
  if (!target.startsWith(shared + sep)) continue;
  const code = readFileSync(target, 'utf8');
  if (/\bfrom\s*['"]|\bimport\s*[('"]/.test(code)) throw new Error(`${relative(dist, target)} has imports of its own and cannot change places`);
  writeFileSync(file, code);
  const back = relative(dirname(target), file).split(sep).join('/');
  writeFileSync(target, `export * from '${declaration ? back.replace(/\.d\.ts$/, found[1].slice(-3)) : back}';\n`);
}

// Nothing in the package may point outside it.
for (const file of files(dist)) {
  const text = readFileSync(file, 'utf8');
  const outside = /(?:from\s*|import\s*\(?\s*)(['"])((?:\.\.\/)+[^'"]*)\1/g;
  for (const [, , path] of text.matchAll(outside)) {
    if (!join(dirname(file), path).startsWith(dist + sep)) throw new Error(`${relative(dist, file)} imports ${path}, outside the package`);
  }
  if (file.endsWith('.d.ts') && text.includes('edit-metadata')) throw new Error(`${relative(dist, file)} names the other package`);
}
rmSync(built, { recursive: true, force: true });
