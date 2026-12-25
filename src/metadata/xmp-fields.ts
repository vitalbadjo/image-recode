// The editable fields in XMP: reading them and changing them. Like the rest
// of the XMP code this works on the text of the packet.

import { ImageRecodeError } from '../errors.ts';
import type { GeoLocation, MetadataEdit, MetadataValues } from '../types.ts';
import { DATE } from './fields.ts';
import { XMP_MAX, locationIn, remove, set } from './xmp.ts';

const NAMESPACES: Record<string, string> = {
  dc: 'http://purl.org/dc/elements/1.1/',
  exif: 'http://ns.adobe.com/exif/1.0/',
  photoshop: 'http://ns.adobe.com/photoshop/1.0/',
};

const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unescape = (text: string): string =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // A reference to something that is no character stays as it is written.
    .replace(/&#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}));/g, (whole: string, hex?: string, decimal?: string) => {
      const code = hex ? parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&amp;/g, '&');

function decode(packet: Uint8Array): string | null {
  try {
    const xml = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(packet);
    return /<(?:x:xmpmeta|rdf:RDF)[\s>]/.test(xml) ? xml : null;
  } catch {
    return null;
  }
}

/** Value of a property: an attribute, an element, or the first item of a list. */
function get(xml: string, name: string): string | undefined {
  const attribute = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(xml);
  if (attribute) return unescape(attribute[1] ?? attribute[2]).trim() || undefined;
  const element = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}\\s*>`).exec(xml);
  if (!element) return undefined;
  const item = /<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li\s*>/.exec(element[1]);
  const inner = item ? item[1] : element[1];
  return /</.test(inner) ? undefined : unescape(inner).trim() || undefined;
}

/** Add elements as the first children of the first description. */
function insert(xml: string, elements: string): string {
  const open = /<rdf:Description\b[^>]*?(\/?)>/.exec(xml);
  if (!open) throw new ImageRecodeError('metadata-invalid', 'The XMP packet of this file has no rdf:Description.');
  const end = open.index + open[0].length;
  if (open[1]) return `${xml.slice(0, end - 2)}>${elements}</rdf:Description>${xml.slice(end)}`;
  return xml.slice(0, end) + elements + xml.slice(end);
}

/** One property as an element that declares its own namespace. */
function element(name: string, body: string): string {
  const prefix = name.slice(0, name.indexOf(':'));
  return `<${name} xmlns:${prefix}="${NAMESPACES[prefix]}">${body}</${name}>`;
}

/** Degrees as XMP writes them: "44,49.205600N". */
function xmpAngle(degrees: number, positive: string, negative: string): string {
  const value = Math.abs(degrees);
  const whole = Math.floor(value);
  return `${whole},${((value - whole) * 60).toFixed(6)}${degrees < 0 ? negative : positive}`;
}

function parseAngle(text: string | undefined): number | null {
  const parts = /^(\d+),(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?([NSEW])$/.exec(text ?? '');
  if (!parts) return null;
  const degrees = Number(parts[1]) + Number(parts[2]) / 60 + Number(parts[3] ?? 0) / 3600;
  const rounded = Math.round(degrees * 1e7) / 1e7;
  return parts[4] === 'S' || parts[4] === 'W' ? -rounded : rounded;
}

/** Read the editable fields from an XMP packet. */
export function readXmp(packet: Uint8Array): MetadataValues {
  const xml = decode(packet);
  const out: MetadataValues = {};
  if (!xml) return out;
  const author = get(xml, 'dc:creator') ?? get(xml, 'tiff:Artist');
  const description = get(xml, 'dc:description') ?? get(xml, 'tiff:ImageDescription');
  const copyright = get(xml, 'dc:rights') ?? get(xml, 'tiff:Copyright');
  const takenAt = get(xml, 'exif:DateTimeOriginal') ?? get(xml, 'photoshop:DateCreated');
  if (author) out.author = author;
  if (description) out.description = description;
  if (copyright) out.copyright = copyright;
  // XMP allows a date without a time, or without seconds; `editMetadata`
  // wants both, so the missing part is read as zero. Anything else is left out.
  const date = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?(Z|[+-]\d{2}:\d{2})?$/.exec(takenAt ?? '');
  if (takenAt && DATE.test(takenAt)) out.takenAt = takenAt;
  else if (date) out.takenAt = `${date[1]}T${date[2] ?? '00:00'}:00${date[3] ?? ''}`;
  const latitude = parseAngle(get(xml, 'exif:GPSLatitude'));
  const longitude = parseAngle(get(xml, 'exif:GPSLongitude'));
  if (latitude !== null && longitude !== null) {
    const place: GeoLocation = { latitude, longitude };
    const height = /^(\d+)\/(\d+)$/.exec(get(xml, 'exif:GPSAltitude') ?? '');
    if (height && Number(height[2])) {
      place.altitude = (Number(height[1]) / Number(height[2])) * (get(xml, 'exif:GPSAltitudeRef') === '1' ? -1 : 1);
    }
    out.location = place;
  }
  return out;
}

/**
 * Apply an edit to an XMP packet. A changed field is removed in every form
 * it can take, then written once.
 */
export function editXmp(packet: Uint8Array, edit: MetadataEdit): Uint8Array {
  if (packet.length > XMP_MAX) {
    throw new ImageRecodeError('metadata-too-large', 'The XMP packet of this file is larger than 256 KB and is not edited.');
  }
  let xml = decode(packet);
  if (xml === null) {
    throw new ImageRecodeError('metadata-invalid', 'The XMP packet of this file is not UTF-8 XMP and cannot be edited.');
  }
  let added = '';
  const list = (kind: 'Seq' | 'Alt', value: string): string =>
    `<rdf:${kind}><rdf:li${kind === 'Alt' ? ' xml:lang="x-default"' : ''}>${escape(value)}</rdf:li></rdf:${kind}>`;

  if (edit.author !== undefined) {
    xml = remove(xml, '(?:dc:creator|tiff:Artist)');
    if (edit.author !== null) added += element('dc:creator', list('Seq', edit.author));
  }
  if (edit.description !== undefined) {
    xml = remove(xml, '(?:dc:description|tiff:ImageDescription)');
    if (edit.description !== null) added += element('dc:description', list('Alt', edit.description));
  }
  if (edit.copyright !== undefined) {
    xml = remove(xml, '(?:dc:rights|tiff:Copyright)');
    if (edit.copyright !== null) added += element('dc:rights', list('Alt', edit.copyright));
  }
  if (edit.takenAt !== undefined) {
    xml = remove(xml, '(?:exif:DateTimeOriginal|photoshop:DateCreated)');
    if (edit.takenAt !== null) {
      added += element('exif:DateTimeOriginal', edit.takenAt) + element('photoshop:DateCreated', edit.takenAt);
    }
  }
  if (edit.location !== undefined) {
    xml = remove(xml, locationIn(xml));
    const place = edit.location;
    if (place) {
      added += element('exif:GPSLatitude', xmpAngle(place.latitude, 'N', 'S'));
      added += element('exif:GPSLongitude', xmpAngle(place.longitude, 'E', 'W'));
      if (place.altitude !== undefined) {
        added += element('exif:GPSAltitude', `${Math.round(Math.abs(place.altitude) * 100)}/100`);
        added += element('exif:GPSAltitudeRef', place.altitude < 0 ? '1' : '0');
      }
    }
  }
  if (edit.orientation !== undefined) {
    xml = edit.orientation === null ? remove(xml, 'tiff:Orientation') : set(xml, 'tiff:Orientation', String(edit.orientation));
  }
  if (added) xml = insert(xml, added);
  return new TextEncoder().encode(xml);
}
