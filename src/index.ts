import { ImageRecodeError } from './errors.ts';
import { drawToCanvas, encodeNative } from './native.ts';
import { EXTENSION, MIME, SIGNATURE_BYTES, detectFormat, type ImageFormat } from './signature.ts';

import type { ConvertWarning, MetadataEdit, MetadataMode, MetadataValues } from './types.ts';

export { ImageRecodeError, type ImageRecodeErrorCode } from './errors.ts';
export type { ImageFormat } from './signature.ts';
export type {
  ConvertWarning,
  GeoLocation,
  MetadataEdit,
  MetadataMode,
  MetadataValues,
  Orientation,
} from './types.ts';

interface CommonOptions {
  /** Downscale to this width, keeping the aspect ratio. Never upscales. */
  maxWidth?: number;
  /** What to do with EXIF and XMP of the input. Default 'strip'. */
  metadata?: MetadataMode;
  /**
   * Fields to set or remove in the result. With 'strip' the result carries
   * only these fields; with 'keep' they replace the input's values.
   * Orientation is not offered here: the pixels are already upright.
   */
  editMetadata?: Omit<MetadataEdit, 'orientation'>;
  /** Abort the conversion; it then rejects with code 'aborted'. */
  signal?: AbortSignal;
}

interface LossyOptions extends CommonOptions {
  /** 0..100, higher is better. Default 80. */
  quality?: number;
}

export type ConvertOptions =
  | (LossyOptions & { to: 'webp' })
  | (LossyOptions & {
      to: 'jpeg';
      /**
       * JPEG has no transparency: transparent areas are painted with this
       * CSS colour. Default '#ffffff'.
       */
      background?: string;
    })
  | (CommonOptions & { to: 'png' });

export interface ConvertResult {
  /** The converted image; `file.type` always matches the requested format. */
  file: File;
  /** 'native': the browser encoded it. 'own': this library's encoder did. */
  encoder: 'native' | 'own';
  /** Metadata that was asked for but had to be left out. Usually empty. */
  warnings: ConvertWarning[];
}

/** Largest side the WebP format can store. */
const WEBP_MAX_SIDE = 16383;

function outputName(source: Blob, format: ImageFormat): string {
  const name = 'name' in source && typeof source.name === 'string' ? source.name : '';
  const base = name.replace(/\.[^./\\]+$/, '') || 'image';
  return `${base}.${EXTENSION[format]}`;
}

/** Callers without type checking pass paths, URLs, buffers and image elements here. */
function checkSource(source: unknown): asserts source is Blob {
  // By shape, not `instanceof`: a File from another frame is a Blob of that frame.
  const blob = source as Partial<Blob> | null | undefined;
  if (!blob || typeof blob.arrayBuffer !== 'function' || typeof blob.slice !== 'function' || typeof blob.size !== 'number') {
    throw new ImageRecodeError(
      'invalid-options',
      'The image must be a File or a Blob, for example from an <input type="file"> or from `await (await fetch(url)).blob()`.',
    );
  }
}

function checkOptions(options: ConvertOptions): void {
  if (!options || typeof options !== 'object' || !Object.hasOwn(MIME, options.to)) {
    throw new ImageRecodeError('invalid-options', "`to` must be 'webp', 'jpeg' or 'png'.");
  }
  const quality: unknown = 'quality' in options ? options.quality : undefined;
  if (quality !== undefined && !(typeof quality === 'number' && quality >= 0 && quality <= 100)) {
    throw new ImageRecodeError('invalid-options', '`quality` must be a number from 0 to 100.');
  }
  const background = 'background' in options ? options.background : undefined;
  if (background !== undefined) {
    if (options.to !== 'jpeg') {
      throw new ImageRecodeError('invalid-options', "`background` only applies to `to: 'jpeg'`.");
    }
    if (typeof background !== 'string' || !background.trim()) {
      throw new ImageRecodeError('invalid-options', '`background` must be a CSS colour string.');
    }
  }
  const { maxWidth } = options;
  if (maxWidth !== undefined && !(Number.isInteger(maxWidth) && maxWidth > 0)) {
    throw new ImageRecodeError('invalid-options', '`maxWidth` must be a positive integer.');
  }
  const edit: unknown = options.editMetadata;
  if (edit !== undefined && (typeof edit !== 'object' || edit === null || 'orientation' in edit)) {
    throw new ImageRecodeError(
      'invalid-options',
      '`editMetadata` must be an object without `orientation`: the converted pixels are already upright.',
    );
  }
  const { metadata } = options;
  if (metadata !== undefined && metadata !== 'strip' && metadata !== 'keep' && metadata !== 'keep-with-gps') {
    throw new ImageRecodeError('invalid-options', "`metadata` must be 'strip', 'keep' or 'keep-with-gps'.");
  }
  const signal = options.signal as Partial<AbortSignal> | null | undefined;
  if (signal !== undefined && (!signal || typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean')) {
    throw new ImageRecodeError('invalid-options', '`signal` must be an AbortSignal, as in `new AbortController().signal`.');
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal.reason });
  }
}

/**
 * Convert an image to WebP, JPEG or PNG in the browser.
 *
 * The browser decodes the input and encodes the result whenever it can. When
 * it cannot write the requested format (Safari returns PNG when asked for
 * WebP), a small encoder is loaded on demand and does it instead. Either way
 * the result is in the format you asked for, or the promise rejects with an
 * `ImageRecodeError`.
 */
export async function convertImage(source: Blob, options: ConvertOptions): Promise<ConvertResult> {
  checkSource(source);
  checkOptions(options);
  const { to, signal } = options;
  const quality = 'quality' in options && options.quality !== undefined ? options.quality : 80;
  throwIfAborted(signal);
  // Loaded first, so that a wrong edit fails before any work is done.
  const editor = options.editMetadata ? await import('./metadata/edit.ts') : undefined;
  const edit = editor && options.editMetadata ? editor.checkEdit(options.editMetadata) : undefined;

  const background = to === 'jpeg' ? (('background' in options && options.background) || '#ffffff') : undefined;
  const surface = await drawToCanvas(source, options.maxWidth, background);
  throwIfAborted(signal);

  const { width, height } = surface;
  const name = outputName(source, to);
  /** Wrap the encoded image in a File, with the input's metadata if asked for. */
  const finish = async (encoded: Blob, encoder: ConvertResult['encoder']): Promise<ConvertResult> => {
    let body: Blob | Uint8Array<ArrayBuffer> = encoded;
    let warnings: ConvertWarning[] = [];
    const mode = options.metadata ?? 'strip';
    if (mode !== 'strip') {
      try {
        const [{ transferMetadata }, input, output] = await Promise.all([
          import('./metadata/index.ts'),
          source.arrayBuffer(),
          encoded.arrayBuffer(),
        ]);
        const result = transferMetadata(new Uint8Array(input), new Uint8Array(output), {
          gps: mode === 'keep-with-gps',
          width,
          height,
        });
        body = result.bytes as Uint8Array<ArrayBuffer>;
        warnings = result.warnings;
      } catch {
        // Metadata never costs the user the image itself.
        warnings = ['metadata-failed'];
      }
      throwIfAborted(signal);
    }
    if (editor && edit) {
      const bytes = body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body;
      body = editor.editFields(bytes, edit) as Uint8Array<ArrayBuffer>;
    }
    return { file: new File([body], name, { type: MIME[to] }), encoder, warnings };
  };

  const blob = await encodeNative(surface, MIME[to], to === 'png' ? undefined : quality / 100);
  throwIfAborted(signal);
  if (blob) {
    const head = new Uint8Array(await blob.slice(0, SIGNATURE_BYTES).arrayBuffer());
    if (detectFormat(head) === to) return finish(blob, 'native');
  }

  if (to !== 'webp') {
    throw new ImageRecodeError('encode-failed', `This browser could not encode ${MIME[to]}.`);
  }

  // The browser cannot write WebP: use our own encoder.
  if (width > WEBP_MAX_SIDE || height > WEBP_MAX_SIDE) {
    throw new ImageRecodeError(
      'too-large',
      `WebP stores at most ${WEBP_MAX_SIDE} pixels per side; this image is ${width}x${height}. Set maxWidth.`,
    );
  }
  let pixels: Uint8ClampedArray;
  try {
    pixels = surface.context.getImageData(0, 0, width, height).data;
  } catch (cause) {
    throw new ImageRecodeError('too-large', 'The browser could not read the pixels of this image.', {
      cause,
    });
  }
  throwIfAborted(signal);

  const { encodeOffThread } = await import('./webp/client.ts');
  const bytes = await encodeOffThread(pixels, width, height, quality, signal);
  if (detectFormat(bytes) !== 'webp') {
    throw new ImageRecodeError('encode-failed', 'The WebP encoder produced an invalid file.');
  }
  return finish(new Blob([bytes as Uint8Array<ArrayBuffer>]), 'own');
}

/**
 * Read the fields that `editMetadata` can change, to show them in a form.
 * EXIF wins where EXIF and XMP disagree. Works on JPEG, PNG and WebP.
 */
export async function readMetadata(source: Blob): Promise<MetadataValues> {
  checkSource(source);
  const [{ readFields }, buffer] = await Promise.all([import('./metadata/edit.ts'), source.arrayBuffer()]);
  return readFields(new Uint8Array(buffer));
}

/**
 * Change metadata fields without re-encoding: the format stays and the
 * compressed image is copied byte for byte. A value sets a field, null
 * removes it, a missing key leaves it alone. Works on JPEG, PNG and WebP.
 */
export async function editMetadata(source: Blob, edit: MetadataEdit): Promise<{ file: File }> {
  checkSource(source);
  const [{ editFields }, buffer] = await Promise.all([import('./metadata/edit.ts'), source.arrayBuffer()]);
  const bytes = editFields(new Uint8Array(buffer), edit);
  const format = detectFormat(bytes);
  const name = 'name' in source && typeof source.name === 'string' && source.name ? source.name : `image.${format ? EXTENSION[format] : 'bin'}`;
  return { file: new File([bytes as Uint8Array<ArrayBuffer>], name, { type: format ? MIME[format] : source.type }) };
}

/**
 * Remove all metadata without re-encoding: EXIF, XMP, IPTC, comments and
 * text blocks go, the compressed image is copied byte for byte. What the
 * picture needs to look the same stays: the colour profile and, if the file
 * is stored turned, its orientation. Works on JPEG, PNG and WebP.
 */
export async function stripMetadata(source: Blob): Promise<{ file: File }> {
  checkSource(source);
  const [{ stripAll }, buffer] = await Promise.all([import('./metadata/strip.ts'), source.arrayBuffer()]);
  const bytes = stripAll(new Uint8Array(buffer));
  const format = detectFormat(bytes);
  const name = 'name' in source && typeof source.name === 'string' && source.name ? source.name : `image.${format ? EXTENSION[format] : 'bin'}`;
  return { file: new File([bytes as Uint8Array<ArrayBuffer>], name, { type: format ? MIME[format] : source.type }) };
}
