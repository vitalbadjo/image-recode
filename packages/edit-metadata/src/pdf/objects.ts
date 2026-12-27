// PDF objects (ISO 32000-2, section 7.3): reading them from bytes and
// writing them back. Numbers keep the text they were written with, so a
// value that is copied comes out exactly as it went in.

import { MetadataError, damaged } from './errors.ts';

export class Name {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}

export class Str {
  readonly bytes: Uint8Array;
  readonly hex: boolean;
  constructor(bytes: Uint8Array, hex = false) {
    this.bytes = bytes;
    this.hex = hex;
  }
}

export class Num {
  readonly value: number;
  /** As written in the file. */
  readonly text: string;
  constructor(value: number, text = String(value)) {
    this.value = value;
    this.text = text;
  }
}

export class Ref {
  readonly num: number;
  readonly gen: number;
  constructor(num: number, gen: number) {
    this.num = num;
    this.gen = gen;
  }
}

/** A dictionary: keys without the slash, in the order they were read. */
export type Dict = Map<string, Value>;

export class Stream {
  dict: Dict;
  /** The encoded bytes, as stored. */
  data: Uint8Array;
  constructor(dict: Dict, data: Uint8Array) {
    this.dict = dict;
    this.data = data;
  }
}

/** A keyword the parser does not give a meaning to, such as an operator in a content stream. */
export class Word {
  readonly word: string;
  constructor(word: string) {
    this.word = word;
  }
}

export type Value = null | boolean | Num | Name | Str | Ref | Value[] | Dict | Stream;

export const isDict = (value: unknown): value is Dict => value instanceof Map;
export const nameOf = (value: unknown): string | undefined => (value instanceof Name ? value.name : undefined);
export const numberOf = (value: unknown): number | undefined => (value instanceof Num ? value.value : undefined);

/** How deep arrays and dictionaries may nest; a hostile file nests without end. */
export const DEPTH_MAX = 100;

const WHITE = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WHITE[c] = 1;
const DELIMITER = new Uint8Array(256);
for (const c of '()<>[]{}/%') DELIMITER[c.charCodeAt(0)] = 1;

const latin1 = (bytes: Uint8Array, from: number, to: number): string => {
  let text = '';
  if (to - from < 64) {
    for (let at = from; at < to; at++) text += String.fromCharCode(bytes[at]);
    return text;
  }
  for (let at = from; at < to; at += 8192) text += String.fromCharCode(...bytes.subarray(at, Math.min(to, at + 8192)));
  return text;
};

export class Parser {
  bytes: Uint8Array;
  at: number;
  end: number;
  constructor(bytes: Uint8Array, at = 0, end = bytes.length) {
    this.bytes = bytes;
    this.at = at;
    this.end = end;
  }

  /** Skip white space and comments. */
  skip(): void {
    const b = this.bytes;
    while (this.at < this.end) {
      const c = b[this.at];
      if (WHITE[c]) this.at++;
      else if (c === 0x25) {
        while (this.at < this.end && b[this.at] !== 10 && b[this.at] !== 13) this.at++;
      } else break;
    }
  }

  /** A run of regular characters: a number, a keyword. */
  word(): string {
    const from = this.at;
    while (this.at < this.end && !WHITE[this.bytes[this.at]] && !DELIMITER[this.bytes[this.at]]) this.at++;
    return latin1(this.bytes, from, this.at);
  }

  /** Whether the next word is `text`, without reading it. */
  peekWord(text: string): boolean {
    this.skip();
    const at = this.at;
    const found = this.word() === text;
    this.at = at;
    return found;
  }

  /**
   * The next value. `n g R` becomes a reference. A dictionary followed by
   * `stream` is read as a stream only by the caller, which knows its length.
   */
  value(depth = 0): Value | Word {
    if (depth > DEPTH_MAX) throw new MetadataError('too-large', 'This PDF nests arrays or dictionaries too deeply.');
    this.skip();
    if (this.at >= this.end) throw damaged('ends in the middle of an object');
    const b = this.bytes;
    const c = b[this.at];
    if (c === 0x2f) return this.name();
    if (c === 0x28) return this.literal();
    if (c === 0x3c) {
      if (b[this.at + 1] === 0x3c) return this.dict(depth);
      return this.hexString();
    }
    if (c === 0x5b) {
      this.at++;
      const list: Value[] = [];
      for (;;) {
        this.skip();
        if (this.at >= this.end) throw damaged('ends in the middle of an array');
        if (b[this.at] === 0x5d) {
          this.at++;
          return list;
        }
        const item = this.value(depth + 1);
        if (item instanceof Word) throw damaged(`has "${item.word}" inside an array`);
        list.push(item);
      }
    }
    if (DELIMITER[c]) {
      this.at++;
      return new Word(String.fromCharCode(c));
    }
    const word = this.word();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      const value = Number(word);
      // An integer may be the start of a reference: n g R.
      if (/^\d+$/.test(word)) {
        const back = this.at;
        this.skip();
        const gen = this.word();
        if (/^\d+$/.test(gen)) {
          this.skip();
          if (this.word() === 'R' && (this.at >= this.end || WHITE[b[this.at]] || DELIMITER[b[this.at]])) return new Ref(value, Number(gen));
        }
        this.at = back;
      }
      return new Num(value, word);
    }
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    if (!word) {
      this.at++;
      throw damaged('has a byte that starts no object');
    }
    return new Word(word);
  }

  name(): Name {
    this.at++;
    const from = this.at;
    while (this.at < this.end && !WHITE[this.bytes[this.at]] && !DELIMITER[this.bytes[this.at]]) this.at++;
    const raw = latin1(this.bytes, from, this.at);
    return new Name(raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
  }

  literal(): Str {
    const b = this.bytes;
    this.at++;
    const out: number[] = [];
    let depth = 1;
    while (this.at < this.end) {
      let c = b[this.at++];
      if (c === 0x5c) {
        c = b[this.at++];
        const escape: Record<number, number> = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12 };
        if (c in escape) out.push(escape[c]);
        else if (c >= 0x30 && c <= 0x37) {
          let code = c - 0x30;
          for (let i = 0; i < 2 && b[this.at] >= 0x30 && b[this.at] <= 0x37; i++) code = code * 8 + (b[this.at++] - 0x30);
          out.push(code & 255);
        } else if (c === 13) {
          if (b[this.at] === 10) this.at++;
        } else if (c !== 10) out.push(c);
        continue;
      }
      if (c === 0x28) depth++;
      if (c === 0x29 && --depth === 0) return new Str(Uint8Array.from(out));
      out.push(c);
    }
    throw damaged('ends in the middle of a string');
  }

  hexString(): Str {
    this.at++;
    const close = this.bytes.indexOf(0x3e, this.at);
    if (close < 0 || close > this.end) throw damaged('ends in the middle of a string');
    const digits = latin1(this.bytes, this.at, close).replace(/[^0-9a-fA-F]/g, '');
    this.at = close + 1;
    const out = new Uint8Array(Math.ceil(digits.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = parseInt((digits.slice(2 * i, 2 * i + 2) + '0').slice(0, 2), 16);
    return new Str(out, true);
  }

  dict(depth: number): Dict {
    this.at += 2;
    const dict: Dict = new Map();
    for (;;) {
      this.skip();
      if (this.at >= this.end) throw damaged('ends in the middle of a dictionary');
      if (this.bytes[this.at] === 0x3e && this.bytes[this.at + 1] === 0x3e) {
        this.at += 2;
        return dict;
      }
      const key = this.value(depth + 1);
      if (!(key instanceof Name)) throw damaged('has a dictionary key that is not a name');
      const value = this.value(depth + 1);
      if (value instanceof Word) throw damaged(`has "${value.word}" as a dictionary value`);
      dict.set(key.name, value);
    }
  }
}

// ---- writing ---------------------------------------------------------------

const encoder = new TextEncoder();
export const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0) & 255);

/** Characters a name writes as #xx. */
const nameText = (name: string): string =>
  name.replace(/[^\x21-\x7e]|[#()<>[\]{}/%]/g, (c) => '#' + c.charCodeAt(0).toString(16).padStart(2, '0'));

const stringText = (str: Str): string => {
  if (str.hex) return '<' + Array.from(str.bytes, (b) => b.toString(16).padStart(2, '0')).join('') + '>';
  let text = '(';
  for (const b of str.bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) text += '\\' + String.fromCharCode(b);
    else if (b < 0x20 || b > 0x7e) text += '\\' + b.toString(8).padStart(3, '0');
    else text += String.fromCharCode(b);
  }
  return text + ')';
};

/** A number as PDF writes it: never in exponent form. */
export const numberText = (n: number): string => {
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
};

/** The value as text; streams are written by `writeObject`. */
export function valueText(value: Value | Word): string {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (value instanceof Num) return value.text;
  if (value instanceof Name) return '/' + nameText(value.name);
  if (value instanceof Str) return stringText(value);
  if (value instanceof Ref) return `${value.num} ${value.gen} R`;
  if (value instanceof Word) return value.word;
  if (value instanceof Stream) throw new Error('a stream inside a value');
  if (Array.isArray(value)) return '[' + value.map(valueText).join(' ') + ']';
  let text = '<<';
  for (const [key, item] of value) text += '/' + nameText(key) + ' ' + valueText(item);
  return text + '>>';
}

/** `n g obj … endobj` with a newline after it. */
export function writeObject(num: number, gen: number, value: Value): Uint8Array[] {
  if (value instanceof Stream) {
    const dict = new Map(value.dict);
    dict.set('Length', new Num(value.data.length));
    return [ascii(`${num} ${gen} obj\n${valueText(dict)}\nstream\n`), value.data, ascii('\nendstream\nendobj\n')];
  }
  return [encoder.encode(`${num} ${gen} obj\n`), ascii(valueText(value)), ascii('\nendobj\n')];
}
