// EXIF and XMP of a HEIC or AVIF file, for carrying them over to the
// converted image (ISO/IEC 23008-12, annex A). Nothing is written back.

import type { Blocks } from '../../../edit-metadata/src/image/container.ts';
import { damaged, parseHeif } from './boxes.ts';

/**
 * @throws when the file is damaged
 */
export function readHeifBlocks(file: Uint8Array): Blocks {
  const heif = parseHeif(file);
  const blocks: Blocks = {};
  for (const [id, item] of heif.items) {
    if (!heif.references(id, 'cdsc').includes(heif.primary)) continue;
    if (item.type === 'Exif' && !blocks.exif) {
      // Four bytes say how far the TIFF header is from the end of those four bytes.
      const data = heif.data(id);
      if (data.length < 4) throw damaged();
      const skip = 4 + data[0] * 2 ** 24 + ((data[1] << 16) | (data[2] << 8) | data[3]);
      if (skip > data.length) throw damaged();
      blocks.exif = data.subarray(skip);
    } else if (item.type === 'mime' && item.mime === 'application/rdf+xml' && !blocks.xmp) {
      blocks.xmp = heif.data(id);
    }
  }
  return blocks;
}
