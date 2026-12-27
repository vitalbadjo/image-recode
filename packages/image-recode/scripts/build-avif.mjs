// Builds the AVIF encoder: src/avif/c/*.c → WebAssembly → src/avif/wasm.ts,
// where the module sits as a string, so that it is fetched with the lazy
// chunk that uses it and needs no extra file at run time. The string is the
// module deflated (zlib format) and then written in base64: base64 of the
// plain module costs a fifth more after the server's gzip, which cannot see
// through it; the browser inflates it with DecompressionStream.
//
// The same C is also built without SIMD and translated into JavaScript, for
// src/avif/plain.ts: the fallback for browsers that cannot run WebAssembly
// with SIMD, or whose page forbids WebAssembly. Not a second encoder: the same
// code, the same bytes out. wasm2js (binaryen) translates the functions as a
// tool of the build, like clang: the file keeps none of its code around them,
// and the build fails if any is found there (scripts/own-code.mjs).
//
// Needs LLVM with wasm-ld (Homebrew: brew install llvm lld). The path is set
// here, so neither the system clang nor PATH has to change; LLVM_BIN and
// LLD_BIN override it. wasm-opt and wasm2js come from the binaryen dev dependency.
//
//   npm run build:avif

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { binaryenTraces } from './own-code.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const llvm = process.env.LLVM_BIN ?? '/opt/homebrew/opt/llvm/bin';
const lld = process.env.LLD_BIN ?? '/opt/homebrew/opt/lld/bin';
const wasmOpt = join(root, '../../node_modules/.bin/wasm-opt');
const wasm2js = join(root, '../../node_modules/.bin/wasm2js');
const FEATURES = ['--enable-bulk-memory', '--enable-nontrapping-float-to-int', '--enable-sign-ext', '--enable-mutable-globals'];

/** clang to WebAssembly, then wasm-opt; `simd` adds the SIMD instructions that clang finds for itself. */
function compile(scratch, simd) {
  const raw = join(scratch, `raw-${simd}.wasm`);
  const optimized = join(scratch, `encoder-${simd}.wasm`);
  execFileSync(
    join(llvm, 'clang'),
    [
      '--target=wasm32',
      '-std=c11',
      '-O2',
      // Without SIMD the features are named one by one, so that clang adds none that wasm2js does not know;
      // nor bulk memory, whose memory.copy and memory.fill wasm2js would write as helpers of its own: copies
      // of structs then call our memcpy.
      ...(simd ? ['-msimd128', '-mbulk-memory'] : ['-mcpu=mvp', '-mnontrapping-fptoint', '-msign-ext', '-mmutable-globals']),
      '-ffreestanding',
      '-nostdlib',
      '-fno-builtin',
      '-Wall',
      '-Wextra',
      '-Werror',
      `-fuse-ld=${join(lld, 'wasm-ld')}`,
      '-Wl,--no-entry',
      '-Wl,--strip-all',
      '-Wl,-z,stack-size=262144',
      '-o',
      raw,
      join(root, 'src/avif/c/encoder.c'),
    ],
    { stdio: 'inherit' },
  );
  execFileSync(wasmOpt, ['-O3', ...(simd ? ['--enable-simd'] : []), ...FEATURES, raw, '-o', optimized], { stdio: 'inherit' });
  return optimized;
}

// ---------------------------------------------------------------- the JavaScript version

/** An unsigned or signed LEB128 number at bytes[at], and where the next field starts. */
function leb(bytes, at, signed = false) {
  let value = 0;
  let shift = 0;
  let byte;
  do {
    byte = bytes[at++];
    value |= (byte & 127) << shift;
    shift += 7;
  } while (byte & 128);
  if (signed && shift < 32 && byte & 64) value |= -1 << shift;
  return { value, at };
}

/**
 * What the JavaScript version needs from the module, read from its sections
 * (WebAssembly core specification, 5.5): the memory's first size, the values
 * of its globals, the names of its exports and its data segments. A section
 * this script does not expect (imports, tables, a start function) stops the
 * build, so that nothing the module needs is left out.
 */
function readModule(bytes) {
  const out = { pages: 0, globals: [], exports: [], data: [] };
  const text = new TextDecoder();
  let at = 8;
  while (at < bytes.length) {
    const id = bytes[at];
    const size = leb(bytes, at + 1);
    let p = size.at;
    const end = p + size.value;
    const next = (signed = false) => {
      const n = leb(bytes, p, signed);
      p = n.at;
      return n.value;
    };
    if (id === 5) {
      if (next() !== 1 || bytes[p++] !== 0) throw new Error('one memory without a maximum expected');
      out.pages = next();
    } else if (id === 6) {
      for (let n = next(); n > 0; n--) {
        if (bytes[p] !== 0x7f || bytes[p + 2] !== 0x41) throw new Error('i32 globals with constant values expected');
        p += 3;
        out.globals.push(next(true));
        if (bytes[p++] !== 0x0b) throw new Error('a constant expression expected');
      }
    } else if (id === 7) {
      for (let n = next(); n > 0; n--) {
        const length = next();
        const name = text.decode(bytes.subarray(p, p + length));
        p += length;
        const kind = bytes[p++];
        next();
        if (kind === 0) out.exports.push(name);
        else if (kind !== 2) throw new Error(`export ${name} of kind ${kind} is not expected`);
      }
    } else if (id === 11) {
      for (let n = next(); n > 0; n--) {
        if (bytes[p] !== 0 || bytes[p + 1] !== 0x41) throw new Error('active data segments at constant offsets expected');
        p += 2;
        const offset = next(true);
        if (bytes[p++] !== 0x0b) throw new Error('a constant expression expected');
        const length = next();
        out.data.push([offset, bytes.subarray(p, p + length)]);
        p += length;
      }
    } else if (![0, 1, 3, 10, 12].includes(id)) {
      // 0 custom, 1 types, 3 functions, 10 code, 12 data count: the translated functions stand for these.
      throw new Error(`section ${id} is not expected in the module`);
    }
    at = end;
  }
  return out;
}

/** The names wasm2js gives to the memory views, Math functions and temporaries, and ours. */
const RENAME = [
  [/\bHEAPU8\b/g, 'u8'],
  [/\bHEAPU16\b/g, 'u16'],
  [/\bHEAPU32\b/g, 'u32'],
  [/\bHEAP8\b/g, 'i8'],
  [/\bHEAP16\b/g, 'i16'],
  [/\bHEAP32\b/g, 'i32'],
  [/\bHEAPF32\b/g, 'f32'],
  [/\bHEAPF64\b/g, 'f64'],
  [/\bMath_(imul|fround|clz32|abs|ceil|floor|max|min|sqrt|trunc)\b/g, '$1'],
  [/\b__wasm_memory_size\b/g, 'pages'],
  [/\b__wasm_memory_grow\b/g, 'grow'],
  [/\bwasm2js_i32\$(\d+)/g, 't$1'],
  [/\bglobal\$(\d+)/g, 'global$1'],
];

/**
 * The translated functions out of what wasm2js writes, with our names, and
 * which of them each export is. Checks that its data is the module's, so
 * that the data can be taken from the module.
 */
function translatedFunctions(text, module) {
  const first = text.indexOf('\n function $0(');
  const last = text.indexOf('\n bufferView = HEAPU8;', first);
  if (first < 0 || last < 0) throw new Error('wasm2js wrote its module in a way this script does not know');
  let code = text.slice(first + 1, last).trimEnd();
  for (const [pattern, name] of RENAME) code = code.replace(pattern, name);

  const exports = new Map([...text.slice(text.lastIndexOf('return {')).matchAll(/"(\w+)": (\$\d+)/g)].map((m) => [m[1], m[2]]));
  const names = module.exports.filter((name) => name !== 'memory');
  if (exports.size !== names.length || names.some((name) => !exports.has(name))) throw new Error('wasm2js exports other functions than the module');

  const theirs = [...text.matchAll(/\(bufferView, (\d+), "([A-Za-z0-9+/=]*)"\)/g)].map((m) => [+m[1], Buffer.from(m[2], 'base64')]);
  const image = (segments) => {
    const top = Math.max(...segments.map(([offset, bytes]) => offset + bytes.length));
    const memory = Buffer.alloc(top);
    for (const [offset, bytes] of segments) memory.set(bytes, offset);
    return memory;
  };
  if (!image(theirs).equals(image(module.data))) throw new Error("wasm2js's data is not the module's");
  for (const [i, value] of module.globals.entries()) {
    if (!new RegExp(`var global\\$${i} = ${value};`).test(text)) throw new Error(`global ${i} is not ${value} in wasm2js's module`);
  }
  return { code, exports: [...exports].map(([name, fn]) => [name, fn]) };
}

/** The file: the translated functions inside our own code. */
function jsVersion({ code, exports }, module) {
  const data = module.data.map(([offset, bytes]) => `  [${offset}, '${Buffer.from(bytes).toString('base64')}'],`).join('\n');
  const globals = module.globals.map((value, i) => `  let global${i} = ${value};`).join('\n');
  const math = ['imul', 'fround', 'clz32', 'abs', 'ceil', 'floor', 'max', 'min', 'sqrt', 'trunc'].filter((name) => new RegExp(`\\b${name}\\(`).test(code));
  return `// @ts-nocheck
// The AVIF encoder (src/avif/c) as JavaScript, for browsers that cannot run
// WebAssembly with SIMD, or pages whose policy forbids WebAssembly: the same C
// built without SIMD, so the same bytes come out. Generated by
// scripts/build-avif.mjs. Do not edit: run npm run build:avif.

/** The module's data: where each part starts in memory, and its bytes in base64. */
const DATA = [
${data}
];

/** A new instance of the encoder with memory of its own, like a new instance of the WebAssembly module. */
export function create() {
  let memory = new ArrayBuffer(${module.pages} * 65536);
  // The memory seen as each kind of number the functions read and write; new views when it grows.
  let i8, u8, i16, u16, i32, u32, f32, f64;
  const view = () => {
    i8 = new Int8Array(memory);
    u8 = new Uint8Array(memory);
    i16 = new Int16Array(memory);
    u16 = new Uint16Array(memory);
    i32 = new Int32Array(memory);
    u32 = new Uint32Array(memory);
    f32 = new Float32Array(memory);
    f64 = new Float64Array(memory);
  };
  view();
  for (const [offset, base64] of DATA) {
    const bytes = atob(base64);
    for (let i = 0; i < bytes.length; i++) u8[offset + i] = bytes.charCodeAt(i);
  }
  // The globals of the module (the stack pointer of the C code).
${globals}
  const { ${math.join(', ')} } = Math;

  /** memory.size: the size in pages of 64 KiB. */
  const pages = () => memory.byteLength / 65536;
  /** memory.grow: the size before in pages, or -1 when the memory cannot grow so far. */
  const grow = (more) => {
    const before = pages();
    const after = before + (more >>> 0);
    if (after > 65536) return -1;
    if (after > before) {
      const larger = new ArrayBuffer(after * 65536);
      new Uint8Array(larger).set(u8);
      memory = larger;
      view();
    }
    return before;
  };

${code}

  return {
    memory: {
      get buffer() {
        return memory;
      },
    },
${exports.map(([name, fn]) => `    ${name}: ${fn},`).join('\n')}
  };
}
`;
}

const scratch = mkdtempSync(join(tmpdir(), 'avif-'));
try {
  const optimized = compile(scratch, true);
  const bytes = readFileSync(optimized);
  const packed = deflateSync(bytes, { level: 9 });
  writeFileSync(
    join(root, 'src/avif/wasm.ts'),
    `// Generated by scripts/build-avif.mjs from src/avif/c. Do not edit: run npm run build:avif.\n` +
      `// ${bytes.length} bytes of WebAssembly, deflated to ${packed.length}.\n` +
      `export const WASM = '${packed.toString('base64')}';\n`,
  );
  console.log(`src/avif/wasm.ts: ${bytes.length} bytes of WebAssembly, deflated to ${packed.length}`);

  // The fallback. Of what wasm2js writes only the translated functions are
  // kept, with its names for memory and Math replaced by ours; the code around
  // them (memory, data, its growth, the stack pointer, exports) is written
  // here, from what this script reads in the module itself.
  const plain = compile(scratch, false);
  const js = join(scratch, 'plain.js');
  execFileSync(wasm2js, [plain, '-O3', ...FEATURES, '-o', js], { stdio: 'inherit' });
  const module = readModule(readFileSync(plain));
  const code = jsVersion(translatedFunctions(readFileSync(js, 'utf8'), module), module);
  const traces = binaryenTraces(code);
  if (traces.length) throw new Error(`src/avif/plain.ts would hold code of Binaryen:\n${traces.join('\n')}`);
  if (/\beval\b|new Function|\bFunction\(/.test(code)) throw new Error('the JavaScript version would need eval');
  writeFileSync(join(root, 'src/avif/plain.ts'), code);
  console.log(`src/avif/plain.ts: ${statSync(plain).size} bytes of WebAssembly as ${code.length} bytes of JavaScript`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
