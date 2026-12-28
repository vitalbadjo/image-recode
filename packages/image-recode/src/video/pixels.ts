// A decoded frame as a picture of the output size: turned upright, cut and
// scaled as the placement says. Runs in the worker, or on the main thread
// when there is none.
//
// SDR: the browser draws the frame on a canvas of the output size.
// HDR whose planes can be read: colour.ts turns them into sRGB at a few
// times the output size, then Lanczos-3 (resize/lanczos.ts) to the size.
// HDR whose planes cannot be read: drawn by the browser on a canvas, in
// linear light at 16 bits where it can, and the browser's curve undone.

import { resample } from '../resize/lanczos.ts';
import type { Placement } from '../gif/place.ts';
import { convertPlanes, measureCurve, rampPlanes, RAMP_WIDTH, readsFormat, undoCurve, type Curve, type Transfer } from './colour.ts';

type Canvas = Uint32Array;

export interface Shape {
  /** Clockwise turn for display. */
  rotation: number;
  /** Where the upright picture goes, in its own pixels. */
  spot: Placement;
  /** HDR transfer, when the file says. */
  transfer: Transfer | null;
  fullRange: boolean;
}

/** The 2D context options and readback this file needs, beyond what every type library knows. */
type Context = OffscreenCanvasRenderingContext2D;
interface Wide {
  colorType?: 'float16' | 'unorm8';
  colorSpace?: string;
}
type Read = (x: number, y: number, w: number, h: number, settings?: { pixelFormat?: string }) => ImageData;

function context(width: number, height: number, wide: boolean): Context {
  const canvas = new OffscreenCanvas(width, height);
  const options: Wide = wide ? { colorType: 'float16', colorSpace: 'srgb-linear' } : {};
  const g = canvas.getContext('2d', options as unknown as CanvasRenderingContext2DSettings) as Context | null;
  if (!g) throw new Error('No 2D canvas.');
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  return g;
}

/** RGBA of the canvas: 16-bit floats (0..1, linear) on a wide canvas, else bytes. */
function read(g: Context, width: number, height: number, wide: boolean): ArrayLike<number> {
  const get = g.getImageData.bind(g) as Read;
  return wide ? get(0, 0, width, height, { pixelFormat: 'rgba-float16' }).data : get(0, 0, width, height).data;
}

let wideKnown: boolean | null = null;

/** Whether this browser draws on a linear 16-bit canvas and reads it back as such. */
function wideCanvas(): boolean {
  if (wideKnown !== null) return wideKnown;
  try {
    const g = context(1, 1, true);
    const attributes = (g as unknown as { getContextAttributes(): Wide }).getContextAttributes();
    const data = (g.getImageData.bind(g) as Read)(0, 0, 1, 1, { pixelFormat: 'rgba-float16' }).data as unknown;
    wideKnown = attributes.colorType === 'float16' && attributes.colorSpace === 'srgb-linear' && !(data instanceof Uint8ClampedArray);
  } catch {
    wideKnown = false;
  }
  return wideKnown;
}

/**
 * Draw `source` (w × h as stored) on `g`, turned and placed. Browsers draw a
 * frame much larger than the canvas with too few samples (shimmering
 * detail, noise that costs bytes), so it is first halved, step by step, on
 * a canvas of the same kind: at exactly half, drawing averages 2×2 pixels.
 */
function place(g: Context, source: CanvasImageSource, w: number, h: number, shape: Shape, wide = false): void {
  const { spot, rotation } = shape;
  // Output pixels per pixel of the source as given, and of what is drawn last.
  const first = spot.dw / spot.sw;
  let scale = first;
  while (scale < 0.5 && w > 1 && h > 1) {
    const hw = Math.max(1, Math.round(w / 2));
    const hh = Math.max(1, Math.round(h / 2));
    const half = context(hw, hh, wide);
    half.drawImage(source, 0, 0, hw, hh);
    source = half.canvas;
    scale *= w / hw;
    w = hw;
    h = hh;
  }
  const turned = rotation === 90 || rotation === 270;
  const uw = turned ? h : w;
  const uh = turned ? w : h;
  g.save();
  g.beginPath();
  g.rect(spot.dx, spot.dy, spot.dw, spot.dh);
  g.clip();
  g.translate(spot.dx - spot.sx * first + (uw * scale) / 2, spot.dy - spot.sy * first + (uh * scale) / 2);
  g.rotate((rotation * Math.PI) / 180);
  g.drawImage(source, (-w * scale) / 2, (-h * scale) / 2, w * scale, h * scale);
  g.restore();
}

/** Bytes of a canvas (RGBA) as a picture: margins transparent (0), the rest opaque. */
function picture(bytes: ArrayLike<number>, count: number, spot: Placement): Canvas {
  const out = new Uint32Array(count);
  const u8 = bytes as Uint8ClampedArray;
  const words = new Uint32Array(u8.buffer, u8.byteOffset, count);
  for (let p = 0; p < count; p++) {
    const x = p % spot.width;
    const y = (p - x) / spot.width;
    out[p] = x < spot.dx || y < spot.dy || x >= spot.dx + spot.dw || y >= spot.dy + spot.dh ? 0 : (words[p] | 0xff000000) >>> 0;
  }
  return out;
}

/** Milliseconds spent here since the last `takeSpent`: colours turned into sRGB, and the picture scaled and placed. */
const spent = { colour: 0, resize: 0 };
export function takeSpent(): { colour: number; resize: number } {
  const taken = { ...spent };
  spent.colour = spent.resize = 0;
  return taken;
}
const now = (): number => performance.now();

const curves = new Map<string, Curve | null>();

/** The browser's HDR curve for this transfer and canvas, measured on a ramp of known values. */
function curveFor(transfer: Transfer, wide: boolean): Curve | null {
  const key = transfer + wide;
  if (curves.has(key)) return curves.get(key)!;
  let curve: Curve | null;
  try {
    const frame = new VideoFrame(rampPlanes(), {
      format: 'I420P10' as VideoPixelFormat,
      codedWidth: RAMP_WIDTH,
      codedHeight: 2,
      timestamp: 0,
      colorSpace: { primaries: 'bt2020' as VideoColorPrimaries, transfer: transfer as VideoTransferCharacteristics, matrix: 'bt2020-ncl' as VideoMatrixCoefficients, fullRange: false },
    });
    const g = context(RAMP_WIDTH, 2, wide);
    g.drawImage(frame, 0, 0);
    frame.close();
    const data = read(g, RAMP_WIDTH, 1, wide);
    const row = new Float32Array(RAMP_WIDTH);
    for (let i = 0; i < RAMP_WIDTH; i++) {
      const v = Number(data[i * 4 + 1]);
      row[i] = wide ? v : linear(v);
    }
    curve = measureCurve(row);
  } catch {
    curve = null;
  }
  curves.set(key, curve);
  return curve;
}

const linear = (v: number): number => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

/** The frame as a picture, and whether it is HDR drawn with the browser's own colours; the frame is closed. */
export async function framePicture(frame: VideoFrame, shape: Shape): Promise<{ canvas: Canvas; browserColours: boolean }> {
  const { spot, transfer } = shape;
  const count = spot.width * spot.height;
  try {
    // The file decides before the frame: Safari 27.2 hands over the HLG codes of an iPhone video
    // unchanged (8-bit NV12, full range) but labelled BT.709 with the sRGB curve.
    const hdr = transfer ?? hdrOf(frame);
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    if (hdr && readsFormat(frame.format)) return { canvas: await fromPlanes(frame, hdr, shape), browserColours: false };
    if (hdr) {
      const wide = wideCanvas();
      const curve = curveFor(hdr, wide);
      if (curve) {
        let t = now();
        const g = context(spot.width, spot.height, wide);
        place(g, frame, w, h, shape, wide);
        const drawn = read(g, spot.width, spot.height, wide);
        spent.resize += now() - t;
        t = now();
        const turned = undoCurve(drawn, wide, count, curve, hdr);
        const out = picture(new Uint8Array(turned.buffer), count, spot);
        spent.colour += now() - t;
        return { canvas: out, browserColours: false };
      }
    }
    const t = now();
    const g = context(spot.width, spot.height, false);
    place(g, frame, w, h, shape);
    const out = picture(read(g, spot.width, spot.height, false), count, spot);
    spent.resize += now() - t;
    return { canvas: out, browserColours: hdr !== null };
  } finally {
    frame.close();
  }
}

/** A picture drawn from a source the browser shows upright already (a <video>). */
export function drawnPicture(source: CanvasImageSource, w: number, h: number, spot: Placement): Canvas {
  const t = now();
  const g = context(spot.width, spot.height, false);
  place(g, source, w, h, { rotation: 0, spot, transfer: null, fullRange: false });
  const out = picture(read(g, spot.width, spot.height, false), spot.width * spot.height, spot);
  spent.resize += now() - t;
  return out;
}

function hdrOf(frame: VideoFrame): Transfer | null {
  // Names newer than some type libraries.
  const t = frame.colorSpace?.transfer as string | null | undefined;
  return t === 'hlg' || t === 'pq' ? t : null;
}

async function fromPlanes(frame: VideoFrame, transfer: Transfer, shape: Shape): Promise<Canvas> {
  const { spot, rotation } = shape;
  const rect = frame.visibleRect!;
  const width = rect.width;
  const height = rect.height;
  let t = now();
  const data = new Uint8Array(frame.allocationSize());
  const layout = await frame.copyTo(data);
  const turned = rotation === 90 || rotation === 270;
  // Blocks averaged first: down to about twice the output size, then Lanczos.
  const factor = Math.max(1, Math.floor(spot.sw / spot.dw / 2));
  const fullRange = frame.colorSpace?.fullRange ?? shape.fullRange;
  const small = convertPlanes({ format: frame.format!, data, layout: layout as { offset: number; stride: number }[], width, height, fullRange }, transfer, factor);
  spent.colour += now() - t;
  t = now();
  const rotated = turn(small.canvas, small.width, small.height, rotation);
  const rw = turned ? small.height : small.width;
  const rh = turned ? small.width : small.height;
  // The placement in the small picture's pixels.
  const sx = Math.max(0, Math.floor(spot.sx / factor));
  const sy = Math.max(0, Math.floor(spot.sy / factor));
  const sw = Math.min(rw - sx, Math.max(1, Math.round(spot.sw / factor)));
  const sh = Math.min(rh - sy, Math.max(1, Math.round(spot.sh / factor)));
  const part = new Uint8Array(sw * sh * 4);
  const bytes = new Uint8Array(rotated.buffer);
  for (let y = 0; y < sh; y++) part.set(bytes.subarray(((sy + y) * rw + sx) * 4, ((sy + y) * rw + sx + sw) * 4), y * sw * 4);
  const scaled = new Uint32Array(resample(part, sw, sh, spot.dw, spot.dh).buffer);
  const out = new Uint32Array(spot.width * spot.height);
  for (let y = 0; y < spot.dh; y++) {
    for (let x = 0; x < spot.dw; x++) out[(spot.dy + y) * spot.width + spot.dx + x] = (scaled[y * spot.dw + x] | 0xff000000) >>> 0;
  }
  spent.resize += now() - t;
  return out;
}

/** Turn a picture clockwise by 0, 90, 180 or 270 degrees. */
export function turn(src: Canvas, w: number, h: number, rotation: number): Canvas {
  if (!rotation) return src;
  const out = new Uint32Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = src[y * w + x];
      if (rotation === 90) out[x * h + (h - 1 - y)] = v;
      else if (rotation === 180) out[(h - 1 - y) * w + (w - 1 - x)] = v;
      else out[(w - 1 - x) * h + y] = v;
    }
  }
  return out;
}
