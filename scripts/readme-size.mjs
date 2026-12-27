// Fail when a README is too long for npm. The registry keeps only the first
// 64 KB of it, and the page of image-recode 0.3.1, whose README had 74 KB,
// showed none at all. Details belong in docs/, with full links from the README.
//   node scripts/readme-size.mjs README.md

import { statSync } from 'node:fs';

const LIMIT = 60 * 1024;

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: node readme-size.mjs <README.md> …');
  process.exit(2);
}
for (const file of files) {
  const { size } = statSync(file);
  console.log(`readme   ${(size / 1024).toFixed(2)} KB (limit ${LIMIT / 1024} KB)`);
  if (size > LIMIT) {
    console.error(`${file} is too long for the npm page: move the details to docs/`);
    process.exitCode = 1;
  }
}
