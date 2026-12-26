// What must never be in the JavaScript version of the AVIF encoder
// (src/avif/plain.ts): the helper code and names that wasm2js of Binaryen
// writes around a translation. The published file holds only the translation
// of our C and our own code around it; scripts/build-avif.mjs fails if this
// finds anything, and test/avif/plain.test.ts runs it on the file.
//
//   node scripts/own-code.mjs <file>...   exits with 1 and lists what it found

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TRACES = [
  [/wasm2js/, 'a wasm2js name (helpers such as memory copy and fill, bit counts, traps, temporaries)'],
  [/\bretasmFunc\b|\basmFunc\b/, 'the module function of wasm2js'],
  [/\bbufferView\b|base64DecodeToExistingUint8Array|base64ReverseLookup|\binitActiveSegments\b/, 'the data loader of wasm2js'],
  [/\bHEAP(?:U?8|U?16|U?32|F32|F64)\b/, 'the memory views of wasm2js'],
  [/\bMath_[a-z0-9]+\b/, 'the Math aliases of wasm2js'],
  [/__wasm_/, 'the memory size and growth of wasm2js'],
  [/i64toi32|\bi64_/, '64-bit arithmetic lowered by wasm2js'],
  [/__inlined_func|_ZN\d|compiler_builtins/, 'a library function inlined by wasm2js (64-bit division of Rust compiler-builtins)'],
  [/\blegal(?:import|func)\$/, 'an import or export adapter of wasm2js'],
  [/\bglobal\$\d/, 'a global named by wasm2js'],
  [/@noinline|Closure/, 'a comment of wasm2js'],
  [/[Bb]inaryen|Apache/, 'a mention of Binaryen or its licence'],
];

/** The traces of Binaryen in this text, one line each; empty when there are none. */
export function binaryenTraces(text) {
  const found = [];
  for (const [pattern, what] of TRACES) {
    const match = pattern.exec(text);
    if (match) found.push(`${what}: "${match[0]}" at line ${text.slice(0, match.index).split('\n').length}`);
  }
  return found;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let failed = false;
  for (const file of process.argv.slice(2)) {
    const found = binaryenTraces(readFileSync(file, 'utf8'));
    for (const line of found) console.error(`${file}: ${line}`);
    if (found.length) failed = true;
    else console.log(`${file}: no traces of Binaryen`);
  }
  process.exit(failed ? 1 : 0);
}
