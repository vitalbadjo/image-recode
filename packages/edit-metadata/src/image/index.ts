// edit-metadata/image: read, change and remove the metadata of JPEG, PNG and
// WebP files without re-encoding them. Works in a browser, in a worker and in
// Node: it needs only Blob, File, TextEncoder and TextDecoder.

import { hasContentCredentials } from './c2pa.ts';
import { readBlocks } from './container.ts';
import { editFields, readFields } from './edit.ts';
import { MetadataError, type MetadataErrorCode } from './errors.ts';
import { listEntries, type MetadataEntry } from './list.ts';
import { EXTENSION, MIME, detectFormat, type ImageFormat } from './signature.ts';
import { stripAll } from './strip.ts';
import type { MetadataEdit, MetadataValues } from './types.ts';

export { MetadataError, type MetadataErrorCode } from './errors.ts';
export type { MetadataEntry, MetadataSource } from './list.ts';
export type { ImageFormat } from './signature.ts';
export type { GeoLocation, MetadataEdit, MetadataValues, Orientation } from './types.ts';

/** Something the caller should know about an edit that was made. */
export type MetadataWarning =
  /**
   * The file carries Content Credentials (C2PA). Their signature covers the
   * bytes of the file, so after this edit it no longer verifies.
   */
  'content-credentials-broken';

export interface MetadataInspection {
  /** The real format, told from the first bytes; null when it is not JPEG, PNG or WebP. */
  format: ImageFormat | null;
  /** Whether `editMetadata` accepts this file. */
  editable: boolean;
  /** Why not, when `editable` is false. */
  reason?: Exclude<MetadataErrorCode, 'unsupported-field' | 'invalid-value'>;
  /** What `readMetadata` gives; empty when nothing can be read. */
  fields: MetadataValues;
  /** The file carries Content Credentials (C2PA); an edit breaks their signature. */
  contentCredentials: boolean;
}

/** Callers without type checking pass paths, URLs, buffers and image elements here. */
// By shape, not `instanceof`: a File from another frame is a Blob of that frame.
function isBlob(source: unknown): source is Blob {
  const blob = source as Partial<Blob> | null | undefined;
  return !!blob && typeof blob.arrayBuffer === 'function' && typeof blob.slice === 'function' && typeof blob.size === 'number';
}

async function bytesOf(source: Blob): Promise<Uint8Array> {
  if (!isBlob(source)) {
    throw new MetadataError('invalid-value', 'The file must be a File or a Blob; for a URL use `await (await fetch(url)).blob()`.');
  }
  return new Uint8Array(await source.arrayBuffer());
}

const same = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a === b || (!!a && !!b && a.length === b.length && a.every((byte, i) => byte === b[i]));

/** The changed bytes as a file with the name and type of the one they came from. */
function rewrap(source: Blob, bytes: Uint8Array): File {
  const format = detectFormat(bytes);
  const name = 'name' in source && typeof source.name === 'string' && source.name ? source.name : `image.${format ? EXTENSION[format] : 'bin'}`;
  return new File([bytes as Uint8Array<ArrayBuffer>], name, { type: format ? MIME[format] : source.type });
}

/**
 * Read the fields that `editMetadata` can change, to show them in a form.
 * EXIF wins where EXIF and XMP disagree. Works on JPEG, PNG and WebP.
 */
export async function readMetadata(source: Blob): Promise<MetadataValues> {
  return readFields(await bytesOf(source));
}

/**
 * Change metadata fields without re-encoding: the format stays and the
 * compressed image is copied byte for byte. A value sets a field, null
 * removes it, a missing key leaves it alone. Works on JPEG, PNG and WebP.
 */
export async function editMetadata(source: Blob, edit: MetadataEdit): Promise<{ file: File; warnings: MetadataWarning[] }> {
  const before = await bytesOf(source);
  const format = detectFormat(before);
  let after = editFields(before, edit);
  // An edit that changes nothing gives the file back as it was, and breaks
  // no signature. A WebP is rebuilt around its blocks, so there the blocks
  // are compared and not the whole file.
  if (format === 'webp' && after !== before) {
    const [was, now] = [readBlocks(before), readBlocks(after)];
    if (was && now && same(was.exif, now.exif) && same(was.xmp, now.xmp)) after = before;
  }
  if (same(after, before)) after = before;
  const broken = after !== before && format !== null && hasContentCredentials(before, format);
  return { file: rewrap(source, after), warnings: broken ? ['content-credentials-broken'] : [] };
}

/**
 * Remove all metadata without re-encoding: EXIF, XMP, IPTC, comments, text
 * blocks and Content Credentials go, the compressed image is copied byte for
 * byte. What the picture needs to look the same stays: the colour profile
 * and, if the file is stored turned, its orientation. Works on JPEG, PNG and WebP.
 */
export async function stripMetadata(source: Blob): Promise<{ file: File }> {
  return { file: rewrap(source, stripAll(await bytesOf(source))) };
}

/**
 * List every piece of metadata in the file, one entry each, in the order it
 * is stored: EXIF tags, XMP properties, IPTC data sets, PNG texts (with what
 * image generators write there), comments, Content Credentials and blocks
 * this library does not know. What `stripMetadata` removes is all listed;
 * after `stripMetadata` only the orientation is left. Damaged metadata is
 * listed without a value instead of throwing. Works on JPEG, PNG and WebP.
 */
export async function listMetadata(source: Blob): Promise<MetadataEntry[]> {
  return listEntries(await bytesOf(source));
}

/**
 * Look at a file before offering to edit it. Unlike the other functions this
 * one does not throw on a file of another format or a damaged one: it says
 * `editable: false` and why.
 */
export async function inspectMetadata(source: Blob): Promise<MetadataInspection> {
  const file = await bytesOf(source);
  const format = detectFormat(file);
  if (!format) return { format, editable: false, reason: 'unsupported-format', fields: {}, contentCredentials: false };
  const inspection: MetadataInspection = { format, editable: true, fields: {}, contentCredentials: false };
  try {
    inspection.fields = readFields(file);
    inspection.contentCredentials = hasContentCredentials(file, format);
    // A trial edit, thrown away: it walks the container, EXIF, XMP and IPTC
    // the way a real edit does. One field is set, because an edit that only
    // removes fields a file does not have never gets as far as writing it.
    editFields(file, { author: 'x', description: null, copyright: null, takenAt: null });
  } catch (error) {
    inspection.editable = false;
    inspection.reason = error instanceof MetadataError && error.code !== 'unsupported-field' && error.code !== 'invalid-value' ? error.code : 'damaged';
  }
  return inspection;
}
