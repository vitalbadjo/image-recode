// The search of `maxBytes` on a model encoder: bytes grow with the area and
// the quality as in photos, with a little noise, so that every case is known.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImageRecodeError } from '../../src/errors.ts';
import { fitBytes, type LimitJob, type Picture } from '../../src/limit/search.ts';

interface Model {
  /** Bytes of a 1 MP picture at quality 80. */
  perMp?: number;
  /** ln(bytes) per quality step. */
  slope?: number;
  /** Bytes grow with the side to this power. */
  power?: number;
  /** Tiles come out this much smaller or larger than the whole picture. */
  tileBias?: number;
  /** Relative noise from one quality to the next, as real encoders have. */
  noise?: number;
  /** Bytes of metadata added by finish. */
  extra?: number;
}

interface Pic extends Picture {
  /** Tiles of this picture. */
  of?: Pic;
}

interface Run {
  passes: { width: number; height: number; quality: number; tile: boolean }[];
  draws: number;
}

function job(
  limit: number,
  options: { width?: number; height?: number; ceiling?: number | undefined; exact?: boolean; signal?: AbortSignal } & Model = {},
): { job: LimitJob<Pic, { file: Blob; quality: number; width: number; height: number }>; run: Run } {
  const { width = 4000, height = 3000, perMp = 400_000, slope = 0.025, power = 1.7, tileBias = 1, noise = 0.02, extra = 0 } = options;
  const run: Run = { passes: [], draws: 0 };
  const bytes = (p: Pic, q: number): number => {
    // Tiles: the bytes per pixel of their picture, off by `tileBias`.
    if (p.of) return Math.max(1, Math.round((bytes(p.of, q) * tileBias * p.width * p.height) / (p.of.width * p.of.height)));
    const mp = (p.width * p.height) / 1e6;
    const wobble = 1 + noise * Math.sin(q * 12.9898 + p.width * 0.37);
    return Math.max(1, Math.round(perMp * mp ** (power / 2) * Math.exp(slope * (q - 80)) * wobble));
  };
  return {
    run,
    job: {
      limit,
      ceiling: 'ceiling' in options ? options.ceiling : 80,
      exact: options.exact ?? false,
      first: { width, height },
      draw: async (w, h) => {
        run.draws++;
        const s = Math.min(w / width, h / height);
        return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
      },
      encode: async (p, q) => {
        run.passes.push({ width: p.width, height: p.height, quality: q, tile: !!p.of });
        return new Blob([new Uint8Array(bytes(p, q))]);
      },
      finish: async (p, encoded, quality) => ({ file: new Blob([encoded, new Uint8Array(extra)]), quality, width: p.width, height: p.height }),
      tiles: (p) => (p.width * p.height > 3e6 ? { width: 1024, height: 1024, of: p } : undefined),
      power: 1.5,
      signal: options.signal,
    },
  };
}

const full = (run: Run): number => run.passes.filter((p) => !p.tile).length;

test('fits at the ceiling: one full pass, at the size and quality asked for', async () => {
  const { job: j, run } = job(10_000_000);
  const result = await fitBytes(j);
  assert.deepEqual([result.quality, result.width, result.height], [80, 4000, 3000]);
  assert.equal(full(run), 1);
  // Above 3 MP the tiles are tried first.
  assert.ok(run.passes[0].tile);
});

test('the quality goes down to 60 first, and the result lands between 90% and 100% of the limit', async () => {
  for (const limit of [2_200_000, 2_600_000, 3_000_000]) {
    const { job: j, run } = job(limit);
    const result = await fitBytes(j);
    assert.ok(result.file.size <= limit && result.file.size >= limit * 0.9, `${result.file.size} for ${limit}`);
    assert.ok(result.quality >= 60 && result.quality < 80);
    assert.equal(run.draws, 0, 'the size stays while the quality is enough');
    assert.ok(full(run) <= 2, `${full(run)} full passes`);
  }
});

test('below 60 the image gets smaller, never larger, with the quality between 60 and the ceiling', async () => {
  for (const limit of [100_000, 300_000, 1_000_000]) {
    const { job: j } = job(limit);
    const result = await fitBytes(j);
    assert.ok(result.file.size <= limit);
    assert.ok(result.width < 4000 && result.height < 3000 && result.quality >= 60 && result.quality <= 80);
    assert.ok(Math.abs(result.width / result.height - 4 / 3) < 0.01);
  }
});

test('a quality option below 60 is the floor too', async () => {
  const { job: j } = job(200_000, { ceiling: 40 });
  const result = await fitBytes(j);
  assert.equal(result.quality, 40);
  assert.ok(result.file.size <= 200_000);
});

test("'cover' and 'contain' keep the size and go below 60; over-limit when even 0 is too large", async () => {
  const { job: j } = job(1_000_000, { exact: true });
  const result = await fitBytes(j);
  assert.deepEqual([result.width, result.height], [4000, 3000]);
  assert.ok(result.quality < 60 && result.file.size <= 1_000_000);
  const { job: tight, run } = job(10_000, { exact: true });
  await assert.rejects(fitBytes(tight), (error: ImageRecodeError) => error.code === 'over-limit');
  assert.equal(run.draws, 0);
  // The lowest quality was tried on the whole picture before giving up, not only on tiles.
  assert.ok(run.passes.some((p) => !p.tile && p.quality === 0));
});

test('a curve bent near quality 0, as the own WebP has under fit contain: the quality just inside the limit', async () => {
  // Bytes measured in Safari 27.2 for a 900x500 'contain'; between them a straight line.
  const curve: [number, number][] = [[0, 6916], [1, 11640], [2, 13168], [3, 14452], [4, 15802], [5, 16924], [8, 19038], [10, 20090], [15, 23266], [20, 26470], [30, 33098], [40, 37362], [60, 47624], [80, 65136]];
  const at = (q: number): number => {
    const i = curve.findIndex(([x]) => x >= q);
    const [[q1, b1], [q2, b2]] = [curve[i - 1] ?? curve[i], curve[i]];
    return Math.round(q1 === q2 ? b1 : b1 + ((b2 - b1) * (q - q1)) / (q2 - q1));
  };
  const { job: j, run } = job(15_000, { exact: true, width: 900, height: 500 });
  j.encode = async (p, q) => {
    run.passes.push({ width: p.width, height: p.height, quality: q, tile: false });
    return new Blob([new Uint8Array(at(q))]);
  };
  const result = await fitBytes(j);
  assert.deepEqual([result.quality, result.file.size], [3, 14452]);
  assert.ok(run.passes.length <= 9, `${run.passes.length} passes`);
});

test('PNG: only the size changes', async () => {
  const { job: j, run } = job(500_000, { ceiling: undefined, slope: 0 });
  const result = await fitBytes(j);
  assert.ok(result.file.size <= 500_000 && result.width < 4000);
  assert.ok(new Set(run.passes.map((p) => p.quality)).size === 1);
});

test('reduced too far at the highest quality: one step back up, still within the limit', async () => {
  for (const power of [1.9, 2.1]) {
    const { job: j, run } = job(60_000, { ceiling: undefined, slope: 0, power, width: 1200, height: 900, perMp: 3_000_000 });
    const result = await fitBytes(j);
    assert.ok(result.file.size <= 60_000 && result.file.size >= 60_000 * 0.85, `power ${power}: ${result.file.size}`);
    assert.ok(run.draws <= 3);
  }
});

test('after the size changes, the curve is kept: one full pass when the side power is as assumed', async () => {
  // Bytes fall as the side to 1.5, the power the search assumes for JPEG: no search for the quality again.
  const { job: j, run } = job(300_000, { power: 1.5, noise: 0 });
  const result = await fitBytes(j);
  assert.ok(result.file.size <= 300_000 && result.file.size >= 270_000, String(result.file.size));
  assert.equal(run.draws, 1);
  assert.equal(run.passes.filter((p) => !p.tile && p.width < 4000).length, 1);
});

test('made smaller twice: the second time by the power measured between the two sizes', async () => {
  // The search assumes 1.5; the bytes fall as the side to 1.1, so the first smaller size is still too large.
  const { job: j, run } = job(150_000, { power: 1.1, noise: 0, perMp: 900_000 });
  const result = await fitBytes(j);
  assert.ok(result.file.size <= 150_000 && result.file.size >= 135_000, String(result.file.size));
  assert.ok(run.draws <= 3, `draws ${run.draws}`);
});

test('metadata counts: the file with it fits; metadata alone larger than the limit is over-limit', async () => {
  const { job: j } = job(400_000, { extra: 60_000 });
  const result = await fitBytes(j);
  assert.ok(result.file.size <= 400_000 && result.file.size >= 360_000, String(result.file.size));
  await assert.rejects(fitBytes(job(50_000, { extra: 60_000 }).job), (error: ImageRecodeError) => error.code === 'over-limit');
});

test('tiles that guess wrong are corrected after the first full pass', async () => {
  for (const tileBias of [0.7, 0.8, 1.15, 1.3]) {
    const { job: j, run } = job(2_800_000, { tileBias });
    const result = await fitBytes(j);
    assert.ok(result.file.size <= 2_800_000, `bias ${tileBias}`);
    assert.ok(full(run) <= 4, `bias ${tileBias}: ${full(run)} full passes`);
  }
});

test('never over the limit, whatever the encoder does', async () => {
  let worst = 0;
  for (let i = 0; i < 400; i++) {
    const r = (n: number): number => ((Math.sin(i * 78.233 + n * 12.9898) * 43758.5453) % 1 + 1) % 1;
    const limit = Math.round(20_000 + r(1) * 3_000_000);
    const options = {
      width: Math.round(200 + r(2) * 6000),
      height: Math.round(200 + r(3) * 5000),
      perMp: 50_000 + r(4) * 900_000,
      slope: 0.005 + r(5) * 0.06,
      power: 1.2 + r(6) * 0.9,
      tileBias: 0.5 + r(7),
      noise: r(8) * 0.15,
      extra: r(9) < 0.3 ? Math.round(r(10) * 30_000) : 0,
      exact: r(11) < 0.2,
      ceiling: r(12) < 0.15 ? undefined : Math.round(30 + r(13) * 70),
    };
    const { job: j, run } = job(limit, options);
    try {
      const result = await fitBytes(j);
      assert.ok(result.file.size <= limit, `case ${i}: ${result.file.size} > ${limit}`);
      worst = Math.max(worst, run.passes.length);
    } catch (error) {
      assert.ok(error instanceof ImageRecodeError && error.code === 'over-limit', `case ${i}: ${String(error)}`);
    }
  }
  assert.ok(worst < 40, `at most ${worst} passes`);
});

test('an abort stops the search between passes', async () => {
  const controller = new AbortController();
  const { job: j, run } = job(100_000, { signal: controller.signal });
  const encode = j.encode;
  j.encode = async (p, q) => {
    if (run.passes.length === 1) controller.abort();
    return encode(p, q);
  };
  await assert.rejects(fitBytes(j), (error: ImageRecodeError) => error.code === 'aborted');
  assert.equal(run.passes.length, 2, "the pass under way finishes, no other starts");
});
