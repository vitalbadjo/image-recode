// XMP is an XML packet. It is edited as text: a full XML parser is not
// available in every environment and is not needed to remove or replace
// whole properties, which appear either as attributes or as elements.

/**
 * The largest packet that is rewritten or edited. XMP is searched with
 * patterns whose cost grows with the square of a hostile packet's size, and a
 * real packet is far smaller: a JPEG cannot even hold more than 64 KB.
 */
export const XMP_MAX = 256 * 1024;

/** Properties that tell where the photo was taken. */
export const LOCATION =
  '(?:[\\w.-]+:(?:GPS|Gps)[\\w.-]*' +
  '|photoshop:(?:City|State|Country)' +
  '|Iptc4xmpCore:(?:Location|CountryCode)' +
  '|Iptc4xmpExt:(?:LocationCreated|LocationShown))';

/** Remove a property in all three forms it can take. `name` is a regex source. */
export function remove(xml: string, name: string): string {
  return xml
    .replace(new RegExp(`<${name}(?:\\s[^>]*)?/>`, 'g'), '')
    .replace(new RegExp(`<(${name})(?:\\s[^>]*)?>[\\s\\S]*?</\\1\\s*>`, 'g'), '')
    .replace(new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'g'), '');
}

/** Give a simple property a new value wherever it appears. */
export function set(xml: string, name: string, value: string): string {
  return xml
    .replace(new RegExp(`(\\s${name}\\s*=\\s*)(?:"[^"]*"|'[^']*')`, 'g'), (_, head: string) => `${head}"${value}"`)
    .replace(new RegExp(`(<${name}(?:\\s[^>]*)?>)[^<]*(</${name}\\s*>)`, 'g'), (_, open: string, close: string) => open + value + close);
}

export interface XmpOptions {
  /** Keep the properties that tell where the photo was taken. */
  gps: boolean;
  width: number;
  height: number;
}

/**
 * Adjust an XMP packet for a converted image.
 * @returns the new packet, or null when the input is not UTF-8 XMP or is larger than XMP_MAX
 */
export function rewriteXmp(packet: Uint8Array, options: XmpOptions): Uint8Array | null {
  if (packet.length > XMP_MAX) return null;
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(packet);
  } catch {
    return null;
  }
  if (!/<(?:x:xmpmeta|rdf:RDF)[\s>]/.test(xml)) return null;

  if (!options.gps) xml = remove(xml, LOCATION);
  // Embedded previews show the image before conversion; the extension packet
  // of a JPEG is not carried over, so its marker has to go as well.
  xml = remove(xml, 'xmp:Thumbnails');
  xml = remove(xml, 'xmpNote:HasExtendedXMP');
  // The pixels are already upright, at the new size.
  xml = set(xml, 'tiff:Orientation', '1');
  xml = set(xml, 'tiff:ImageWidth', String(options.width));
  xml = set(xml, 'tiff:ImageLength', String(options.height));
  xml = set(xml, 'exif:PixelXDimension', String(options.width));
  xml = set(xml, 'exif:PixelYDimension', String(options.height));
  // Packets are padded with kilobytes of spaces for in-place editing.
  xml = xml.replace(/\s+(<\?xpacket end)/, '\n$1');
  return new TextEncoder().encode(xml);
}
