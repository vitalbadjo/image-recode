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

export type Kind = 'flat' | 'gradient' | 'noise' | 'scene' | 'screen';

/**
 * - flat: one colour (every macroblock can be skipped)
 * - gradient: smooth ramps (prediction does most of the work)
 * - noise: independent random pixels (worst case for the entropy coder)
 * - scene: soft shapes, hard edges, texture and grain, a stand-in for a photo
 * - screen: flat panels and lines of small coloured characters, words that repeat, a stand-in for a screenshot
 */
export function makeImage(kind: Kind, width: number, height: number, seed = 1): TestImage {
  const rnd = random(seed);
  if (kind === 'screen') return screen(width, height, rnd);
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

function screen(width: number, height: number, rnd: () => number): TestImage {
  const data = new Uint8Array(width * height * 4);
  // 24 characters of 5x7 dots, and 12 words of 2 to 7 of them.
  const glyphs = Array.from({ length: 24 }, () => Array.from({ length: 35 }, () => rnd() < 0.45));
  const words = Array.from({ length: 12 }, () => Array.from({ length: 2 + Math.floor(rnd() * 6) }, () => Math.floor(rnd() * 24)));
  const inks = [[40, 40, 48], [30, 90, 200], [200, 40, 40], [20, 140, 70]];
  const paint = (x: number, y: number, rgb: number[]): void => {
    if (x >= 0 && y >= 0 && x < width && y < height) data.set([rgb[0]!, rgb[1]!, rgb[2]!, 255], (y * width + x) * 4);
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) paint(x, y, y < 40 ? [52, 60, 84] : x < 180 ? [236, 238, 242] : [255, 255, 255]);
  for (let top = 52; top + 8 < height; top += 14) {
    const ink = inks[Math.floor(rnd() * 4)]!;
    let x = top % 3 === 0 ? 12 : 196;
    while (x < width - 40) {
      for (const g of words[Math.floor(rnd() * 12)]!) {
        for (let i = 0; i < 35; i++) if (glyphs[g]![i]) paint(x + (i % 5), top + Math.floor(i / 5), ink);
        x += 6;
      }
      x += 6;
      if (x > 170 && x < 196) break; // the side panel holds one column of words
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
