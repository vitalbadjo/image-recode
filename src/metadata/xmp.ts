// XMP is an XML packet. It is edited as text: a full XML parser is not
// available in every environment and is not needed to remove or replace
// whole properties, which appear either as attributes or as elements.

/**
 * The largest packet that is rewritten or edited. XMP is searched with
 * patterns whose cost grows with the square of a hostile packet's size, and a
 * real packet is far smaller: a JPEG cannot even hold more than 64 KB.
 */
export const XMP_MAX = 256 * 1024;

/**
 * The prefixes a packet uses for a namespace, as a regex source. A prefix is
 * only a local name for the namespace address, so a writer may choose its
 * own; the usual one is always included.
 */
export function prefixes(xml: string, usual: string, namespace: string): string {
  const found = new Set([usual]);
  for (const [, prefix, address] of xml.matchAll(/xmlns:([\w.-]+)\s*=\s*["']([^"']*)["']/g)) {
    if (address === namespace) found.add(prefix.replace(/[.-]/g, '\\$&'));
  }
  return `(?:${[...found].join('|')})`;
}

/** Properties that tell where the photo was taken, with the prefixes this packet uses. */
export const locationIn = (xml: string): string =>
  '(?:[\\w.-]+:(?:GPS|Gps)[\\w.-]*' +
  `|${prefixes(xml, 'photoshop', 'http://ns.adobe.com/photoshop/1.0/')}:(?:City|State|Country)` +
  `|${prefixes(xml, 'Iptc4xmpCore', 'http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/')}:(?:Location|CountryCode)` +
  `|${prefixes(xml, 'Iptc4xmpExt', 'http://iptc.org/std/Iptc4xmpExt/2008-02-29/')}:(?:LocationCreated|LocationShown))`;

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

  if (!options.gps) xml = remove(xml, locationIn(xml));
  // Embedded previews show the image before conversion; the extension packet
  // of a JPEG is not carried over, so its marker has to go as well.
  xml = remove(xml, `${prefixes(xml, 'xmp', 'http://ns.adobe.com/xap/1.0/')}:Thumbnails`);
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
