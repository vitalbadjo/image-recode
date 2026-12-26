// The metadata code is shared with a second package and reports
// problems with that package's error. Here they become this library's own
// error, with the codes it has always used.

import { MetadataError, type MetadataErrorCode } from '../../../edit-metadata/src/image/errors.ts';
import { ImageRecodeError, type ImageRecodeErrorCode } from '../errors.ts';

const CODES: Record<MetadataErrorCode, ImageRecodeErrorCode> = {
  'unsupported-format': 'unsupported-format',
  'unsupported-field': 'invalid-options',
  'invalid-value': 'invalid-options',
  damaged: 'metadata-invalid',
  'too-large': 'metadata-too-large',
};

/** Run a piece of the shared code; what it refuses is thrown as an `ImageRecodeError`. */
export function own<R>(run: () => R): R {
  try {
    return run();
  } catch (error) {
    throw error instanceof MetadataError ? new ImageRecodeError(CODES[error.code], error.message) : error;
  }
}
