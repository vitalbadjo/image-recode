/** Why a conversion failed. Stable: safe to branch on. */
export type ImageRecodeErrorCode =
  /** The options are wrong (unknown format, quality out of range, ...). */
  | 'invalid-options'
  /** The `signal` was aborted. */
  | 'aborted'
  /** The browser could not read the input as an image. An SVG: broken XML, no xmlns, or a call from a worker; the message says which. */
  | 'decode-failed'
  /** The image is larger than the browser or the target format allows, or an SVG copies its parts through `use` more than 100 000 times. */
  | 'too-large'
  /** `editMetadata` and `readMetadata` work on JPEG, PNG and WebP files only. */
  | 'unsupported-format'
  /** The metadata of the file is damaged or stored in a way that cannot be edited safely. */
  | 'metadata-invalid'
  /** The metadata would not fit: a JPEG segment holds at most 64 KB. */
  | 'metadata-too-large'
  /** No encoder produced a file in the requested format. */
  | 'encode-failed'
  /** The image does not fit into `maxBytes`, not even at the lowest quality and size allowed. */
  | 'over-limit';

export class ImageRecodeError extends Error {
  readonly code: ImageRecodeErrorCode;

  constructor(code: ImageRecodeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ImageRecodeError';
    this.code = code;
  }
}
