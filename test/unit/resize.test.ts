// The library's own shrinking: the filter itself, and the page side that
// reads the pixels, runs the filter and draws the result.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { ImageRecodeError } from '../../src/errors.ts';
import { place, type Surface } from '../../src/native.ts';
import { shrinkHere } from '../../src/resize/client.ts';
import { resample } from '../../src/resize/lanczos.ts';
import { skipsPixels } from '../../src/resize/probe.ts';

/** RGBA picture from a function of the position. */
function picture(w: number, h: number, at: (x: number, y: number) => [number, number, number, number]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(at(x, y), (y * w + x) * 4);
  return data;
}

/** The exact average of the source pixels under each result pixel. */
function areaAverage(src: Uint8ClampedArray, W: number, H: number, w: number, h: number): Float64Array {
  const out = new Float64Array(w * h * 4);
  const fx = W / w;
  const fy = H / h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sum = [0, 0, 0, 0];
      let area = 0;
      for (let sy = Math.floor(y * fy); sy < Math.ceil((y + 1) * fy); sy++) {
        const wy = Math.min(sy + 1, (y + 1) * fy) - Math.max(sy, y * fy);
        for (let sx = Math.floor(x * fx); sx < Math.ceil((x + 1) * fx); sx++) {
          const weight = wy * (Math.min(sx + 1, (x + 1) * fx) - Math.max(sx, x * fx));
          for (let c = 0; c < 4; c++) sum[c] += src[(sy * W + sx) * 4 + c] * weight;
          area += weight;
        }
      }
      for (let c = 0; c < 4; c++) out[(y * w + x) * 4 + c] = sum[c] / area;
    }
  }
  return out;
}

function psnr(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
  return 10 * Math.log10((255 * 255 * a.length) / Math.max(sum, 1e-9));
}

test('a flat colour stays exactly that colour, opaque stays opaque', () => {
  for (const [sw, sh, dw, dh] of [[400, 300, 120, 90], [1000, 7, 3, 1], [5, 3, 1, 1], [64, 64, 9, 31]]) {
    const out = resample(picture(sw, sh, () => [200, 100, 50, 255]), sw, sh, dw, dh);
    assert.equal(out.length, dw * dh * 4);
    for (let i = 0; i < out.length; i += 4) assert.deepEqual([...out.subarray(i, i + 4)], [200, 100, 50, 255], `${sw}x${sh} -> ${dw}x${dh}`);
  }
});

test('one-pixel stripes become an even grey: no pixel is skipped', () => {
  const stripes = picture(800, 80, (x) => (x & 1 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  for (const dw of [240, 100, 37]) {
    const out = resample(stripes, 800, 80, dw, 8);
    let low = 255;
    let high = 0;
    for (let x = 2; x < dw - 2; x++) {
      low = Math.min(low, out[(4 * dw + x) * 4]);
      high = Math.max(high, out[(4 * dw + x) * 4]);
    }
    assert.ok(high - low <= 6 && Math.abs((high + low) / 2 - 127.5) <= 3, `800 -> ${dw}: ${low}..${high}`);
  }
});

test('stays close to an exact area average on a detailed picture', () => {
  let seed = 7;
  const noise = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16) & 255;
  const W = 600;
  const H = 400;
  const src = picture(W, H, (x, y) => {
    const wave = 128 + 100 * Math.sin(x / 9) * Math.cos(y / 13);
    return [wave + (noise() - 128) / 6, (x * 255) / W, (y * 255) / H, 255];
  });
  for (const [w, h] of [[250, 167], [180, 120], [75, 50]]) {
    const closeness = psnr(resample(src, W, H, w, h), areaAverage(src, W, H, w, h));
    assert.ok(closeness > 34, `${W}x${H} -> ${w}x${h}: ${closeness.toFixed(1)} dB`);
  }
});

test('transparent pixels do not darken the edge next to them', () => {
  // Left half fully transparent black, right half opaque red, and a soft edge between them.
  const src = picture(300, 60, (x) => (x < 140 ? [0, 0, 0, 0] : x < 160 ? [255, 0, 0, (x - 140) * 12.75] : [255, 0, 0, 255]));
  const out = resample(src, 300, 60, 45, 9);
  let partial = 0;
  for (let i = 0; i < out.length; i += 4) {
    const [r, g, b, a] = out.subarray(i, i + 4);
    if (a > 0 && a < 255) partial++;
    // Rounding at very low alpha may cost a little; a dark fringe would be far below.
    if (a >= 8) assert.ok(r >= 250 - 255 / a && g <= 4 && b <= 4, `rgba ${r},${g},${b},${a}`);
  }
  assert.ok(partial > 0, 'the soft edge is still soft');
  assert.equal(out[3], 0);
  assert.equal(out[out.length - 1], 255);
});

test('the input is not modified', () => {
  const src = picture(40, 40, (x, y) => [x * 6, y * 6, 9, 255 - x]);
  const copy = src.slice();
  resample(src, 40, 40, 13, 13);
  assert.deepEqual(src, copy);
});

// --- The page side, with a canvas made of plain objects.

interface FakeCanvas {
  width: number;
  height: number;
  pixels?: Uint8ClampedArray;
  getContext(): FakeContext;
}
interface FakeContext {
  canvas: FakeCanvas;
  drawn: unknown[][];
  drawImage(...args: unknown[]): void;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
  putImageData(image: { data: Uint8ClampedArray }): void;
}

const source = picture(120, 80, (x, y) => [x * 2, y * 3, 77, 255]);
let unreadable = false;
function newCanvas(width: number, height: number): Surface['canvas'] {
  const canvas: FakeCanvas = {
    width,
    height,
    getContext: () => context,
  };
  const context: FakeContext = {
    canvas,
    drawn: [],
    drawImage: (...args) => void context.drawn.push(args),
    getImageData: () => {
      if (unreadable) throw new Error('canvas area exceeds the limit');
      return { data: source.slice() };
    },
    putImageData: (image) => void (canvas.pixels = image.data),
  };
  return canvas as unknown as Surface['canvas'];
}
const target = (): FakeContext => (newCanvas(1, 1) as unknown as FakeCanvas).getContext();

class FakeImageData {
  data: Uint8ClampedArray;
  constructor(data: Uint8ClampedArray) {
    this.data = data;
  }
}
const scope = globalThis as { Worker?: unknown; ImageData?: unknown };
const originals = { Worker: scope.Worker, ImageData: scope.ImageData };
afterEach(() => {
  Object.assign(scope, originals);
  unreadable = false;
});
/** A browser in which workers cannot be created: the filter then runs on the main thread. */
function install(): void {
  scope.ImageData = FakeImageData;
  scope.Worker = class {
    constructor() {
      throw new Error('blocked by Content-Security-Policy');
    }
  };
}
const bitmap = {} as ImageBitmap;

test('shrinkHere reads the part that is used, filters it and draws it where the image goes', async () => {
  install();
  const spot = place(120, 80, { width: 60, height: 60, fit: 'contain' });
  const onto = target();
  const drawn = await shrinkHere(bitmap, spot, onto as unknown as Surface['context'], undefined, newCanvas);
  assert.equal(drawn, true);
  assert.equal(onto.drawn.length, 1);
  const [small, dx, dy] = onto.drawn[0] as [FakeCanvas, number, number];
  assert.deepEqual([small.width, small.height, dx, dy], [60, 40, 0, 10]);
  assert.deepEqual(small.pixels, resample(source, 120, 80, 60, 40));
});

test('shrinkHere leaves the work to the browser when the pixels cannot be read', async () => {
  install();
  unreadable = true;
  const onto = target();
  const drawn = await shrinkHere(bitmap, place(120, 80, { width: 30 }), onto as unknown as Surface['context'], undefined, newCanvas);
  assert.equal(drawn, false);
  assert.equal(onto.drawn.length, 0);
});

test('shrinkHere stops on an aborted signal before any filtering', async () => {
  install();
  const controller = new AbortController();
  controller.abort();
  const onto = target();
  await assert.rejects(
    shrinkHere(bitmap, place(120, 80, { width: 30 }), onto as unknown as Surface['context'], controller.signal, newCanvas),
    (error: unknown) => error instanceof ImageRecodeError && error.code === 'aborted',
  );
  assert.equal(onto.drawn.length, 0);
});

test('the check of the browser: an even grey is fine, stripes mean skipped pixels', async () => {
  const scopeAll = globalThis as { createImageBitmap?: unknown };
  const before = scopeAll.createImageBitmap;
  scopeAll.createImageBitmap = async () => ({ close: () => undefined });
  try {
    const browser = (row: (x: number) => number): ((w: number, h: number) => Surface['canvas']) => () =>
      ({
        convertToBlob: async () => new Blob(['png']),
        getContext: () => ({
          fillRect: () => undefined,
          drawImage: () => undefined,
          getImageData: (_x: number, _y: number, w: number) => ({ data: picture(w, 1, (x) => [row(x), row(x), row(x), 255]) }),
        }),
      }) as unknown as Surface['canvas'];
    assert.equal(await skipsPixels(browser(() => 128)), false);
    assert.equal(await skipsPixels(browser((x) => 124 + (x % 3) * 4)), false);
    assert.equal(await skipsPixels(browser((x) => (x % 3 ? 255 : 0))), true);
    assert.equal(await skipsPixels(browser((x) => 90 + (x % 5) * 20)), true);
  } finally {
    scopeAll.createImageBitmap = before;
  }
});
