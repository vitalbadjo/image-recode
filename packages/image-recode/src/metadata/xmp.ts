// Adjusting an XMP packet for a converted image. Like the rest of the XMP
// code this works on the text of the packet.

import { XMP_MAX, locationIn, prefixes, remove, set } from '../../../edit-metadata/src/image/xmp.ts';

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
