// One conversion at a time with its state, for UI bindings such as the React
// hook. No framework in here: it can be tested and reused without one.

import { ImageRecodeError } from './errors.ts';
import { convertImage, type ConvertOptions, type ConvertResult } from './index.ts';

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
