/** Why a file or an edit was refused. Stable: safe to branch on. */
export type MetadataErrorCode =
  /** Not a JPEG, PNG, WebP, HEIC or AVIF file. */
  | 'unsupported-format'
  /** A field this library does not know, or one that cannot be changed in this format. */
  | 'unsupported-field'
  /** A value of the wrong kind or out of range, or something that is not a File or a Blob. */
  | 'invalid-value'
  /** The file or its metadata is damaged, or stored in a way that cannot be edited safely. */
  | 'damaged'
  /** The metadata would not fit (a JPEG segment holds at most 64 KB), or is too large to edit. */
  | 'too-large';

export class MetadataError extends Error {
  readonly code: MetadataErrorCode;

  constructor(code: MetadataErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MetadataError';
    this.code = code;
  }
}
