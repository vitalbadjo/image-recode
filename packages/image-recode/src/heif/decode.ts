// HEIC in a browser that cannot open it as an image but can decode HEVC
// video (Chrome on a Mac, for one): the container is read here, the coded
// tiles go to the browser's VideoDecoder (WebCodecs), and the picture is put
// together, cropped and turned as the container says (ISO/IEC 23008-12).
// No HEVC decoder of our own: where the browser has none, HEIC is not read.

import { ImageRecodeError } from '../errors.ts';
import { damaged, parseHeif, type Heif, type HeifProperty } from './boxes.ts';

type Canvas = OffscreenCanvas | HTMLCanvasElement;
type Context = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

const unreadable = (why: string, cause?: unknown): ImageRecodeError =>
  new ImageRecodeError('decode-failed', `This browser cannot read HEIC: ${why}.`, { cause });

const canvasOf = (width: number, height: number): [Canvas, Context] => {
  const canvas: Canvas =
    typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
  const context = canvas.getContext('2d') as Context | null;
  if (!(width > 0 && height > 0) || !context) throw new ImageRecodeError('too-large', `The browser could not create a ${width}x${height} canvas.`);
  return [canvas, context];
};

const u32 = (data: Uint8Array, at: number): number => {
  if (at + 4 > data.length) throw damaged();
  return data[at] * 2 ** 24 + ((data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3]);
};

/** The codec name of an HEVC stream from its configuration record (ISO/IEC 14496-15, 8.3.3 and E.3). */
export function hevcCodec(record: Uint8Array): string {
  if (record.length < 23) throw damaged();
  const space = ['', 'A', 'B', 'C'][record[1] >> 6];
  // The 32 compatibility flags are written with their bits in reverse order.
  let flags = 0;
  for (let bit = 0, word = u32(record, 2); bit < 32; bit++) flags = flags * 2 + ((word >>> bit) & 1);
  const constraints = [...record.subarray(6, 12)];
  while (constraints.length && !constraints[constraints.length - 1]) constraints.pop();
  return [
    `hvc1.${space}${record[1] & 31}`,
    flags.toString(16),
    `${record[1] & 32 ? 'H' : 'L'}${record[12]}`,
    ...constraints.map((byte) => byte.toString(16)),
  ].join('.');
}

// The names are those of WebCodecs; TypeScript's list of them is older than the browsers'.
const PRIMARIES: Record<number, string> = { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020', 12: 'smpte432' };
const TRANSFER: Record<number, string> = { 1: 'bt709', 6: 'smpte170m', 8: 'linear', 13: 'iec61966-2-1', 16: 'pq', 18: 'hlg' };
const MATRIX: Record<number, string> = { 0: 'rgb', 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020-ncl' };

/**
 * The red, green and blue of Display P3 as an ICC profile states them: XYZ
 * adapted to D50, the same numbers in Apple's profile and in others.
 */
const P3 = [0.5151, 0.2412, -0.0011, 0.2919, 0.6922, 0.0419, 0.1571, 0.0666, 0.7841];

/** Whether an ICC profile (ICC.1, 7.3 and 10.31) has the primaries of Display P3, whatever its name. */
function isP3(icc: Uint8Array): boolean {
  const tags = new Map<string, number>();
  if (icc.length < 132) return false;
  for (let i = 0, count = u32(icc, 128); i < count && 144 + i * 12 <= icc.length; i++) {
    tags.set(String.fromCharCode(...icc.subarray(132 + i * 12, 136 + i * 12)), u32(icc, 136 + i * 12));
  }
  return ['rXYZ', 'gXYZ', 'bXYZ'].every((tag, c) => {
    const at = tags.get(tag);
    if (at === undefined || at + 20 > icc.length) return false;
    for (let k = 0; k < 3; k++) if (Math.abs((u32(icc, at + 8 + k * 4) | 0) / 65536 - P3[c * 3 + k]) > 0.005) return false;
    return true;
  });
}

/**
 * How the samples turn into colours, from the 'nclx' colour box (ISO/IEC
 * 23008-12, 6.5.5; the numbers are those of ITU-T H.273). The container's
 * word goes before the video stream's own. A picture described only by an
 * ICC profile with the primaries of Display P3, as iPhones write it, is P3
 * with the sRGB curve. What is not said is taken as sRGB, with the matrix and
 * the full range that still pictures use.
 */
export function colours(properties: HeifProperty[]): VideoColorSpaceInit {
  const boxes = properties.filter((one) => one.type === 'colr' && one.data.length > 4);
  const kind = (data: Uint8Array): string => String.fromCharCode(...data.subarray(0, 4));
  const said = boxes.find((one) => kind(one.data) === 'nclx' && one.data.length > 10)?.data;
  const profile = boxes.find((one) => kind(one.data) === 'prof')?.data;
  const code = (at: number): number => (said ? (said[at] << 8) | said[at + 1] : 2);
  return {
    primaries: PRIMARIES[code(4)] ?? (!said && profile && isP3(profile.subarray(4)) ? 'smpte432' : 'bt709'),
    transfer: TRANSFER[code(6)] ?? 'iec61966-2-1',
    matrix: MATRIX[code(8)] ?? 'smpte170m',
    fullRange: said ? said[10] > 127 : true,
  } as VideoColorSpaceInit;
}

const find = (properties: HeifProperty[], type: string): Uint8Array => {
  const property = properties.find((one) => one.type === type);
  if (!property) throw damaged();
  return property.data;
};

/** Decode one item, a coded picture or a grid of them, to a canvas of the item's own size. */
async function decodeItem(heif: Heif, id: number): Promise<[Canvas, Context]> {
  const kind = heif.items.get(id)?.type;
  let tiles = [id];
  let columns = 1;
  let rows = 1;
  let width = 0;
  let height = 0;
  if (kind === 'grid') {
    // Version, flags, rows - 1, columns - 1, then the size of the whole picture.
    const grid = heif.data(id);
    tiles = heif.references(id, 'dimg');
    const wide = grid[1] & 1 ? 4 : 2;
    if (grid.length < 4 + 2 * wide) throw damaged();
    rows = grid[2] + 1;
    columns = grid[3] + 1;
    width = wide > 2 ? u32(grid, 4) : (grid[4] << 8) | grid[5];
    height = wide > 2 ? u32(grid, 8) : (grid[6] << 8) | grid[7];
    if (tiles.length !== rows * columns) throw damaged();
  } else if (kind !== 'hvc1') {
    throw new ImageRecodeError(
      'decode-failed',
      kind === 'av01' ? 'This browser cannot read AVIF.' : `This browser cannot read this file: its picture is stored as '${kind}'.`,
    );
  }

  const size = find(heif.properties(tiles[0]), 'ispe');
  const tileWidth = u32(size, 4);
  const tileHeight = u32(size, 8);
  if (kind !== 'grid') [width, height] = [tileWidth, tileHeight];
  if (width > columns * tileWidth || height > rows * tileHeight) throw damaged();

  if (typeof VideoDecoder !== 'function') throw unreadable('it has no video decoder for web pages (WebCodecs)');
  const [canvas, context] = canvasOf(columns * tileWidth, rows * tileHeight);
  let failure: unknown;
  let drawn = 0;
  const decoder = new VideoDecoder({
    output(frame) {
      // The timestamp is the tile's number.
      const tile = frame.timestamp;
      context.drawImage(frame, (tile % columns) * tileWidth, Math.floor(tile / columns) * tileHeight);
      frame.close();
      drawn++;
    },
    error(error) {
      failure = error;
    },
  });
  try {
    let current: Uint8Array | undefined;
    for (let tile = 0; tile < tiles.length; tile++) {
      const record = find(heif.properties(tiles[tile]), 'hvcC');
      if (heif.items.get(tiles[tile])?.type !== 'hvc1') throw damaged();
      if (record !== current) {
        const config: VideoDecoderConfig = {
          codec: hevcCodec(record),
          description: record,
          codedWidth: tileWidth,
          codedHeight: tileHeight,
          // The tile's own colour box, or the picture's.
          colorSpace: colours([...heif.properties(tiles[tile]), ...heif.properties(id)]),
        };
        const { supported } = await VideoDecoder.isConfigSupported(config);
        if (!supported) throw unreadable('it has no HEVC decoder');
        decoder.configure(config);
        current = record;
      }
      decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: tile, data: heif.data(tiles[tile]) }));
    }
    await decoder.flush();
  } catch (error) {
    if (error instanceof ImageRecodeError) throw error;
    throw unreadable('its video decoder refused the picture', failure ?? error);
  } finally {
    if (decoder.state !== 'closed') decoder.close();
  }
  if (failure || drawn !== tiles.length) throw unreadable('its video decoder refused the picture', failure);
  if (canvas.width === width && canvas.height === height) return [canvas, context];
  // The tiles may reach past the picture's right and bottom edges.
  const cut = canvasOf(width, height);
  cut[1].drawImage(canvas, 0, 0);
  return cut;
}

/** Decode a HEIC file to a bitmap, upright and cropped as its container says. */
export async function decodeHeic(file: Uint8Array): Promise<ImageBitmap> {
  const heif = parseHeif(file);
  const [first, context] = await decodeItem(heif, heif.primary);
  let canvas = first;

  // Transparency is a second picture, in shades of grey, that says it is the alpha of the first.
  for (const id of heif.items.keys()) {
    const says = heif.properties(id).find((property) => property.type === 'auxC');
    if (!says || !heif.references(id, 'auxl').includes(heif.primary)) continue;
    if (!/(auxid:1|auxiliary:alpha)\0/.test(String.fromCharCode(...says.data.subarray(4)))) continue;
    const { width, height } = canvas;
    let alpha = await decodeItem(heif, id);
    if (alpha[0].width !== width || alpha[0].height !== height) {
      const scaled = canvasOf(width, height);
      scaled[1].drawImage(alpha[0], 0, 0, width, height);
      alpha = scaled;
    }
    const pixels = context.getImageData(0, 0, width, height);
    const grey = alpha[1].getImageData(0, 0, width, height).data;
    for (let at = 3; at < grey.length; at += 4) pixels.data[at] = grey[at - 2];
    context.putImageData(pixels, 0, 0);
    break;
  }

  // What the container asks to do with the decoded picture, in its order: crop, turn, mirror.
  for (const { type, data } of heif.properties(heif.primary)) {
    let w = canvas.width;
    let h = canvas.height;
    let next: [Canvas, Context];
    if (type === 'clap') {
      // Clean aperture: width, height and the offsets of its centre from the picture's centre, as fractions.
      const part = (at: number): number => (u32(data, at) | 0) / u32(data, at + 4);
      const cw = Math.round(part(0));
      const ch = Math.round(part(8));
      const left = Math.round(part(16) + (w - cw) / 2);
      const top = Math.round(part(24) + (h - ch) / 2);
      if (!(cw > 0 && ch > 0 && left >= 0 && top >= 0 && left + cw <= w && top + ch <= h)) throw damaged();
      next = canvasOf(cw, ch);
      next[1].drawImage(canvas, -left, -top);
    } else if (type === 'irot') {
      // Quarter turns anticlockwise.
      const turns = data[0] & 3;
      if (!turns) continue;
      if (turns & 1) [w, h] = [h, w];
      next = canvasOf(w, h);
      next[1].translate(w / 2, h / 2);
      next[1].rotate((-turns * Math.PI) / 2);
      next[1].drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    } else if (type === 'imir') {
      // 1: left and right change places; 0: top and bottom. (Files written by macOS confirm the reading.)
      next = canvasOf(w, h);
      if (data[0] & 1) next[1].setTransform(-1, 0, 0, 1, w, 0);
      else next[1].setTransform(1, 0, 0, -1, 0, h);
      next[1].drawImage(canvas, 0, 0);
    } else continue;
    canvas = next[0];
  }
  return createImageBitmap(canvas);
}
