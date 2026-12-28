// MP4 and QuickTime files built box by box for the tests of video/mp4.ts
// (ISO/IEC 14496-12). The pictures are filler bytes: only the reader runs.

export const u8 = (...v: number[]): number[] => v.map((x) => x & 255);
export const u16 = (v: number): number[] => [(v >> 8) & 255, v & 255];
export const u32 = (v: number): number[] => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const u64 = (v: number): number[] => [...u32(Math.floor(v / 2 ** 32)), ...u32(v >>> 0)];
const text = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

export const box = (type: string, ...body: number[][]): number[] => {
  const content = body.flat();
  return [...u32(content.length + 8), ...text(type), ...content];
};
const full = (type: string, version: number, flags: number, ...body: number[][]): number[] => box(type, [version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...body);

/** The 3×3 matrix of tkhd for a clockwise turn, 16.16 and 2.30 fixed point. */
function matrix(rotation: number): number[] {
  const one = 0x10000;
  const [a, b, c, d] = rotation === 90 ? [0, one, -one, 0] : rotation === 180 ? [-one, 0, 0, -one] : rotation === 270 ? [0, -one, one, 0] : [one, 0, 0, one];
  return [...u32(a), ...u32(b), ...u32(0), ...u32(c), ...u32(d), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)];
}

export interface TestTrack {
  /** Sample entry type and its configuration box. */
  entry?: string;
  config?: number[];
  colour?: number[];
  width?: number;
  height?: number;
  rotation?: number;
  scale?: number;
  /** Decode-time steps, composition offsets, key flags, sizes; one per sample. */
  deltas: number[];
  offsets?: number[];
  keys?: boolean[];
  sizes: number[];
  /** Edit list entries: [segment duration (movie units), media time]; -1 is an empty edit. */
  edits?: [number, number][];
  /** 'stz2' with 8-bit sizes, 'co64' offsets. */
  compact?: boolean;
  wide?: boolean;
  /** Samples per chunk. */
  perChunk?: number;
}

export const avcC = (): number[] => box('avcC', [1, 0x64, 0, 0x1f, 0xff, 0xe0, 0, 0]);
/** An hvcC record: Main 10, tier main, level 4 (120). */
export const hvcC = (): number[] => box('hvcC', [1, 0x02, 0x20, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 120, 0xf0, 0, 0xfc, 0xfd, 0xfa, 0xfa, 0, 0, 0x0f, 0]);
/** av1C: profile 0, level 8, tier main, 10 bits. */
export const av1C = (): number[] => box('av1C', [0x81, 0x08, 0x40, 0]);
/** vpcC (full box): profile 2, level 10 (1.0), 10 bits, BT.2020 / PQ / BT.2020 NCL, narrow. */
export const vpcC = (): number[] => full('vpcC', 1, 0, [2, 10, 0xa2, 9, 16, 9, 0, 0]);
export const nclx = (primaries: number, transfer: number, matrixCoefficients: number, fullRange: boolean): number[] => box('colr', text('nclx'), u16(primaries), u16(transfer), u16(matrixCoefficients), [fullRange ? 0x80 : 0]);

function sampleEntry(t: TestTrack): number[] {
  const body = [...new Array(6).fill(0), ...u16(1), ...new Array(16).fill(0), ...u16(t.width ?? 64), ...u16(t.height ?? 48), ...u32(0x480000), ...u32(0x480000), ...u32(0), ...u16(1), ...new Array(32).fill(0), ...u16(24), ...u16(0xffff)];
  return box(t.entry ?? 'avc1', body, t.config ?? avcC(), t.colour ?? []);
}

/** A track's 'trak' box; `chunkAt` gives where each chunk starts in the file. */
function trak(t: TestTrack, id: number, chunkAt: number[]): number[] {
  const n = t.sizes.length;
  const per = t.perChunk ?? n;
  const stts = full('stts', 0, 0, u32(n), ...t.deltas.map((d) => [...u32(1), ...u32(d)]));
  const ctts = t.offsets ? full('ctts', 0, 0, u32(n), ...t.offsets.map((o) => [...u32(1), ...u32(o)])) : [];
  const stss = t.keys ? full('stss', 0, 0, u32(t.keys.filter(Boolean).length), ...t.keys.flatMap((k, i) => (k ? [u32(i + 1)] : []))) : [];
  const sizes = t.compact ? full('stz2', 0, 0, [0, 0, 0, 8], u32(n), t.sizes) : full('stsz', 0, 0, u32(0), u32(n), ...t.sizes.map(u32));
  const stsc = full('stsc', 0, 0, u32(1), u32(1), u32(per), u32(1));
  const chunks = t.wide ? full('co64', 0, 0, u32(chunkAt.length), ...chunkAt.map(u64)) : full('stco', 0, 0, u32(chunkAt.length), ...chunkAt.map(u32));
  const stbl = box('stbl', full('stsd', 0, 0, u32(1), sampleEntry(t)), stts, ctts, stss, sizes, stsc, chunks);
  const scale = t.scale ?? 600;
  const total = t.deltas.reduce((a, b) => a + b, 0);
  const mdhd = full('mdhd', 0, 0, u32(0), u32(0), u32(scale), u32(total), u32(0));
  const hdlr = full('hdlr', 0, 0, u32(0), text('vide'), new Array(12).fill(0), [0]);
  const tkhd = full('tkhd', 0, 3, u32(0), u32(0), u32(id), u32(0), u32(total), new Array(8).fill(0), u16(0), u16(0), u16(0), u16(0), matrix(t.rotation ?? 0), u32((t.width ?? 64) << 16), u32((t.height ?? 48) << 16));
  const edts = t.edits ? box('edts', full('elst', 0, 0, u32(t.edits.length), ...t.edits.map(([d, m]) => [...u32(d), ...u32(m), ...u32(0x10000)]))) : [];
  return box('trak', tkhd, edts, box('mdia', mdhd, hdlr, box('minf', stbl)));
}

const mvhd = (): number[] => full('mvhd', 0, 0, u32(0), u32(0), u32(600), u32(0), u32(0x10000), u16(0x100), new Array(10).fill(0), matrix(0), new Array(24).fill(0), u32(2));
const ftyp = (): number[] => box('ftyp', text('isom'), u32(512), text('isomavc1'));

/** A whole file: ftyp, moov with one video track (and a sound track before it, which is skipped), mdat. */
export function buildMp4(t: TestTrack): Uint8Array<ArrayBuffer> {
  const n = t.sizes.length;
  const per = t.perChunk ?? n;
  const sound = box('trak', box('mdia', full('hdlr', 0, 0, u32(0), text('soun'), new Array(12).fill(0), [0])));
  // moov first, so the chunk offsets are known once its size is: build it twice.
  const chunks = Math.ceil(n / per);
  const head = ftyp();
  let moov = box('moov', mvhd(), sound, trak(t, 1, new Array(chunks).fill(0)));
  const dataStart = head.length + moov.length + 8;
  const chunkAt: number[] = [];
  for (let c = 0, at = dataStart; c < chunks; c++) {
    chunkAt.push(at);
    for (let i = c * per; i < Math.min(n, (c + 1) * per); i++) at += t.sizes[i];
  }
  moov = box('moov', mvhd(), sound, trak(t, 1, chunkAt));
  const data = t.sizes.flatMap((size, i) => new Array(size).fill(i & 255));
  return new Uint8Array([...head, ...moov, ...box('mdat', data)]);
}

/** A fragmented file: an empty moov with mvex/trex, then one moof + mdat per fragment. */
export function buildFragmented(fragments: { base: number; deltas: number[]; sizes: number[]; keyFirst: boolean; offsets?: number[] }[], scale = 1000): Uint8Array<ArrayBuffer> {
  const t: TestTrack = { deltas: [], sizes: [], scale };
  const trex = full('trex', 0, 0, u32(1), u32(1), u32(40), u32(0), u32(0x10000));
  const moov = box('moov', mvhd(), trak(t, 1, []), box('mvex', trex));
  const parts: number[] = [...ftyp(), ...moov];
  for (const f of fragments) {
    const n = f.sizes.length;
    // trun: data offset, first sample flags, durations, sizes, composition offsets.
    const flags = 0x1 | 0x4 | 0x100 | 0x200 | (f.offsets ? 0x800 : 0);
    const rows = f.sizes.map((size, i) => [...u32(f.deltas[i]), ...u32(size), ...(f.offsets ? u32(f.offsets[i]) : [])]);
    const build = (dataOffset: number): number[] => {
      const trun = full('trun', 0, flags, u32(n), u32(dataOffset), u32(f.keyFirst ? 0x02000000 : 0x01010000), ...rows);
      const tfhd = full('tfhd', 0, 0x20000, u32(1));
      const tfdt = full('tfdt', 1, 0, u64(f.base));
      return box('moof', full('mfhd', 0, 0, u32(1)), box('traf', tfhd, tfdt, trun));
    };
    const size = build(0).length;
    parts.push(...build(size + 8), ...box('mdat', f.sizes.flatMap((s) => new Array(s).fill(7))));
  }
  return new Uint8Array(parts);
}
