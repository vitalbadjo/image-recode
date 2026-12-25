/** Why a conversion failed. Stable: safe to branch on. */
export type ImageRecodeErrorCode =
  /** The options are wrong (unknown format, quality out of range, ...). */
  | 'invalid-options'
  /** The `signal` was aborted. */
  | 'aborted'
  /** The browser could not read the input as an image. */
  | 'decode-failed'
  /** The image is larger than the browser or the target format allows. */
  | 'too-large'
  /** The image has transparent pixels and this path cannot keep them yet. */
  | 'alpha-unsupported'
  /** A metadata mode other than 'strip' was requested; not implemented yet. */
  | 'metadata-unsupported'
  /** No encoder produced a file in the requested format. */
  | 'encode-failed';

export class ImageRecodeError extends Error {
  readonly code: ImageRecodeErrorCode;

  constructor(code: ImageRecodeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ImageRecodeError';
    this.code = code;
  }
}
