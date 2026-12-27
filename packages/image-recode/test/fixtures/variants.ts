// What happens to pictures on their way to the library: a dark exposure, a soft
// lens, a JPEG on the way, an enlarged screenshot. Written for the tests, from
// what these changes do to pixels; no image library involved.

import type { TestImage } from './synthetic.ts';

function map(image: TestImage, f: (v: number) => number): TestImage {
  const data = image.data.slice();
  for (let i = 0; i < data.length; i++) if ((i & 3) !== 3) data[i] = f(data[i]!);
  return { ...image, data };
}

/** An underexposed night shot: levels down to about a fifth, darker in the shadows. */
export function dark(image: TestImage): TestImage {
  return map(image, (v) => Math.round(255 * 0.22 * (v / 255) ** 1.6));
}

/** A soft picture: the mean of a 7x7 square around each pixel, the edges repeated. */
export function blurred(image: TestImage): TestImage {
  const { width, height, data } = image;
  const out = data.slice();
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let dy = -3; dy <= 3; dy++)
          for (let dx = -3; dx <= 3; dx++) {
            const yy = Math.min(height - 1, Math.max(0, y + dy)), xx = Math.min(width - 1, Math.max(0, x + dx));
            sum += data[(yy * width + xx) * 4 + c]!;
          }
        out[(y * width + x) * 4 + c] = Math.round(sum / 49);
      }
  return { width, height, data: out };
}

/**
 * Through a JPEG: each colour channel in blocks of 8x8, a DCT, the coefficients
 * rounded to steps that grow with frequency (as JPEG's tables do, scaled by
 * quality the usual way), and back. Enough for what a re-saved file looks like
 * to the encoder: smooth blocks with few levels, ringing near edges.
 */
export function throughJpeg(image: TestImage, quality: number): TestImage {
  const { width, height, data } = image;
  const out = data.slice();
  const scale = quality < 50 ? 5000 / quality : 200 - 2 * quality;
  const basis = Array.from({ length: 8 }, (_, k) => Array.from({ length: 8 }, (_, n) => (k ? Math.sqrt(2 / 8) : Math.sqrt(1 / 8)) * Math.cos(((2 * n + 1) * k * Math.PI) / 16)));
  const block = new Float64Array(64), coeff = new Float64Array(64);
  for (let by = 0; by < height; by += 8)
    for (let bx = 0; bx < width; bx += 8)
      for (let c = 0; c < 3; c++) {
        for (let y = 0; y < 8; y++)
          for (let x = 0; x < 8; x++) block[y * 8 + x] = data[(Math.min(height - 1, by + y) * width + Math.min(width - 1, bx + x)) * 4 + c]! - 128;
        for (let u = 0; u < 8; u++)
          for (let v = 0; v < 8; v++) {
            let s = 0;
            for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) s += basis[u]![y]! * basis[v]![x]! * block[y * 8 + x]!;
            const step = Math.max(1, Math.round(((10 + 4 * (u + v)) * scale) / 100));
            coeff[u * 8 + v] = Math.round(s / step) * step;
          }
        for (let y = 0; y < 8 && by + y < height; y++)
          for (let x = 0; x < 8 && bx + x < width; x++) {
            let s = 0;
            for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) s += basis[u]![y]! * basis[v]![x]! * coeff[u * 8 + v]!;
            out[((by + y) * width + bx + x) * 4 + c] = Math.min(255, Math.max(0, Math.round(s + 128)));
          }
      }
  return { width, height, data: out };
}

/** Enlarged by a factor: `smooth` blends the four nearest pixels, as a browser zooming a page does; else each pixel becomes a square. */
export function enlarged(image: TestImage, factor: number, smooth: boolean): TestImage {
  const w = Math.round(image.width * factor), h = Math.round(image.height * factor);
  const data = new Uint8Array(w * h * 4);
  const at = (x: number, y: number, c: number) => image.data[(Math.min(image.height - 1, y) * image.width + Math.min(image.width - 1, x)) * 4 + c]!;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < 4; c++) {
        let v: number;
        if (smooth) {
          const sx = Math.max(0, (x + 0.5) / factor - 0.5), sy = Math.max(0, (y + 0.5) / factor - 0.5);
          const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
          v = (1 - fy) * ((1 - fx) * at(x0, y0, c) + fx * at(x0 + 1, y0, c)) + fy * ((1 - fx) * at(x0, y0 + 1, c) + fx * at(x0 + 1, y0 + 1, c));
        } else {
          v = at(Math.floor(x / factor), Math.floor(y / factor), c);
        }
        data[(y * w + x) * 4 + c] = Math.round(v);
      }
  return { width: w, height: h, data };
}

/**
 * A smooth photo, the kind that looked drawn to the encoder of 0.3.0: a sky
 * that darkens upwards, soft round shapes and a horizon, and a little grain
 * (one level, as a camera leaves after its own noise reduction). Deterministic.
 */
export function smoothPhoto(width: number, height: number, seed = 7): TestImage {
  let a = seed >>> 0;
  const rnd = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const blobs = Array.from({ length: 6 }, () => [rnd() * width, (0.3 + 0.6 * rnd()) * height, (0.05 + 0.12 * rnd()) * width, rnd() * 60 - 30] as const);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const t = y / height;
      let r = 70 + 110 * t, g = 110 + 90 * t, b = 170 + 50 * t;
      if (y > height * (0.7 + 0.05 * Math.sin(x / 37))) {
        r = 60 + 30 * t;
        g = 80 + 20 * t;
        b = 50 + 10 * t;
      }
      for (const [cx, cy, radius, shade] of blobs) {
        const d = Math.hypot(x - cx, y - cy) / radius;
        if (d < 1) {
          const k = (1 - d * d) * 0.8;
          r += k * shade;
          g += k * shade * 0.8;
          b += k * shade * 0.5;
        }
      }
      const grain = rnd() < 0.5 ? 0 : rnd() < 0.5 ? -1 : 1;
      const i = (y * width + x) * 4;
      data[i] = Math.round(Math.min(255, Math.max(0, r + grain)));
      data[i + 1] = Math.round(Math.min(255, Math.max(0, g + grain)));
      data[i + 2] = Math.round(Math.min(255, Math.max(0, b + grain)));
      data[i + 3] = 255;
    }
  return { width, height, data };
}
