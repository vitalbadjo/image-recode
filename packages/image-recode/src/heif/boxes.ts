// The container of HEIC and AVIF files. The reader is shared with the
// edit-metadata package; here a damaged file becomes this library's error.

import { parseHeif as parse, type Heif } from '../../../edit-metadata/src/image/heif-boxes.ts';
import { ImageRecodeError } from '../errors.ts';

export type { Heif, HeifItem, HeifProperty } from '../../../edit-metadata/src/image/heif-boxes.ts';

export const damaged = (cause?: unknown): ImageRecodeError =>
  new ImageRecodeError('decode-failed', 'This HEIC or AVIF file is damaged or cut short.', { cause });

export const parseHeif = (file: Uint8Array): Heif => parse(file, damaged);
