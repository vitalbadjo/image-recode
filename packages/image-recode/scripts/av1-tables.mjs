// Takes the tables the AVIF encoder needs out of the AV1 specification and
// writes them as C: src/avif/c/tables.h. The specification is read from its
// Markdown source (https://github.com/AOMediaCodec/av1-spec), so no number is
// typed in by hand.
//
//   git clone --depth 1 https://github.com/AOMediaCodec/av1-spec.git /some/folder
//   node scripts/av1-tables.mjs /some/folder

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const spec = process.argv[2];
if (!spec) {
  console.error('usage: node scripts/av1-tables.mjs <folder of the av1-spec repository>');
  process.exit(1);
}

/**
 * The tables, with the C type each one gets. `take` keeps only the first
 * entries along the leading dimensions, where the encoder never reaches the
 * rest: 8 bits (the first quantizer table), transforms up to 32x32 (the
 * first four sizes), two-dimensional transforms (the first class).
 */
const WANTED = {
  Default_Intra_Frame_Y_Mode_Cdf: { type: 'uint16_t' },
  Default_Uv_Mode_Cfl_Allowed_Cdf: { type: 'uint16_t' },
  Default_Angle_Delta_Cdf: { type: 'uint16_t' },
  Default_Cfl_Sign_Cdf: { type: 'uint16_t' },
  Default_Cfl_Alpha_Cdf: { type: 'uint16_t' },
  Default_Partition_W8_Cdf: { type: 'uint16_t' },
  Default_Partition_W16_Cdf: { type: 'uint16_t' },
  Default_Partition_W32_Cdf: { type: 'uint16_t' },
  Default_Partition_W64_Cdf: { type: 'uint16_t' },
  Default_Skip_Cdf: { type: 'uint16_t' },
  Default_Intra_Tx_Type_Set2_Cdf: { type: 'uint16_t' },
  Default_Txb_Skip_Cdf: { type: 'uint16_t', take: [4, 4] },
  Default_Eob_Pt_16_Cdf: { type: 'uint16_t' },
  Default_Eob_Pt_64_Cdf: { type: 'uint16_t' },
  Default_Eob_Pt_256_Cdf: { type: 'uint16_t' },
  Default_Eob_Pt_1024_Cdf: { type: 'uint16_t' },
  Default_Eob_Extra_Cdf: { type: 'uint16_t', take: [4, 4] },
  Default_Dc_Sign_Cdf: { type: 'uint16_t' },
  Default_Coeff_Base_Eob_Cdf: { type: 'uint16_t', take: [4, 4] },
  Default_Coeff_Base_Cdf: { type: 'uint16_t', take: [4, 4] },
  Default_Coeff_Br_Cdf: { type: 'uint16_t', take: [4, 4] },
  Default_Scan_4x4: { type: 'uint16_t' },
  Default_Scan_8x8: { type: 'uint16_t' },
  Default_Scan_16x16: { type: 'uint16_t' },
  Default_Scan_32x32: { type: 'uint16_t' },
  Dc_Qlookup: { type: 'int16_t', take: [1] },
  Ac_Qlookup: { type: 'int16_t', take: [1] },
  Coeff_Base_Ctx_Offset: { type: 'uint8_t', take: [4] },
  Sig_Ref_Diff_Offset: { type: 'int8_t', take: [1] },
  Mag_Ref_Offset_With_Tx_Class: { type: 'int8_t', take: [1] },
  Cos128_Lookup: { type: 'int16_t' },
  Mode_To_Angle: { type: 'uint8_t' },
  Dr_Intra_Derivative: { type: 'int16_t' },
  Sm_Weights_Tx_4x4: { type: 'uint8_t' },
  Sm_Weights_Tx_8x8: { type: 'uint8_t' },
  Sm_Weights_Tx_16x16: { type: 'uint8_t' },
  Sm_Weights_Tx_32x32: { type: 'uint8_t' },
  Default_Palette_Y_Mode_Cdf: { type: 'uint16_t' },
  Default_Palette_Uv_Mode_Cdf: { type: 'uint16_t' },
  Default_Palette_Y_Size_Cdf: { type: 'uint16_t' },
  Default_Palette_Uv_Size_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_2_Y_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_2_Uv_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_3_Y_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_3_Uv_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_4_Y_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_4_Uv_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_5_Y_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_5_Uv_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_6_Y_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_6_Uv_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_7_Y_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_7_Uv_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_8_Y_Color_Cdf: { type: 'uint16_t' },
  Default_Palette_Size_8_Uv_Color_Cdf: { type: 'uint16_t' },
  Default_Intrabc_Cdf: { type: 'uint16_t' },
  Default_Mv_Joint_Cdf: { type: 'uint16_t' },
  Default_Mv_Sign_Cdf: { type: 'uint16_t' },
  Default_Mv_Class_Cdf: { type: 'uint16_t' },
  Default_Mv_Class0_Bit_Cdf: { type: 'uint16_t' },
  Default_Mv_Bit_Cdf: { type: 'uint16_t' },
  Default_Inter_Tx_Type_Set3_Cdf: { type: 'uint16_t' },
  Palette_Color_Context: { type: 'int8_t' },
  Palette_Color_Hash_Multipliers: { type: 'uint8_t' },
};

const files = readdirSync(spec).filter((name) => name.endsWith('.md'));
const text = files.map((name) => readFileSync(join(spec, name), 'utf8')).join('\n');

// Named constants, from the table in the symbols section: | `NAME` | value | meaning
const constants = {};
for (const [, name, value] of readFileSync(join(spec, '03.symbols.md'), 'utf8').matchAll(/^\|\s*`(\w+)`\s*\|\s*([^|]+?)\s*\|/gm)) {
  constants[name] = value;
}
const evaluate = (expression) => {
  const replaced = expression.replace(/[A-Z_][A-Z0-9_]*/g, (name) => {
    if (!(name in constants)) throw new Error(`unknown constant ${name}`);
    return `(${constants[name]})`;
  });
  if (!/^[\d\s()+*/-]+$/.test(replaced)) throw new Error(`cannot evaluate ${expression}`);
  return Function(`return ${replaced}`)();
};

let out = `// Generated by scripts/av1-tables.mjs from the AV1 specification
// (https://github.com/AOMediaCodec/av1-spec, commit ${execFileSync('git', ['-C', spec, 'log', '-1', '--format=%H %cs']).toString().trim()}).
// Do not edit: run the script again.

#pragma once
#include <stdint.h>
`;
for (const [name, { type, take = [] }] of Object.entries(WANTED)) {
  const start = text.match(new RegExp(`^${name}\\s*((?:\\[[^\\]]+\\])+)\\s*=\\s*\\{`, 'm'));
  if (!start) throw new Error(`table ${name} not found`);
  const dims = [...start[1].matchAll(/\[\s*([^\]]+?)\s*\]/g)].map((m) => evaluate(m[1]));
  // The body runs to the brace that closes the first one.
  let depth = 0;
  let at = start.index + start[0].length - 1;
  const from = at;
  for (; at < text.length; at++) {
    if (text[at] === '{') depth++;
    else if (text[at] === '}' && --depth === 0) break;
  }
  const body = text.slice(from, at + 1).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // Entries are numbers, names of constants, or small sums and products of them (128 * 125).
  const values = body
    .replace(/[{}]/g, ',')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      if (/^-?\d+$/.test(entry)) return Number(entry);
      if (!/^[\w\s()+*/-]+$/.test(entry)) throw new Error(`${name}: unexpected text '${entry}'`);
      return evaluate(entry);
    });
  const count = dims.reduce((a, b) => a * b, 1);
  if (values.length !== count) throw new Error(`${name}: ${values.length} values, expected ${count} (${dims.join('x')})`);
  // Write it nested like the original, so that the dimensions are checked by the compiler too.
  const kept = dims.map((d, level) => Math.min(d, take[level] ?? d));
  const nest = (level, at) => {
    const step = dims.slice(level + 1).reduce((a, b) => a * b, 1);
    if (level === dims.length - 1) return `{ ${values.slice(at, at + kept[level]).join(', ')} }`;
    const parts = [];
    for (let i = 0; i < kept[level]; i++) parts.push(nest(level + 1, at + i * step));
    return `{\n${parts.join(',\n')}\n}`;
  };
  out += `\nstatic const ${type} ${name}${kept.map((d) => `[${d}]`).join('')} = ${nest(0, 0)};\n`;
}
const target = new URL('../src/avif/c/tables.h', import.meta.url);
writeFileSync(target, out);
console.log(`wrote ${Object.keys(WANTED).length} tables to src/avif/c/tables.h`);
