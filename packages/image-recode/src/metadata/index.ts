// Carry EXIF and XMP from the input file over to the converted one.
// Loaded only for `metadata: 'keep'` and 'keep-with-gps'.

import { JPEG_SEGMENT_MAX, readBlocks, writeBlocks, type Blocks } from '../../../edit-metadata/src/image/container.ts';
import { XMP_MAX } from '../../../edit-metadata/src/image/xmp.ts';
import { brandsOf } from '../heif/brands.ts';
import { detectFormat, type ImageFormat } from '../signature.ts';
import type { ConvertWarning } from '../types.ts';
import { rewriteExif } from './exif.ts';
import { rewriteXmp } from './xmp.ts';

export interface TransferOptions {
  /** Keep the place the photo was taken. */
  gps: boolean;
  /** Size of the converted image. */
  width: number;
  height: number;
}

/**
 * @param source the input file
 * @param output the converted image, as encoded (it carries no metadata)
 * @param heif the blocks of a HEIC or AVIF input, which `carryMetadata` reads
 * @returns the converted image with metadata, and what had to be left out
 */
export function transferMetadata(
  source: Uint8Array,
  output: Uint8Array,
  options: TransferOptions,
  heif?: Blocks,
  avif?: (file: Uint8Array, blocks: Blocks) => Uint8Array,
): { bytes: Uint8Array; warnings: ConvertWarning[] } {
  const warnings: ConvertWarning[] = [];
  // An AVIF result is written by this library; its items take EXIF and XMP of any size.
  const format: ImageFormat | 'avif' | null = avif ? 'avif' : detectFormat(output);
  const found = heif ?? readBlocks(source);
  if (!found || !format) {
    return { bytes: output, warnings: [found ? 'metadata-failed' : 'metadata-source-unsupported'] };
  }

  const blocks: Blocks = {};
  if (found.exif) {
    const exif = rewriteExif(found.exif, options);
    if (!exif) warnings.push('exif-invalid');
    else if (format === 'jpeg' && exif.length + 6 > JPEG_SEGMENT_MAX) warnings.push('exif-too-large');
    else if (exif.length) blocks.exif = exif;
  }
  if (found.xmp) {
    const xmp = rewriteXmp(found.xmp, options);
    if (found.xmp.length > XMP_MAX) warnings.push('xmp-too-large');
    else if (!xmp) warnings.push('xmp-invalid');
    else if (format === 'jpeg' && xmp.length + 29 > JPEG_SEGMENT_MAX) warnings.push('xmp-too-large');
    else blocks.xmp = xmp;
  }
  try {
    return { bytes: format === 'avif' ? avif!(output, blocks) : writeBlocks(output, format, blocks), warnings };
  } catch {
    return { bytes: output, warnings: [...warnings, 'metadata-failed'] };
  }
}

/** The same, for any input and output: the code for HEIC and AVIF is fetched only for such a file. */
export async function carryMetadata(
  source: Uint8Array,
  output: Uint8Array,
  options: TransferOptions,
): Promise<{ bytes: Uint8Array; warnings: ConvertWarning[] }> {
  const avif = brandsOf(output)?.[0] === 'avif' ? (await import('../avif/metadata.ts')).withBlocks : undefined;
  return transferMetadata(source, output, options, brandsOf(source) && (await import('../heif/metadata.ts')).readHeifBlocks(source), avif);
}
