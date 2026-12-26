// Test images are generated, not stored: deterministic, tiny in the repo and
// free of licensing questions.

export interface TestImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Small deterministic PRNG (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Kind = 'flat' | 'gradient' | 'noise' | 'scene';

/**
 * - flat: one colour (every macroblock can be skipped)
 * - gradient: smooth ramps (prediction does most of the work)
 * - noise: independent random pixels (worst case for the entropy coder)
 * - scene: soft shapes, hard edges, texture and grain, a stand-in for a photo
 */
export function makeImage(kind: Kind, width: number, height: number, seed = 1): TestImage {
  const rnd = random(seed);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      let r: number;
      let g: number;
      let b: number;
      if (kind === 'flat') {
        r = 200;
        g = 100;
        b = 50;
      } else if (kind === 'gradient') {
        r = (x * 255) / Math.max(1, width - 1);
        g = (y * 255) / Math.max(1, height - 1);
        b = ((x + y) * 255) / Math.max(1, width + height - 2);
      } else if (kind === 'noise') {
        r = rnd() * 256;
        g = rnd() * 256;
        b = rnd() * 256;
      } else {
        const sky = 150 + 80 * Math.sin(x / 61) * Math.cos(y / 47);
        const disc = Math.hypot(x - width * 0.3, y - height * 0.4) < Math.min(width, height) * 0.2;
        const stripes = ((x + 2 * y) >> 3) & 1 ? 30 : 0;
        const grain = (rnd() - 0.5) * 24;
        r = (disc ? 230 : sky) + grain;
        g = (disc ? 180 - stripes : sky * 0.8 + 40 * Math.sin(y / 9)) + grain;
        b = (disc ? 60 : 255 - sky * 0.6) + stripes + grain;
      }
      data[i] = Math.max(0, Math.min(255, r));
      data[i + 1] = Math.max(0, Math.min(255, g));
      data[i + 2] = Math.max(0, Math.min(255, b));
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

/** Drop the alpha channel. */
export function toRgb(image: TestImage): Uint8Array {
  const rgb = new Uint8Array(image.width * image.height * 3);
  for (let i = 0, j = 0; i < image.data.length; i += 4) {
    rgb[j++] = image.data[i];
    rgb[j++] = image.data[i + 1];
    rgb[j++] = image.data[i + 2];
  }
  return rgb;
}
