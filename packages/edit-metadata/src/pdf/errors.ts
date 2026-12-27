/** Why a PDF or an edit was refused. Stable: safe to branch on. */
export type PdfErrorCode =
  /** Not a PDF file. */
  | 'unsupported-format'
  /** A field this library does not know. */
  | 'unsupported-field'
  /** A value of the wrong kind, or something that is not a File or a Blob. */
  | 'invalid-value'
  /** The file is damaged, or its rewritten copy did not read back as the same document. */
  | 'damaged'
  /** The file, a stream in it or its structure is larger than this library reads. */
  | 'too-large'
  /** The file is encrypted: its strings and streams cannot be read without the key. */
  | 'encrypted'
  /** The file is signed; any change would break the signature. */
  | 'signed'
  /** The file holds an XFA form, which keeps its own copy of the document's data. */
  | 'xfa-form';

/**
 * The error of `edit-metadata/pdf`. A class of its own, apart from the one of
 * `edit-metadata/image`, because a PDF can be refused for more reasons.
 */
export class MetadataError extends Error {
  readonly code: PdfErrorCode;

  constructor(code: PdfErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MetadataError';
    this.code = code;
  }
}

export const damaged = (why = 'is damaged'): MetadataError => new MetadataError('damaged', `This PDF ${why}.`);
