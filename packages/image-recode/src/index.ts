import { ImageRecodeError } from './errors.ts';
import { drawToCanvas, encodeNative, type Surface } from './native.ts';
import { EXTENSION, MIME, type OutputFormat } from './formats.ts';
import { SIGNATURE_BYTES, detectFormat } from './signature.ts';

import type { ConvertWarning, MetadataEdit, MetadataMode, MetadataValues, ResizeOptions } from './types.ts';

export { ImageRecodeError, type ImageRecodeErrorCode } from './errors.ts';
export type { ImageFormat } from './signature.ts';
export type {
  ConvertWarning,
  GeoLocation,
  MetadataEdit,
  MetadataMode,
  MetadataValues,
  Orientation,
  ResizeFit,
  ResizeOptions,
} from './types.ts';

interface CommonOptions {
  /**
   * Change the size. `{ width: 1600 }` limits the width and keeps the
   * proportions; see `ResizeOptions` for exact sizes. Never enlarges a photo
   * unless `upscale` is set; an SVG is drawn at the size asked for.
   */
  resize?: ResizeOptions;
  /**
   * CSS colour around the image for `resize.fit: 'contain'`. Without it the
   * margins are transparent in WebP and PNG.
   */
  background?: string;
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
  /**
   * The largest file allowed, in bytes, metadata included. `quality` is then
   * the highest quality tried: it goes down to 60 first, then the image is
   * made smaller (never for `fit: 'cover'` and `'contain'`, which may go lower
   * in quality instead). Never exceeded: rejects with code 'over-limit' when
   * the image cannot fit. PNG only changes the size.
   */
  maxBytes?: number;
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
       * JPEG has no transparency: transparent areas, and the margins of
       * `fit: 'contain'`, are painted with this CSS colour. Default '#ffffff'.
       */
      background?: string;
      /**
       * How colour is stored. '4:2:0' (default): at half the resolution, as
       * photos usually are. '4:4:4': at full resolution, for screenshots and
       * drawings with thin coloured lines; the file is larger.
       */
      chroma?: '4:2:0' | '4:4:4';
    })
  | (LossyOptions & {
      to: 'avif';
      /**
       * How colour is stored. Left out, the encoder chooses: '4:4:4' (full
       * resolution, AV1 profile 1) for screenshots and drawings, '4:2:0'
       * (half) for photos.
       */
      chroma?: '4:2:0' | '4:4:4';
    })
  | (CommonOptions & { to: 'png' });

export interface ConvertResult {
  /** The converted image; `file.type` always matches the requested format. */
  file: File;
  /** 'native': the browser encoded it. 'own': this library's encoder did (AVIF always, JPEG unless its worker cannot start). */
  encoder: 'native' | 'own';
  /** Metadata that was asked for but had to be left out. Usually empty. */
  warnings: ConvertWarning[];
  /** Size of the result in pixels. */
  width: number;
  height: number;
  /** The quality the file was encoded with: the option, or lower to fit `maxBytes`. Not for PNG. */
  quality?: number;
}

function outputName(source: Blob, format: OutputFormat): string {
  const name = 'name' in source && typeof source.name === 'string' ? source.name : '';
  const base = name.replace(/\.[^./\\]+$/, '') || 'image';
  return `${base}.${EXTENSION[format]}`;
}

/** Callers without type checking pass paths, URLs, buffers and image elements here. */
// By shape, not `instanceof`: a File from another frame is a Blob of that frame.
function isBlob(source: unknown): source is Blob {
  const blob = source as Partial<Blob> | null | undefined;
  return !!blob && typeof blob.arrayBuffer === 'function' && typeof blob.slice === 'function' && typeof blob.size === 'number';
}

function checkSource(source: unknown): asserts source is Blob {
  if (!isBlob(source)) {
    throw new ImageRecodeError(
      'invalid-options',
      'The image must be a File or a Blob; for a URL use `await (await fetch(url)).blob()`.',
    );
  }
}

function checkOptions(options: ConvertOptions): void {
  if (!options || typeof options !== 'object' || !Object.hasOwn(MIME, options.to)) {
    throw new ImageRecodeError('invalid-options', "`to` must be 'webp', 'jpeg', 'avif' or 'png'.");
  }
  const quality: unknown = 'quality' in options ? options.quality : undefined;
  if (quality !== undefined && !(typeof quality === 'number' && quality >= 0 && quality <= 100)) {
    throw new ImageRecodeError('invalid-options', '`quality` must be a number from 0 to 100.');
  }
  const resize = options.resize as (ResizeOptions & { [key: string]: unknown }) | null | undefined;
  if (resize !== undefined) {
    const size = (value: unknown): boolean => value === undefined || (Number.isInteger(value) && (value as number) > 0);
    const { width, height, fit = 'inside', upscale } = resize ?? {};
    const exact = fit === 'cover' || fit === 'contain';
    if (
      !resize ||
      typeof resize !== 'object' ||
      !size(width) ||
      !size(height) ||
      (!exact && fit !== 'inside') ||
      !(exact ? width && height : width || height) ||
      (upscale !== undefined && typeof upscale !== 'boolean')
    ) {
      throw new ImageRecodeError(
        'invalid-options',
        "`resize` needs whole pixel sizes above 0: one side for fit 'inside', both for 'cover' and 'contain'.",
      );
    }
  }
  // A misspelt name would otherwise be ignored without a word.
  const known = (object: object, names: RegExp): void => {
    for (const key in object) {
      if (!names.test(key)) throw new ImageRecodeError('invalid-options', `Unknown option \`${key}\`.`);
    }
  };
  // `chroma` belongs to JPEG and AVIF, the formats before 'p'; its value is checked by the encoder, which is loaded later.
  known(
    options,
    options.to < 'p'
      ? /^(to|quality|resize|background|metadata|editMetadata|signal|maxBytes|chroma)$/
      : /^(to|quality|resize|background|metadata|editMetadata|signal|maxBytes)$/,
  );
  if (resize) known(resize, /^(width|height|fit|upscale)$/);
  const { background } = options;
  if (background !== undefined) {
    if (options.to !== 'jpeg' && resize?.fit !== 'contain') {
      throw new ImageRecodeError('invalid-options', "`background` is for `to: 'jpeg'` or `fit: 'contain'`.");
    }
    if (typeof background !== 'string' || !background.trim()) {
      throw new ImageRecodeError('invalid-options', '`background` must be a CSS colour.');
    }
  }
  const edit: unknown = options.editMetadata;
  if (edit !== undefined && (typeof edit !== 'object' || edit === null || 'orientation' in edit)) {
    throw new ImageRecodeError(
      'invalid-options',
      '`editMetadata` must be an object without `orientation`: the pixels are already upright.',
    );
  }
  const { metadata } = options;
  if (metadata !== undefined && metadata !== 'strip' && metadata !== 'keep' && metadata !== 'keep-with-gps') {
    throw new ImageRecodeError('invalid-options', "`metadata` must be 'strip', 'keep' or 'keep-with-gps'.");
  }
  const { maxBytes } = options;
  if (maxBytes !== undefined && !(Number.isInteger(maxBytes) && maxBytes > 0)) {
    throw new ImageRecodeError('invalid-options', '`maxBytes` must be a whole number above 0.');
  }
  const signal = options.signal as Partial<AbortSignal> | null | undefined;
  if (signal !== undefined && (!signal || typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean')) {
    throw new ImageRecodeError('invalid-options', '`signal` must be an AbortSignal.');
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal.reason });
  }
}

/**
 * Convert an image to WebP, JPEG, AVIF or PNG in the browser.
 *
 * The browser decodes the input (an SVG is drawn at the size of the result,
 * on a page only), and encodes PNG and, where it can, WebP.
 * When it cannot write WebP (Safari returns PNG when asked for it), a small
 * encoder is loaded on demand and does it instead. JPEG is always written by
 * the library's own encoder, loaded on demand too: smaller files, the same in
 * every browser; so is AVIF, which needs WebAssembly with SIMD. Either way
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

  const background = options.background || (to === 'jpeg' ? '#ffffff' : undefined);
  const notes: ConvertWarning[] = [];
  const draw = (resize: ResizeOptions | undefined): Promise<Surface> => drawToCanvas(source, resize, background, to === 'jpeg', signal, notes);
  const surface = await draw(options.resize);
  throwIfAborted(signal);

  if (surface.limited) notes.push('resize-limited');
  // Only the first frame of an animated GIF is drawn.
  if ((await source.slice(0, 3).text()) == 'GIF') notes.push(...(await (await import('./gif/probe.ts')).lost(source)));
  const name = outputName(source, to);
  let encoder: ConvertResult['encoder'];
  /** Wrap the encoded image in a File, with the input's metadata if asked for. */
  const finish = async ({ width, height }: Surface, encoded: Blob, quality: number): Promise<ConvertResult> => {
    const mode = options.metadata;
    const { body, warnings } =
      (mode && mode !== 'strip') || edit
        ? await (await import('./metadata/attach.ts')).attach(source, encoded, mode, width, height, edit)
        : { body: encoded, warnings: [] };
    throwIfAborted(signal);
    const file = new File([body], name, { type: MIME[to] });
    return { file, encoder, warnings: [...notes, ...warnings], width, height, ...(to != 'png' && { quality }) };
  };

  // JPEG and AVIF are written by our own encoders: smaller files, the same bytes in
  // every browser. Where the JPEG worker cannot start, the browser writes the file.
  const client = to === 'jpeg' ? import('./jpeg/client.ts') : to === 'avif' && import('./avif/client.ts');
  const encode = async (surface: Surface, quality: number): Promise<Blob> => {
    encoder = 'own';
    const own = client && (await (await client).encodeSurface(surface, quality, (options as { chroma?: unknown }).chroma, signal));
    if (own) return own;
    const blob = await encodeNative(surface, MIME[to], to === 'png' ? undefined : quality / 100);
    throwIfAborted(signal);
    if (blob) {
      const head = new Uint8Array(await blob.slice(0, SIGNATURE_BYTES).arrayBuffer());
      if (detectFormat(head) === to) return (encoder = 'native'), blob;
    }

    if (to !== 'webp') {
      throw new ImageRecodeError('encode-failed', `This browser could not encode ${MIME[to]}.`);
    }

    // The browser cannot write WebP: use our own encoder.
    const { encodeSurface } = await import('./webp/client.ts');
    return new Blob([(await encodeSurface(surface, quality, signal)) as Uint8Array<ArrayBuffer>]);
  };
  // Within a size: the search of the best quality and size is loaded only then.
  if (options.maxBytes) return (await import('./limit/index.ts')).limit(surface, options as ConvertOptions & { maxBytes: number }, quality, draw, encode, finish);
  return finish(surface, await encode(surface, quality), quality);
}

/** The changed bytes as a file with the name and type of the one they came from. */
function rewrap(source: Blob, bytes: Uint8Array): { file: File } {
  const format = detectFormat(bytes);
  const name = 'name' in source && typeof source.name === 'string' && source.name ? source.name : `image.${format ? EXTENSION[format] : 'bin'}`;
  return { file: new File([bytes as Uint8Array<ArrayBuffer>], name, { type: format ? MIME[format] : source.type }) };
}

/**
 * One input of `convertImages`: the result of `convertImage`, or `error`.
 * `source` is the input as it was given, with its own type (a `File` from a file input).
 */
export type ConvertedItem<S extends Blob = Blob> =
  | ({ source: S; error?: undefined } & ConvertResult)
  | {
      source: S;
      /** Why this input could not be converted. The others still are. */
      error: ImageRecodeError;
      file?: undefined;
      encoder?: undefined;
      warnings?: undefined;
      width?: undefined;
      height?: undefined;
      quality?: undefined;
    };

/**
 * Convert several images with the same options, one at a time and in the
 * order given:
 *
 *     for await (const { source, file, error } of convertImages(input.files, { to: 'webp' })) { ... }
 *
 * An input that fails is reported in its item and the rest go on. Wrong
 * options throw at once, before any work. To stop early, leave the loop or
 * abort the `signal`; an abort makes the loop throw with code 'aborted'.
 */
export function convertImages<S extends Blob>(
  sources: Iterable<S> | ArrayLike<S>,
  options: ConvertOptions,
): AsyncGenerator<ConvertedItem<S>, void, void> {
  checkOptions(options);
  const given = sources as Partial<Iterable<Blob> & ArrayLike<Blob>> | null | undefined;
  if (!given || typeof given === 'string' || (typeof given[Symbol.iterator] !== 'function' && typeof given.length !== 'number')) {
    throw new ImageRecodeError('invalid-options', 'The images must be an array or a FileList.');
  }
  const list = Array.from(sources);
  return (async function* () {
    for (const source of list) {
      try {
        yield { source, ...(await convertImage(source, options)) };
      } catch (cause) {
        const error =
          cause instanceof ImageRecodeError ? cause : new ImageRecodeError('encode-failed', 'The conversion failed.', { cause });
        // A wrong image is this item's problem; wrong options and an abort are everyone's.
        const own = error.code !== 'aborted' && (error.code !== 'invalid-options' || !isBlob(source));
        if (!own) throw error;
        yield { source, error };
      }
    }
  })();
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
  return rewrap(source, bytes);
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
  return rewrap(source, bytes);
}
