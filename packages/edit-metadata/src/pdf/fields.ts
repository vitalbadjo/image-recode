// The document fields: the Info dictionary of the trailer (ISO 32000-2,
// 14.3.3) and the XMP packet of the catalog (14.3.2), which say the same
// things in two places. Text in Info is PDFDocEncoding or UTF-16 with a byte
// order mark; dates are D:YYYYMMDDHHmmSS+HH'mm'.

import { MetadataError } from './errors.ts';
import { Str } from './objects.ts';
import { prefixes, remove } from '../image/xmp.ts';

export interface PdfMetadataValues {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  /** The program that made the original document. */
  creator?: string;
  /** The program that wrote the PDF. */
  producer?: string;
  /** '2024-05-06T07:08:09+02:00'; the offset or the time may be missing when the file has none. */
  createdAt?: string;
  modifiedAt?: string;
}

/** A value sets a field, null removes it, a missing key leaves it alone. */
export type PdfMetadataEdit = { [K in keyof PdfMetadataValues]?: string | null };

export const FIELDS = ['title', 'author', 'subject', 'keywords', 'creator', 'producer', 'createdAt', 'modifiedAt'] as const;
export type Field = (typeof FIELDS)[number];

/** Info keys of the fields. */
export const INFO: Record<Field, string> = {
  title: 'Title',
  author: 'Author',
  subject: 'Subject',
  keywords: 'Keywords',
  creator: 'Creator',
  producer: 'Producer',
  createdAt: 'CreationDate',
  modifiedAt: 'ModDate',
};

const DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/;
export const isDate = (text: string): boolean => DATE.test(text);
/** Longest text value accepted for a field. */
const TEXT_MAX = 32768;

export function checkPdfEdit(edit: PdfMetadataEdit): PdfMetadataEdit {
  if (!edit || typeof edit !== 'object') throw new MetadataError('invalid-value', 'The edit must be an object.');
  const checked: PdfMetadataEdit = {};
  for (const [key, value] of Object.entries(edit)) {
    if (!(FIELDS as readonly string[]).includes(key)) throw new MetadataError('unsupported-field', `\`${key}\` is not a field of PDF metadata.`);
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') throw new MetadataError('invalid-value', `\`${key}\` must be a string or null.`);
    if (typeof value === 'string' && value.length > TEXT_MAX) throw new MetadataError('invalid-value', `\`${key}\` is longer than ${TEXT_MAX} characters.`);
    if ((key === 'createdAt' || key === 'modifiedAt') && value !== null && !DATE.test(value)) {
      throw new MetadataError('invalid-value', `\`${key}\` must be a date like '2024-05-06T07:08:09+02:00'.`);
    }
    checked[key as Field] = value;
  }
  return checked;
}

// ---- text ----------------------------------------------------------------

/** PDFDocEncoding where it differs from Latin-1 (Annex D). */
const PDF_DOC: Record<number, number> = {
  0x18: 0x2d8, 0x19: 0x2c7, 0x1a: 0x2c6, 0x1b: 0x2d9, 0x1c: 0x2dd, 0x1d: 0x2db, 0x1e: 0x2da, 0x1f: 0x2dc,
  0x80: 0x2022, 0x81: 0x2020, 0x82: 0x2021, 0x83: 0x2026, 0x84: 0x2014, 0x85: 0x2013, 0x86: 0x192, 0x87: 0x2044,
  0x88: 0x2039, 0x89: 0x203a, 0x8a: 0x2212, 0x8b: 0x2030, 0x8c: 0x201e, 0x8d: 0x201c, 0x8e: 0x201d, 0x8f: 0x2018,
  0x90: 0x2019, 0x91: 0x201a, 0x92: 0x2122, 0x93: 0xfb01, 0x94: 0xfb02, 0x95: 0x141, 0x96: 0x152, 0x97: 0x160,
  0x98: 0x178, 0x99: 0x17d, 0x9a: 0x131, 0x9b: 0x142, 0x9c: 0x153, 0x9d: 0x161, 0x9e: 0x17e, 0xa0: 0x20ac,
};

export function textOf(str: Str): string {
  const b = str.bytes;
  if (b[0] === 0xfe && b[1] === 0xff) {
    let text = '';
    for (let i = 2; i + 1 < b.length; i += 2) text += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return text;
  }
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder().decode(b.subarray(3));
  let text = '';
  for (const c of b) text += String.fromCharCode(PDF_DOC[c] ?? c);
  return text;
}

/** Printable ASCII as it is; anything else as UTF-16 with a byte order mark. */
export function textString(text: string): Str {
  if (/^[\x20-\x7e]*$/.test(text)) return new Str(Uint8Array.from(text, (c) => c.charCodeAt(0)));
  const out = new Uint8Array(2 + 2 * text.length);
  out[0] = 0xfe;
  out[1] = 0xff;
  for (let i = 0; i < text.length; i++) {
    out[2 + 2 * i] = text.charCodeAt(i) >> 8;
    out[3 + 2 * i] = text.charCodeAt(i) & 255;
  }
  return new Str(out);
}

// ---- dates ---------------------------------------------------------------

/** D:YYYYMMDDHHmmSSOHH'mm' to the form readMetadata gives; undefined when it is not a date. */
export function dateOf(text: string): string | undefined {
  const m = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?\s*(?:(Z)|([+-])(\d{2})'?(\d{2})?'?)?/.exec(text.trim());
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s, z, sign, oh, om] = m;
  let out = y;
  if (mo) out += `-${mo}`;
  if (mo && d) out += `-${d}`;
  if (d && h) out += `T${h}:${mi ?? '00'}:${s ?? '00'}`;
  if (h && z) out += 'Z';
  else if (h && sign) out += `${sign}${oh}:${om ?? '00'}`;
  return out;
}

/** The ISO form to D:…; checked by checkPdfEdit. */
export function pdfDate(iso: string): string {
  const m = DATE.exec(iso)!;
  const [, y, mo, d, h, mi, s, zone] = m;
  let out = `D:${y}${mo ?? ''}${d ?? ''}${h ?? ''}${mi ?? ''}${h ? (s ?? '00') : ''}`;
  if (zone === 'Z') out += 'Z';
  else if (zone) out += `${zone.slice(0, 3)}'${zone.slice(4)}'`;
  return out;
}

// ---- XMP -----------------------------------------------------------------

export const NS = {
  dc: 'http://purl.org/dc/elements/1.1/',
  pdf: 'http://ns.adobe.com/pdf/1.3/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  pdfaid: 'http://www.aiim.org/pdfa/ns/id/',
  pdfuaid: 'http://www.aiim.org/pdfua/ns/id/',
};

/** XMP property of each field, as [usual prefix, local name]. */
const XMP: Record<Field, [keyof typeof NS, string]> = {
  title: ['dc', 'title'],
  author: ['dc', 'creator'],
  subject: ['dc', 'description'],
  keywords: ['pdf', 'Keywords'],
  creator: ['xmp', 'CreatorTool'],
  producer: ['pdf', 'Producer'],
  createdAt: ['xmp', 'CreateDate'],
  modifiedAt: ['xmp', 'ModifyDate'],
};

const unescape = (text: string): string =>
  text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A property as a regex source, with every prefix the packet uses for its namespace. */
const property = (xml: string, field: Field): string => `${prefixes(xml, XMP[field][0], NS[XMP[field][0]])}:${XMP[field][1]}`;

export function readXmpFields(xml: string): PdfMetadataValues {
  const values: PdfMetadataValues = {};
  for (const field of FIELDS) {
    const name = property(xml, field);
    const attribute = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(xml);
    const element = new RegExp(`<(${name})(?:\\s[^>]*)?>([\\s\\S]*?)</\\1\\s*>`).exec(xml);
    let text: string | undefined;
    if (attribute) text = attribute[1] ?? attribute[2];
    else if (element) {
      const items = [...element[2].matchAll(/<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li\s*>/g)].map((m) => m[1]);
      text = items.length ? (field === 'author' ? items.join('; ') : items[0]) : element[2];
    }
    if (text === undefined) continue;
    text = unescape(text.replace(/<[^>]*>/g, '')).trim();
    if (text) values[field] = text;
  }
  return values;
}

/** The packet with these fields set or removed. A new packet when there was none. */
export function editXmpFields(xml: string | undefined, edit: PdfMetadataEdit): string {
  let packet =
    xml ??
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
  const body: string[] = [];
  for (const field of FIELDS) {
    const value = edit[field];
    if (value === undefined) continue;
    packet = remove(packet, property(packet, field));
    if (value === null) continue;
    const [prefix, local] = XMP[field];
    const text = escape(value);
    if (field === 'title' || field === 'subject') body.push(`<${prefix}:${local}><rdf:Alt><rdf:li xml:lang="x-default">${text}</rdf:li></rdf:Alt></${prefix}:${local}>`);
    else if (field === 'author') body.push(`<${prefix}:${local}><rdf:Seq><rdf:li>${text}</rdf:li></rdf:Seq></${prefix}:${local}>`);
    else body.push(`<${prefix}:${local}>${text}</${prefix}:${local}>`);
  }
  // The metadata date follows the modification date, when that is set.
  if (edit.modifiedAt !== undefined) {
    packet = remove(packet, `${prefixes(packet, 'xmp', NS.xmp)}:MetadataDate`);
    if (edit.modifiedAt) body.push(`<xmp:MetadataDate>${escape(edit.modifiedAt)}</xmp:MetadataDate>`);
  }
  if (!body.length) return packet;
  const description = `<rdf:Description rdf:about="" xmlns:dc="${NS.dc}" xmlns:pdf="${NS.pdf}" xmlns:xmp="${NS.xmp}">${body.join('')}</rdf:Description>`;
  const open = /<rdf:RDF\b[^>]*>/.exec(packet);
  if (!open) throw new MetadataError('damaged', 'The XMP packet of this PDF has no rdf:RDF element and cannot be edited.');
  return packet.slice(0, open.index + open[0].length) + description + packet.slice(open.index + open[0].length);
}

/** The PDF/A part a packet claims ('4' for PDF/A-4), or undefined. */
export function pdfaPart(xml: string): string | undefined {
  const prefix = prefixes(xml, 'pdfaid', NS.pdfaid);
  const m = new RegExp(`${prefix}:part\\s*=\\s*["']\\s*(\\d+)|<${prefix}:part(?:\\s[^>]*)?>\\s*(\\d+)`).exec(xml);
  return m ? (m[1] ?? m[2]) : undefined;
}

/**
 * A packet with nothing but the PDF/A and PDF/UA identification, which a
 * conforming file must keep; null when the packet has none.
 */
export function conformanceOnly(xml: string): string | null {
  const kept: string[] = [];
  const declarations = new Set<string>();
  for (const [ns, address] of [['pdfaid', NS.pdfaid], ['pdfuaid', NS.pdfuaid]] as const) {
    const prefix = prefixes(xml, ns, address);
    const names = `${prefix}:(part|conformance|amd|rev|corr)`;
    for (const m of xml.matchAll(new RegExp(`\\s${names}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'g'))) kept.push(`${ns}:${m[1]}="${escape(unescape(m[2] ?? m[3]))}"`);
    for (const m of xml.matchAll(new RegExp(`<${names}(?:\\s[^>]*)?>([^<]*)</${prefix}:\\1\\s*>`, 'g'))) kept.push(`${ns}:${m[1]}="${escape(unescape(m[2]))}"`);
    if (kept.some((k) => k.startsWith(`${ns}:`))) declarations.add(`xmlns:${ns}="${address}"`);
  }
  if (!kept.length) return null;
  return (
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    `<rdf:Description rdf:about="" ${[...declarations].join(' ')} ${[...new Set(kept)].join(' ')}/>` +
    '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>'
  );
}
