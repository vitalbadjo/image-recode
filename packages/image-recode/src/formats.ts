// The formats convertImage writes, with their MIME types and file extensions.
// The shared part (signature.ts) knows the ones it reads; AVIF is only ever
// written by this package, so it is added here.

import { EXTENSION as READ_EXTENSION, MIME as READ_MIME, type ImageFormat as ReadFormat } from './signature.ts';

export type OutputFormat = ReadFormat | 'avif';
export const MIME: Record<OutputFormat, string> = { ...READ_MIME, avif: 'image/avif' };
export const EXTENSION: Record<OutputFormat, string> = { ...READ_EXTENSION, avif: 'avif' };
