// EXIF and XMP in an AVIF file this library wrote: items that describe the
// picture ('cdsc' references, ISO/IEC 23008-12 annex A). The file is put
// together again around the same pictures, so the image bytes stay as they are.

import type { Blocks } from '../../../edit-metadata/src/image/container.ts';
import { checkEdit, editExif } from '../../../edit-metadata/src/image/fields.ts';
import type { MetadataEdit } from '../../../edit-metadata/src/image/types.ts';
import { editXmp } from '../../../edit-metadata/src/image/xmp-fields.ts';
import { damaged, parseHeif } from '../heif/boxes.ts';
import { readHeifBlocks } from '../heif/metadata.ts';
import { own } from '../metadata/own.ts';
import { packAvif, type AvifParts } from './container.ts';

/** The file with these blocks in place of the ones it had. */
export function withBlocks(file: Uint8Array, blocks: Blocks): Uint8Array {
  const heif = parseHeif(file);
  const { primary } = heif;
  const size = heif.properties(primary).find((property) => property.type === 'ispe')?.data;
  if (!size || size.length < 12) throw damaged();
  const view = new DataView(size.buffer, size.byteOffset, size.length);
  const parts: AvifParts = { color: { obus: heif.data(primary) }, width: view.getUint32(4), height: view.getUint32(8), ...blocks };
  for (const id of heif.items.keys()) if (heif.references(id, 'auxl').includes(primary)) parts.alpha = { obus: heif.data(id) };
  return packAvif(parts);
}

/** editFields of the metadata part, for an AVIF file: EXIF is created when needed, XMP only changed. */
export function editAvif(file: Uint8Array, edit: MetadataEdit): Uint8Array {
  return own(() => {
    const checked = checkEdit(edit);
    if (!Object.keys(checked).length) return file;
    const blocks = readHeifBlocks(file);
    const exif = editExif(blocks.exif, checked);
    return withBlocks(file, { exif: exif ?? undefined, xmp: blocks.xmp && editXmp(blocks.xmp, checked) });
  });
}
