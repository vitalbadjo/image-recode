// Put metadata into a converted image: the input's EXIF and XMP for 'keep'
// modes, then the fields of the `editMetadata` option. Loaded only when one
// of them is asked for; the reader of the input comes only for 'keep'.

import { brandsOf } from '../heif/brands.ts';
import type { ConvertWarning, MetadataEdit, MetadataMode } from '../types.ts';

export async function attach(
  source: Blob,
  encoded: Blob,
  mode: MetadataMode | undefined,
  width: number,
  height: number,
  edit: MetadataEdit | undefined,
): Promise<{ body: Blob | Uint8Array<ArrayBuffer>; warnings: ConvertWarning[] }> {
  let body: Blob | Uint8Array = encoded;
  let warnings: ConvertWarning[] = [];
  if (mode && mode !== 'strip') {
    try {
      const [{ carryMetadata }, input, output] = await Promise.all([import('./index.ts'), source.arrayBuffer(), encoded.arrayBuffer()]);
      const result = await carryMetadata(new Uint8Array(input), new Uint8Array(output), { gps: mode === 'keep-with-gps', width, height });
      body = result.bytes;
      warnings = result.warnings;
    } catch {
      // Metadata never costs the user the image itself.
      warnings = ['metadata-failed'];
    }
  }
  if (edit) {
    const bytes = body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body;
    // The editor is already loaded: the core checked the edit with it.
    body = brandsOf(bytes)?.[0] === 'avif' ? (await import('../avif/metadata.ts')).editAvif(bytes, edit) : (await import('./edit.ts')).editFields(bytes, edit);
  }
  return { body: body as Blob | Uint8Array<ArrayBuffer>, warnings };
}
