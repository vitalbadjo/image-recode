// One conversion, or one batch, at a time with its state, for UI bindings such
// as the React hooks. No framework in here: it can be tested and reused without one.

import { ImageRecodeError } from './errors.ts';
import { convertImage, convertImages, type ConvertOptions, type ConvertResult, type ConvertedItem } from './index.ts';

export type ConvertStatus = 'idle' | 'converting' | 'done' | 'error';

export interface ConversionState {
  /** 'idle' before the first conversion and after `cancel`. */
  status: ConvertStatus;
  /** The last finished conversion; cleared when the next one starts. */
  result: ConvertResult | undefined;
  /** Why the last conversion failed; cleared when the next one starts. */
  error: ImageRecodeError | undefined;
}

export interface Conversion {
  /**
   * Convert an image. A conversion that is still running is cancelled first.
   * Never rejects: resolves with the result, or with `undefined` when the
   * conversion failed (see `error`), was cancelled or was replaced by a newer one.
   */
  convert(source: Blob, options: ConvertOptions): Promise<ConvertResult | undefined>;
  /** Stop the running conversion, if any; the status goes back to 'idle'. */
  cancel(): void;
  /** The state right now. */
  state(): ConversionState;
}

export const IDLE: ConversionState = { status: 'idle', result: undefined, error: undefined };

/**
 * @param notify called with every new state
 * @param run does the work; replaced in tests
 */
export function createConversion(notify: (state: ConversionState) => void, run: typeof convertImage = convertImage): Conversion {
  let state = IDLE;
  let running: AbortController | undefined;
  const set = (next: ConversionState): void => {
    state = next;
    notify(next);
  };
  const stop = (): void => {
    running?.abort();
    running = undefined;
  };

  return {
    state: () => state,
    cancel() {
      if (!running) return;
      stop();
      set(IDLE);
    },
    async convert(source, options) {
      stop();
      const mine = new AbortController();
      running = mine;
      // The caller's own signal still works: it stops this conversion too.
      const outer: AbortSignal | undefined = options?.signal;
      const forward = (): void => mine.abort(outer?.reason);
      if (outer?.aborted) forward();
      else outer?.addEventListener?.('abort', forward, { once: true });
      set({ status: 'converting', result: undefined, error: undefined });
      try {
        const result = await run(source, { ...options, signal: mine.signal });
        if (running !== mine) return undefined; // cancelled or replaced while the last step ran
        running = undefined;
        set({ status: 'done', result, error: undefined });
        return result;
      } catch (cause) {
        if (running !== mine) return undefined;
        running = undefined;
        const error = cause instanceof ImageRecodeError ? cause : new ImageRecodeError('encode-failed', 'The conversion failed.', { cause });
        // Stopped through the caller's signal: that is a cancel, not a failure.
        set(error.code === 'aborted' ? IDLE : { status: 'error', result: undefined, error });
        return undefined;
      } finally {
        outer?.removeEventListener?.('abort', forward);
      }
    },
  };
}

export interface BatchState<S extends Blob = Blob> {
  /**
   * 'idle' before the first batch and after `cancel`; 'done' when every file
   * was tried, also if some of them failed; 'error' when the batch itself
   * could not run (wrong options).
   */
  status: ConvertStatus;
  /** One entry per file tried so far, in the order given. A file that failed has `error` and no `file`. */
  items: ConvertedItem<S>[];
  /** How many files were tried so far: `items.length`. */
  done: number;
  /** How many files the batch has. */
  total: number;
  /** Why the batch could not run. A single file's failure is in its item, not here. */
  error: ImageRecodeError | undefined;
}

export interface Batch<S extends Blob = Blob> {
  /**
   * Convert several images with the same options, one at a time. A batch that
   * is still running is cancelled first. Never rejects: resolves with the
   * items when every file was tried, or with `undefined` when the batch could
   * not run (see `error`), was cancelled or was replaced by a newer one.
   */
  convert(sources: Iterable<S> | ArrayLike<S>, options: ConvertOptions): Promise<ConvertedItem<S>[] | undefined>;
  /** Stop the running batch, if any. The files already converted stay in `items`; the status goes back to 'idle'. */
  cancel(): void;
  /** The state right now. */
  state(): BatchState<S>;
}

// An empty list fits every kind of source.
export const IDLE_BATCH: BatchState<never> = { status: 'idle', items: [], done: 0, total: 0, error: undefined };

/**
 * @param notify called with every new state
 * @param run does the work; replaced in tests
 */
export function createBatch<S extends Blob = Blob>(
  notify: (state: BatchState<S>) => void,
  run: typeof convertImages = convertImages,
): Batch<S> {
  let state: BatchState<S> = IDLE_BATCH;
  let running: AbortController | undefined;
  const set = (next: BatchState<S>): void => {
    state = next;
    notify(next);
  };
  const stop = (): void => {
    running?.abort();
    running = undefined;
  };

  return {
    state: () => state,
    cancel() {
      if (!running) return;
      stop();
      set({ ...state, status: 'idle' });
    },
    async convert(sources, options) {
      stop();
      const mine = new AbortController();
      running = mine;
      const outer: AbortSignal | undefined = options?.signal;
      const forward = (): void => mine.abort(outer?.reason);
      if (outer?.aborted) forward();
      else outer?.addEventListener?.('abort', forward, { once: true });
      let items: ConvertedItem<S>[] = [];
      let total = 0;
      set({ ...IDLE_BATCH, status: 'converting' });
      try {
        // Read the list once, to know how many there are; anything that is not a list is left for `run` to refuse.
        const given = sources as Partial<Iterable<S> & ArrayLike<S>> | null | undefined;
        const list =
          given && typeof given === 'object' && (typeof given[Symbol.iterator] === 'function' || typeof given.length === 'number')
            ? Array.from(sources)
            : sources;
        const iterator = run(list as S[], { ...options, signal: mine.signal });
        total = (list as S[]).length;
        set({ ...state, total });
        for await (const item of iterator) {
          if (running !== mine) return undefined; // cancelled or replaced while this file was finishing
          items = [...items, item];
          set({ status: 'converting', items, done: items.length, total, error: undefined });
        }
        if (running !== mine) return undefined;
        running = undefined;
        set({ status: 'done', items, done: items.length, total, error: undefined });
        return items;
      } catch (cause) {
        if (running !== mine) return undefined;
        running = undefined;
        const error = cause instanceof ImageRecodeError ? cause : new ImageRecodeError('encode-failed', 'The conversion failed.', { cause });
        // Stopped through the caller's signal: a cancel. What is ready stays either way.
        set({ status: error.code === 'aborted' ? 'idle' : 'error', items, done: items.length, total, error: error.code === 'aborted' ? undefined : error });
        return undefined;
      } finally {
        outer?.removeEventListener?.('abort', forward);
      }
    },
  };
}
