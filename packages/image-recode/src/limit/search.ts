// Find the quality, and if need be the size, at which the result fits into
// `maxBytes`. No canvas in here: the encoders come in as functions, so the
// same search runs in tests and benchmarks on plain pixels.

import { ImageRecodeError } from '../errors.ts';

export interface Picture {
  width: number;
  height: number;
}

export interface LimitJob<P extends Picture, R extends { file: Blob }> {
  limit: number;
  /** The highest quality, the option or its default; undefined for PNG, which has none. */
  ceiling: number | undefined;
  /** `fit: 'cover'` or `'contain'`: the size stays, and the quality may go below 60. */
  exact: boolean;
  /** The image as first drawn. */
  first: P;
  /** The image drawn again from the source, at most this size. */
  draw(width: number, height: number): Promise<P>;
  /** The encoded image, without metadata. */
  encode(picture: P, quality: number): Promise<Blob>;
  /** The result, metadata included: that is what has to fit. */
  finish(picture: P, encoded: Blob, quality: number): Promise<R>;
  /** About 1 MP of tiles taken evenly over a picture above 3 MP, or undefined. */
  tiles(picture: P): P | undefined;
  signal?: AbortSignal | undefined;
}

/** ln(bytes) per quality step, for when only one point is known; the mean of JPEG, WebP and AVIF on photos. */
export const SLOPE = 0.035;
/** Bytes grow with the side to this power. */
export const SIDE_POWER = 1.7;

/**
 * The size at `q` along a straight line through the two known points nearest
 * to it, in ln(size); with one point, along `slope`. Also gives the line's slope.
 */
function along(points: Map<number, number>, q: number, slope: number): [number, number] {
  const [[q1, s1], [q2, s2] = [q1 - 1, s1 * Math.exp(-slope)]] = [...points].sort((a, b) => Math.abs(a[0] - q) - Math.abs(b[0] - q));
  const rate = Math.log(s1 / s2) / (q1 - q2);
  if (!(rate > 1e-3)) return [s1 * Math.exp(slope * (q - q1)), slope];
  return [s1 * Math.exp(rate * (q - q1)), rate];
}

export async function fitBytes<P extends Picture, R extends { file: Blob }>(job: LimitJob<P, R>): Promise<R> {
  const { limit, exact, signal } = job;
  const top = job.ceiling ?? 100;
  // PNG has one setting: only the size can change.
  const bottom = job.ceiling === undefined ? top : exact ? 0 : Math.min(60, top);
  const goal = limit * 0.95;
  let picture = job.first;
  let start = top;
  // Full bytes over the tiles' bytes times the share of the area: learnt from each full pass.
  let bias = 1;
  // Bytes of metadata on top of the image.
  let extra = 0;
  // How fast the bytes fall with the quality: learnt on the way, kept when the size changes.
  let slope = SLOPE;
  // The last size that was too large, and what was known there.
  let larger: [number, Map<number, number>] | undefined;
  for (let round = 0; ; round++) {
    const tiles = job.tiles(picture);
    const share = tiles ? (picture.width * picture.height) / (tiles.width * tiles.height) : 1;
    const probed = new Map<number, number>();
    const full = new Map<number, R>();
    const seen = new Map<number, number>();
    let best: R | undefined;
    const encode = async (on: P, q: number): Promise<Blob> => {
      if (signal?.aborted) throw new ImageRecodeError('aborted', 'The conversion was aborted.', { cause: signal.reason });
      return job.encode(on, q);
    };
    const real = async (q: number): Promise<number> => {
      const encoded = await encode(picture, q);
      const result = await job.finish(picture, encoded, q);
      const bytes = result.file.size;
      extra = bytes - encoded.size;
      if (probed.has(q)) bias = encoded.size / (share * probed.get(q)!);
      full.set(q, result);
      if (bytes <= limit && !(best && best.file.size >= bytes)) best = result;
      return bytes;
    };
    const size = async (q: number): Promise<number> => {
      let bytes = full.get(q)?.file.size;
      if (bytes === undefined) {
        if (tiles) {
          if (!probed.has(q)) probed.set(q, (await encode(tiles, q)).size);
          bytes = share * bias * probed.get(q)! + extra;
        } else bytes = await real(q);
      }
      seen.set(q, bytes);
      return bytes;
    };
    /** The best quality by what is known; below `bottom` when even that is too large. */
    const pick = async (): Promise<number> => {
      seen.clear();
      let low = -1; // highest that fits
      let high = 101; // lowest that does not
      let q = start;
      for (let step = 0; step < 8; step++) {
        const bytes = await size(q);
        if (seen.size > 1) slope = along(seen, q, slope)[1];
        if (bytes <= limit) {
          low = q;
          if (q >= top || bytes >= limit * 0.9) return q;
        } else {
          high = q;
          if (q <= bottom) return bottom - 1;
        }
        if (high - low <= 1) return low;
        // Both sides known: the line between them; else every point, all on one side.
        const known = low < 0 || high > 100 ? seen : new Map([low, high].map((at) => [at, seen.get(at)!]));
        // Through the target along the line of the nearest points; never a quality tried already.
        const [[q1, s1]] = [...known].sort((a, b) => Math.abs(Math.log(a[1] / goal)) - Math.abs(Math.log(b[1] / goal)));
        const [, rate] = along(known, q1 + 1, slope);
        q = Math.round(q1 + Math.log(goal / s1) / rate);
        // Between two known sides, within their middle half: a bent curve then cannot hold the search on one side.
        const margin = low < 0 || high > 100 ? 1 : Math.ceil((high - low) / 4);
        q = Math.min(Math.max(q, low + margin, bottom), high - margin, top);
        // Too large even at the lowest quality, by a slope already measured: smaller at once.
        if (low < 0 && q == bottom && slope != SLOPE && !exact && along(known, bottom, slope)[0] > limit) return bottom - 1;
      }
      return low < 0 ? bottom - 1 : low;
    };

    for (let tries = 0; tries < 4; tries++) {
      const q = await pick();
      if (q < bottom) {
        // Tiles are off by up to a quarter (measured on photos): near the limit, the whole picture decides.
        if (!tiles || full.has(bottom) || along(seen, bottom, slope)[0] > limit * 1.3) break;
        await real(bottom);
        continue;
      }
      const bytes = full.get(q)?.file.size ?? (await real(q));
      if (bytes <= limit && (q >= top || bytes >= limit * 0.9 || (full.get(q + 1)?.file.size ?? 0) > limit)) {
        // Made too small at the highest quality: one step back up, by how the bytes fell between the two sizes.
        if (larger && q >= top && bytes < limit * 0.9) {
          const image = bytes - extra;
          const power = Math.log((along(larger[1], q, slope)[0] - extra) / image) / Math.log(larger[0] / picture.width);
          const width = Math.min(larger[0] - 1, Math.floor(picture.width * ((goal - extra) / image) ** (1 / power)));
          const kept = full.get(q)!;
          if (power > 0 && width > picture.width * 1.02) {
            picture = await job.draw(width, Math.max(1, Math.round((picture.height * width) / picture.width)));
            return (await real(q)) <= limit ? full.get(q)! : kept;
          }
        }
        return full.get(q)!;
      }
    }
    if (best) return best;
    const { width, height } = picture;
    const room = goal - extra;
    if (exact || room <= 0 || width * height <= 1 || round > 8) {
      // Before giving up, the lowest quality at full size: the tiles only guess.
      if (!full.has(bottom) && (await real(bottom)) <= limit) return full.get(bottom)!;
      throw new ImageRecodeError('over-limit', `The image does not fit into ${limit} bytes.`);
    }
    larger = [width, new Map(seen)];
    start = Math.min(Math.max(70, bottom), top);
    const image = along(seen, start, slope)[0] - extra;
    const factor = Math.min(0.95, (room / image) ** (1 / SIDE_POWER));
    picture = await job.draw(Math.max(1, Math.floor(width * factor)), Math.max(1, Math.floor(height * factor)));
  }
}
