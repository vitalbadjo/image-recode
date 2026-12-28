// The video track of an MP4 or QuickTime (MOV) file, read from ISO/IEC
// 14496-12 (the ISO base media file format), ISO/IEC 14496-15 (avcC, hvcC),
// the AV1 ISOBMFF binding (av1C) and the VP codec ISOBMFF binding (vpcC),
// plus the QuickTime 'nclc' colour box. The file is read in pieces: box
// headers at the top level, then the whole 'moov' and each 'moof', never the
// coded pictures until they are decoded.

import { ImageRecodeError } from '../errors.ts';
import { hevcCodec } from '../heif/codec.ts';

/** Where the bytes come from: a Blob, or bytes in memory for the tests. */
export interface Source {
  size: number;
  read(at: number, length: number): Promise<Uint8Array>;
}

export const blobSource = (blob: Blob): Source => ({
  size: blob.size,
  read: async (at, length) => new Uint8Array(await blob.slice(at, at + length).arrayBuffer()),
});

export interface Sample {
  /** Place and size of the coded picture in the file. */
  offset: number;
  size: number;
  /** When it is shown, in seconds from the start of the presentation (edit list applied). */
  time: number;
  key: boolean;
}

export interface Colour {
  /** ITU-T H.273 numbers. */
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean | null;
}

export interface VideoTrack {
  /** For WebCodecs, e.g. 'avc1.64001f'. */
  codec: string;
  description: Uint8Array | undefined;
  /** Coded size, before the turn. */
  width: number;
  height: number;
  /** Clockwise turn for display: 0, 90, 180 or 270. */
  rotation: number;
  colour: Colour | null;
  /** Seconds. */
  duration: number;
  /** In decode order. */
  samples: Sample[];
}

/** The most 'moov' or 'moof' bytes read at once. */
const MAX_BOX = 64 * 1024 * 1024;

const damaged = (what: string): ImageRecodeError => new ImageRecodeError('decode-failed', `This video file is damaged or cut short (${what}).`);

const text = (b: Uint8Array, at: number): string => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** Bytes with bounds checks: reading past the end is damage. */
class View {
  readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  need(at: number, n: number): void {
    if (at < 0 || at + n > this.b.length) throw damaged('a box ends early');
  }
  u8(at: number): number {
    this.need(at, 1);
    return this.b[at];
  }
  u16(at: number): number {
    this.need(at, 2);
    return (this.b[at] << 8) | this.b[at + 1];
  }
  u32(at: number): number {
    this.need(at, 4);
    return ((this.b[at] << 24) | (this.b[at + 1] << 16) | (this.b[at + 2] << 8) | this.b[at + 3]) >>> 0;
  }
  i32(at: number): number {
    return this.u32(at) | 0;
  }
  u64(at: number): number {
    return this.u32(at) * 2 ** 32 + this.u32(at + 4);
  }
  i64(at: number): number {
    return (this.u32(at) | 0) * 2 ** 32 + this.u32(at + 4);
  }
}

interface Box {
  type: string;
  /** Where the content starts and ends. */
  start: number;
  end: number;
}

/** The boxes inside [start, end) of `v`. */
function boxes(v: View, start: number, end: number): Box[] {
  const out: Box[] = [];
  for (let at = start; at + 8 <= end; ) {
    let size = v.u32(at);
    let head = 8;
    if (size === 1) {
      size = v.u64(at + 8);
      head = 16;
    } else if (size === 0) size = end - at;
    if (size < head || at + size > end) throw damaged('a box is larger than its parent');
    out.push({ type: text(v.b, at + 4), start: at + head, end: at + size });
    at += size;
  }
  return out;
}

const child = (v: View, parent: Box, type: string): Box | undefined => boxes(v, parent.start, parent.end).find((b) => b.type === type);

const hex = (n: number): string => n.toString(16).padStart(2, '0');
const two = (n: number): string => String(n).padStart(2, '0');

/** The sample entry: codec name for WebCodecs, its configuration, size and colour. */
function entry(v: View, e: Box): Pick<VideoTrack, 'codec' | 'description' | 'width' | 'height' | 'colour'> {
  const width = v.u16(e.start + 24);
  const height = v.u16(e.start + 26);
  let codec = '';
  let description: Uint8Array | undefined;
  let colour: Colour | null = null;
  for (const b of boxes(v, e.start + 78, e.end)) {
    const body = v.b.subarray(b.start, b.end);
    if (b.type === 'avcC') {
      if (b.end - b.start < 4) throw damaged(b.type);
      codec = `${e.type}.${hex(body[1])}${hex(body[2])}${hex(body[3])}`;
      description = body;
    } else if (b.type === 'hvcC') {
      if (b.end - b.start < 23) throw damaged(b.type);
      codec = e.type + hevcCodec(body).slice(4);
      description = body;
    } else if (b.type === 'av1C') {
      if (b.end - b.start < 4) throw damaged(b.type);
      const bits = body[2] & 0x40 ? (body[2] & 0x20 ? 12 : 10) : 8;
      codec = `av01.${body[1] >> 5}.${two(body[1] & 31)}${body[2] & 0x80 ? 'H' : 'M'}.${two(bits)}`;
      description = body;
    } else if (b.type === 'vpcC') {
      // A full box: version, flags, then profile, level, bit depth and the rest.
      if (b.end - b.start < 12) throw damaged(b.type);
      codec = `vp09.${two(body[4])}.${two(body[5])}.${two(body[6] >> 4)}`;
      colour ??= { primaries: body[7], transfer: body[8], matrix: body[9], fullRange: (body[6] & 1) === 1 };
    } else if (b.type === 'colr') {
      const kind = text(v.b, b.start);
      if (kind === 'nclx' || kind === 'nclc') {
        colour = { primaries: v.u16(b.start + 4), transfer: v.u16(b.start + 6), matrix: v.u16(b.start + 8), fullRange: kind === 'nclx' ? (v.u8(b.start + 10) & 0x80) !== 0 : null };
      }
    }
  }
  if (!codec) throw new ImageRecodeError('decode-failed', `This video is coded as '${e.type}', which this library cannot read.`);
  return { codec, description, width, height, colour };
}

/** Clockwise turn from the track matrix: a, b, c, d of [a b u; c d v; x y w]. */
function rotation(a: number, b: number): number {
  const angle = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  return ((Math.round(angle / 90) * 90) % 360 + 360) % 360;
}

interface Defaults {
  duration: number;
  size: number;
  flags: number;
}

/** Key picture: not a non-sync sample, and depending on no other (ISO/IEC 14496-12, 8.8.3.1). */
const keyFlags = (flags: number): boolean => (flags & 0x10000) === 0 && ((flags >> 24) & 3) !== 1;

/** Whether the first bytes are those of an MP4 or QuickTime file. */
export async function isMp4(source: Source): Promise<boolean> {
  if (source.size < 12) return false;
  const head = await source.read(0, 12);
  return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(text(head, 4));
}

/**
 * Read the first video track. Throws decode-failed for a damaged file, and
 * returns null for a file that is not MP4 or QuickTime at all.
 */
export async function readMp4(source: Source): Promise<VideoTrack | null> {
  if (!(await isMp4(source))) return null;
  // Top-level boxes, by their headers.
  let moov: Uint8Array | null = null;
  const moofs: [number, Uint8Array][] = [];
  for (let at = 0; at + 8 <= source.size; ) {
    const head = new View(await source.read(at, Math.min(16, source.size - at)));
    let size = head.u32(0);
    let skip = 8;
    if (size === 1) {
      size = head.u64(8);
      skip = 16;
    } else if (size === 0) size = source.size - at;
    const type = text(head.b, 4);
    if (size < skip) throw damaged('a box has no size');
    // A file cut short: what is there is read, the rest is missing.
    const end = Math.min(at + size, source.size);
    if (type === 'moov' || type === 'moof') {
      if (end - at > MAX_BOX) throw new ImageRecodeError('too-large', 'The index of this video is larger than this library reads.');
      const bytes = await source.read(at, end - at);
      if (type === 'moov') moov = bytes;
      else moofs.push([at, bytes]);
    }
    at += size;
  }
  if (!moov) throw damaged('no movie box');

  const v = new View(moov);
  const top = boxes(v, 8, moov.length);
  const mvhd = top.find((b) => b.type === 'mvhd');
  if (!mvhd) throw damaged('no movie header');
  const movieScale = v.u32(mvhd.start + (v.u8(mvhd.start) ? 20 : 12)) || 1;
  const trex = new Map<number, Defaults>();
  const mvex = top.find((b) => b.type === 'mvex');
  if (mvex) {
    for (const b of boxes(v, mvex.start, mvex.end)) {
      if (b.type === 'trex') trex.set(v.u32(b.start + 4), { duration: v.u32(b.start + 12), size: v.u32(b.start + 16), flags: v.u32(b.start + 20) });
    }
  }

  for (const trak of top.filter((b) => b.type === 'trak')) {
    const mdia = child(v, trak, 'mdia');
    const hdlr = mdia && child(v, mdia, 'hdlr');
    if (!mdia || !hdlr || text(v.b, hdlr.start + 8) !== 'vide') continue;
    const tkhd = child(v, trak, 'tkhd');
    const mdhd = child(v, mdia, 'mdhd');
    const minf = child(v, mdia, 'minf');
    const stbl = minf && child(v, minf, 'stbl');
    if (!tkhd || !mdhd || !stbl) throw damaged('a track has no tables');
    const longHeader = v.u8(tkhd.start) === 1;
    const trackId = v.u32(tkhd.start + (longHeader ? 20 : 12));
    const matrix = tkhd.start + (longHeader ? 52 : 40);
    const turn = rotation(v.i32(matrix), v.i32(matrix + 4));
    const scale = v.u32(mdhd.start + (v.u8(mdhd.start) ? 20 : 12));
    if (!scale) throw damaged('no time scale');

    const table = (type: string): Box | undefined => child(v, stbl, type);
    const stsd = table('stsd');
    if (!stsd) throw damaged('no sample description');
    const first = boxes(v, stsd.start + 8, stsd.end)[0];
    if (!first) throw damaged('no sample description');
    const described = entry(v, first);

    // Decode times, composition offsets, sizes, chunks, key pictures.
    const decodeTimes: number[] = [];
    const stts = table('stts');
    if (stts) {
      let t = 0;
      for (let i = 0, n = v.u32(stts.start + 4); i < n; i++) {
        const count = v.u32(stts.start + 8 + i * 8);
        const delta = v.u32(stts.start + 12 + i * 8);
        if (decodeTimes.length + count > 1e6) throw new ImageRecodeError('too-large', 'This video has more pictures than this library reads.');
        for (let k = 0; k < count; k++, t += delta) decodeTimes.push(t);
      }
    }
    const count = decodeTimes.length;
    const offsets = new Float64Array(count);
    const ctts = table('ctts');
    if (ctts) {
      for (let i = 0, s = 0, n = v.u32(ctts.start + 4); i < n && s < count; i++) {
        const c = v.u32(ctts.start + 8 + i * 8);
        const o = v.i32(ctts.start + 12 + i * 8);
        for (let k = 0; k < c && s < count; k++) offsets[s++] = o;
      }
    }
    const sizes = new Float64Array(count);
    const stsz = table('stsz');
    const stz2 = table('stz2');
    if (stsz) {
      const fixed = v.u32(stsz.start + 4);
      for (let i = 0; i < count; i++) sizes[i] = fixed || v.u32(stsz.start + 12 + i * 4);
    } else if (stz2) {
      const bits = v.u8(stz2.start + 7);
      for (let i = 0; i < count; i++) {
        sizes[i] = bits === 4 ? (v.u8(stz2.start + 12 + (i >> 1)) >> (i & 1 ? 0 : 4)) & 15 : bits === 8 ? v.u8(stz2.start + 12 + i) : v.u16(stz2.start + 12 + i * 2);
      }
    } else if (count) throw damaged('no sample sizes');
    const chunkOffsets: number[] = [];
    const stco = table('stco');
    const co64 = table('co64');
    if (stco) for (let i = 0, n = v.u32(stco.start + 4); i < n; i++) chunkOffsets.push(v.u32(stco.start + 8 + i * 4));
    else if (co64) for (let i = 0, n = v.u32(co64.start + 4); i < n; i++) chunkOffsets.push(v.u64(co64.start + 8 + i * 8));
    const places = new Float64Array(count);
    const stsc = table('stsc');
    if (count && (!stsc || !chunkOffsets.length)) throw damaged('no chunk table');
    if (stsc) {
      const runs = v.u32(stsc.start + 4);
      for (let r = 0, s = 0; r < runs && s < count; r++) {
        const firstChunk = v.u32(stsc.start + 8 + r * 12) - 1;
        const perChunk = v.u32(stsc.start + 12 + r * 12);
        const lastChunk = r + 1 < runs ? v.u32(stsc.start + 20 + r * 12) - 1 : chunkOffsets.length;
        for (let c = firstChunk; c < lastChunk && s < count; c++) {
          if (c < 0 || c >= chunkOffsets.length) throw damaged('a chunk is missing');
          let at = chunkOffsets[c];
          for (let k = 0; k < perChunk && s < count; k++, s++) {
            places[s] = at;
            at += sizes[s];
          }
        }
      }
    }
    const stss = table('stss');
    const keys = new Set<number>();
    if (stss) for (let i = 0, n = v.u32(stss.start + 4); i < n; i++) keys.add(v.u32(stss.start + 8 + i * 4) - 1);

    // Pictures in fragments.
    const media: { decode: number; offset: number; at: number; size: number; key: boolean }[] = [];
    for (let i = 0; i < count; i++) media.push({ decode: decodeTimes[i], offset: offsets[i], at: places[i], size: sizes[i], key: stss ? keys.has(i) : true });
    let clock = count ? decodeTimes[count - 1] + (decodeTimes[count - 1] - (decodeTimes[count - 2] ?? 0)) : 0;
    const base = trex.get(trackId) ?? { duration: 0, size: 0, flags: 0 };
    for (const [moofAt, bytes] of moofs) {
      const m = new View(bytes);
      for (const traf of boxes(m, 8, bytes.length).filter((b) => b.type === 'traf')) {
        const tfhd = child(m, traf, 'tfhd');
        if (!tfhd || m.u32(tfhd.start + 4) !== trackId) continue;
        const flags = m.u32(tfhd.start) & 0xffffff;
        let at = tfhd.start + 8;
        let dataBase = moofAt;
        if (flags & 1) {
          dataBase = m.u64(at);
          at += 8;
        }
        if (flags & 2) at += 4;
        const d: Defaults = { ...base };
        if (flags & 8) d.duration = m.u32((at += 4) - 4);
        if (flags & 0x10) d.size = m.u32((at += 4) - 4);
        if (flags & 0x20) d.flags = m.u32(at);
        const tfdt = child(m, traf, 'tfdt');
        if (tfdt) clock = m.u8(tfdt.start) ? m.u64(tfdt.start + 4) : m.u32(tfdt.start + 4);
        for (const trun of boxes(m, traf.start, traf.end).filter((b) => b.type === 'trun')) {
          const tf = m.u32(trun.start) & 0xffffff;
          const n = m.u32(trun.start + 4);
          let p = trun.start + 8;
          let data = dataBase;
          if (tf & 1) data = dataBase + m.i32((p += 4) - 4);
          let firstFlags = -1;
          if (tf & 4) firstFlags = m.u32((p += 4) - 4);
          if (media.length + n > 1e6) throw new ImageRecodeError('too-large', 'This video has more pictures than this library reads.');
          for (let i = 0; i < n; i++) {
            const duration = tf & 0x100 ? m.u32((p += 4) - 4) : d.duration;
            const size = tf & 0x200 ? m.u32((p += 4) - 4) : d.size;
            let sampleFlags = tf & 0x400 ? m.u32((p += 4) - 4) : d.flags;
            if (i === 0 && firstFlags >= 0) sampleFlags = firstFlags;
            const offset = tf & 0x800 ? m.i32((p += 4) - 4) : 0;
            media.push({ decode: clock, offset, at: data, size, key: keyFlags(sampleFlags) });
            clock += duration;
            data += size;
          }
        }
      }
    }
    if (!media.length) throw damaged('no pictures');

    // The edit list: an empty edit delays the start, the first real edit says where in the media it starts.
    let delay = 0;
    let mediaStart = Math.min(...media.map((s) => s.decode + s.offset));
    let length = Infinity;
    const edts = child(v, trak, 'edts');
    const elst = edts && child(v, edts, 'elst');
    if (elst) {
      const wide = v.u8(elst.start) === 1;
      const step = wide ? 20 : 12;
      for (let i = 0, n = v.u32(elst.start + 4); i < n; i++) {
        const at = elst.start + 8 + i * step;
        const segment = wide ? v.u64(at) : v.u32(at);
        const time = wide ? v.i64(at + 8) : v.i32(at + 4);
        if (time === -1) {
          delay += segment / movieScale;
          continue;
        }
        mediaStart = time;
        if (segment) length = segment / movieScale;
        break;
      }
    }
    let end = 0;
    const samples: Sample[] = media.map((s) => {
      const time = delay + (s.decode + s.offset - mediaStart) / scale;
      end = Math.max(end, delay + (s.decode + s.offset - mediaStart) / scale);
      return { offset: s.at, size: s.size, time, key: s.key };
    });
    // The last picture lasts as long as the one before it.
    const shown = samples.map((s) => s.time).sort((a, b) => a - b);
    const last = shown.length > 1 ? shown[shown.length - 1] - shown[shown.length - 2] : 1 / 30;
    const duration = Math.min(end + last, delay + length);
    for (const s of samples) if (s.offset + s.size > source.size || s.size <= 0) throw damaged('a picture lies past the end');
    return { ...described, rotation: turn, duration, samples };
  }
  throw new ImageRecodeError('decode-failed', 'This file has no video track.');
}
