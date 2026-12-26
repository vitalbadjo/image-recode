// A still AV1 picture (AV1 Bitstream and Decoding Process Specification,
// version 1.0.0 with errata), written for an AVIF file. 8 bits, 4:2:0.
// Blocks are square, 8x8, 16x16 or 32x32, each predicted from its edges
// (DC_PRED) and transformed whole with a DCT (chroma at half the size).
// Which size to use, and which coefficients to keep, is chosen for the
// least error + lambda * bits. The arithmetic coder is that of section 8.2
// run backwards. No loop filter, CDEF or restoration is switched on, so the
// decoded picture is exactly the reconstruction kept here.
//
// Section numbers below are those of the specification. Built with
// clang --target=wasm32 and no C library: see scripts/build-avif.mjs.

#include "tables.h"

typedef unsigned long size_t;
typedef __UINTPTR_TYPE__ uintptr_t;

// Kept as functions of their own: Chrome starts WebAssembly in a quick
// compiler and moves a function to the optimizing one only for later calls,
// so one large function would run unoptimized for a whole picture.
#define NOINLINE __attribute__((noinline))

// ---------------------------------------------------------------- memory

extern unsigned char __heap_base;
static uintptr_t heap_top;
static uintptr_t heap_start;

static void *grab(size_t size) {
  if (!heap_top) heap_top = heap_start = ((uintptr_t)&__heap_base + 15) & ~(uintptr_t)15;
  uintptr_t at = heap_top;
  uintptr_t end = (at + size + 15) & ~(uintptr_t)15;
  size_t have = __builtin_wasm_memory_size(0) * 65536;
  if (end > have) {
    size_t pages = (end - have + 65535) / 65536;
    if (__builtin_wasm_memory_grow(0, pages) == (size_t)-1) return 0;
  }
  heap_top = end;
  return (void *)at;
}

// The compiler may call these for struct copies and loops.
void *memset(void *to, int value, size_t n) {
  unsigned char *p = to;
  while (n--) *p++ = (unsigned char)value;
  return to;
}
void *memcpy(void *to, const void *from, size_t n) {
  unsigned char *p = to;
  const unsigned char *q = from;
  while (n--) *p++ = *q++;
  return to;
}

// ---------------------------------------------------------------- small helpers

static inline int imin(int a, int b) { return a < b ? a : b; }
static inline int imax(int a, int b) { return a > b ? a : b; }
static inline int iabs(int a) { return a < 0 ? -a : a; }
static inline int clip3(int lo, int hi, int x) { return x < lo ? lo : x > hi ? hi : x; }
static inline int floor_log2(unsigned x) { return 31 - __builtin_clz(x); }
/** Round2 of section 4.7: rounding half up, an arithmetic shift. */
static inline int round2(int x, int n) { return n ? (x + (1 << (n - 1))) >> n : x; }

// ---------------------------------------------------------------- bit writer (f(n), section 4.10.2)

typedef struct {
  unsigned char *data;
  int bits;
} Bits;

static void put(Bits *b, unsigned value, int n) {
  for (int i = n - 1; i >= 0; i--) {
    int at = b->bits >> 3;
    if (!(b->bits & 7)) b->data[at] = 0;
    if ((value >> i) & 1) b->data[at] |= (unsigned char)(0x80 >> (b->bits & 7));
    b->bits++;
  }
}

/** trailing_bits( ) of section 5.3.4: a one, then zeros to the byte boundary. */
static void trailing(Bits *b) {
  put(b, 1, 1);
  while (b->bits & 7) put(b, 0, 1);
}

static void align(Bits *b) {
  while (b->bits & 7) put(b, 0, 1);
}

// ---------------------------------------------------------------- the price of a symbol
//
// Bits are counted in 1/256 of a bit from the probabilities as they stand,
// without the small corrections of the coder (EC_MIN_PROB).

static uint16_t price_table[256]; // 256 * log2 of (256 + i + 0.5) / 256

/** log2 of a positive number, by squaring: no C library here. */
static float log2_of(float x) {
  float whole = 0;
  while (x < 1) x *= 2, whole -= 1;
  while (x >= 2) x *= 0.5f, whole += 1;
  float bit = 0.5f;
  for (int i = 0; i < 20; i++) {
    x *= x;
    if (x >= 2) x *= 0.5f, whole += bit;
    bit *= 0.5f;
  }
  return whole;
}

static void prices_start(void) {
  for (int i = 0; i < 256; i++) price_table[i] = (uint16_t)(256.0f * log2_of(((float)(256 + i) + 0.5f) / 256.0f) + 0.5f);
}

static inline int price(const uint16_t *cdf, int s) {
  int p = cdf[s] - (s ? cdf[s - 1] : 0);
  if (p < 1) p = 1;
  int e = floor_log2((unsigned)p);
  return imax(0, (15 - e) * 256 - price_table[((p << (15 - e)) >> 7) - 256]);
}

// ---------------------------------------------------------------- arithmetic coder
//
// The inverse of the symbol decoder of section 8.2. The decoder keeps a
// 16-bit range R and compares the coded value against
//   cur(s) = ((R >> 8) * (f(s) >> 6) >> 1) + 4 * (N - s - 1),  f(s) = 32768 - cdf[s],
// symbol s owning the values from cur(s) up to cur(s - 1) (R for s = 0),
// counted downwards from the top of the range. Here the interval is kept as
// [low, low + R) counted upwards in units of 2^-(15 + D), where D is the
// number of bits shifted in so far, so symbol s moves low up by R - cur(s - 1).
//
// A coder that is `dry` writes nothing and changes no probability: it adds
// up the price of what it is given, for the choices below.

#define GROW 65536

typedef struct {
  unsigned char *data;
  int size, capacity;
  unsigned long long low;
  unsigned rng;
  int frame;  // bits of low that are not yet written, 15 + D - written
  int failed; // out of memory
  int dry;
  unsigned bits; // of a dry coder, in 1/256 of a bit
} Coder;

static void coder_start(Coder *ec, unsigned char *data, int capacity) {
  ec->data = data;
  ec->size = 0;
  ec->capacity = capacity;
  ec->low = 0;
  ec->rng = 32768;
  ec->frame = 15;
  ec->failed = 0;
  ec->dry = 0;
  ec->bits = 0;
}

static void carry(Coder *ec) {
  for (int at = ec->size - 1; at >= 0; at--) {
    if (++ec->data[at]) return;
  }
}

static void emit(Coder *ec, unsigned byte) {
  if (ec->size >= ec->capacity) {
    // The output is the last thing on the heap, so it grows where it is.
    if (ec->failed || (uintptr_t)(ec->data + ec->capacity) != heap_top || !grab(GROW)) {
      ec->failed = 1;
      return;
    }
    ec->capacity += GROW;
  }
  ec->data[ec->size++] = (unsigned char)byte;
}

static void renormalize(Coder *ec) {
  int d = 15 - floor_log2(ec->rng);
  ec->rng <<= d;
  ec->low <<= d;
  ec->frame += d;
  if (ec->low >> ec->frame) {
    carry(ec);
    ec->low -= 1ull << ec->frame;
  }
  // Bits more than 16 above the bottom can only change by a carry, which reaches back into the buffer.
  while (ec->frame >= 24) {
    emit(ec, (unsigned)(ec->low >> (ec->frame - 8)));
    ec->frame -= 8;
    ec->low &= (1ull << ec->frame) - 1;
  }
}

/** The adaptation of section 8.2.6, after a symbol is coded. */
static void adapt(uint16_t *cdf, int n, int symbol) {
  int rate = 3 + (cdf[n] > 15) + (cdf[n] > 31) + imin(floor_log2((unsigned)n), 2);
  int tmp = 0;
  for (int i = 0; i < n - 1; i++) {
    tmp = i == symbol ? 1 << 15 : tmp;
    if (tmp < cdf[i]) cdf[i] -= (uint16_t)((cdf[i] - tmp) >> rate);
    else cdf[i] += (uint16_t)((tmp - cdf[i]) >> rate);
  }
  cdf[n] += cdf[n] < 32;
}

static inline unsigned cut(unsigned rng, const uint16_t *cdf, int n, int s) {
  return (((rng >> 8) * ((unsigned)(32768 - cdf[s]) >> 6)) >> 1) + 4u * (unsigned)(n - s - 1);
}

/** Code symbol s of an alphabet of n with this cdf, without adapting it. */
static void code_fixed(Coder *ec, const uint16_t *cdf, int n, int s) {
  if (ec->dry) {
    ec->bits += (unsigned)price(cdf, s);
    return;
  }
  unsigned top = s ? cut(ec->rng, cdf, n, s - 1) : ec->rng;
  unsigned bottom = cut(ec->rng, cdf, n, s);
  ec->low += ec->rng - top;
  ec->rng = top - bottom;
  renormalize(ec);
}

static void code(Coder *ec, uint16_t *cdf, int n, int s) {
  code_fixed(ec, cdf, n, s);
  if (!ec->dry) adapt(cdf, n, s);
}

/** read_bool and read_literal of section 8.2.3 and 8.2.5: equal chances, no adaptation. */
static void literal(Coder *ec, unsigned value, int n) {
  static const uint16_t half[3] = {1 << 14, 1 << 15, 0};
  if (ec->dry) {
    ec->bits += 256u * (unsigned)n;
    return;
  }
  for (int i = n - 1; i >= 0; i--) code_fixed(ec, half, 2, (value >> i) & 1);
}

/**
 * exit_symbol of section 8.2.4: the decoder expects the code value to be
 * followed by a one bit at the position D and zeros to the end. So the
 * value is the one point of the form k * 2^15 + 2^14 inside the interval
 * (its length is at least 2^15), written down to that one bit.
 */
static void coder_finish(Coder *ec) {
  unsigned long long low = ec->low;
  unsigned long long k = low <= (1u << 14) ? 0 : (low - (1u << 14) + (1u << 15) - 1) >> 15;
  unsigned long long value = (k << 15) + (1u << 14);
  if (value >> ec->frame) {
    carry(ec);
    value -= 1ull << ec->frame;
  }
  int n = ec->frame - 14; // bits from the top of the frame down to the one bit
  value >>= 14;
  int bytes = (n + 7) >> 3;
  value <<= bytes * 8 - n;
  for (int i = bytes - 1; i >= 0; i--) emit(ec, (unsigned)(value >> (8 * i)) & 255);
}

// ---------------------------------------------------------------- the CDFs of one tile

typedef struct {
  uint16_t y_mode[14];
  uint16_t uv_mode[15];
  uint16_t partition8[4][5];
  uint16_t partition16[4][11];
  uint16_t partition32[4][11];
  uint16_t partition64[4][11];
  uint16_t skip[3][3];
  uint16_t tx_type[3][6];
  uint16_t txb_skip[4][13][3];
  uint16_t eob16[2][2][6];
  uint16_t eob64[2][2][8];
  uint16_t eob256[2][2][10];
  uint16_t eob1024[2][12];
  uint16_t eob_extra[4][2][9][3];
  uint16_t dc_sign[2][3][3];
  uint16_t base_eob[4][2][4][4];
  uint16_t base[4][2][42][5];
  uint16_t br[4][2][21][5];
} Cdfs;

/** init_non_coeff_cdfs and init_coeff_cdfs of section 6.8.2, for the parts used here. */
static void cdfs_start(Cdfs *t, int qindex) {
  int q = qindex <= 20 ? 0 : qindex <= 60 ? 1 : qindex <= 120 ? 2 : 3;
  memcpy(t->y_mode, Default_Intra_Frame_Y_Mode_Cdf, sizeof t->y_mode);
  memcpy(t->uv_mode, Default_Uv_Mode_Cfl_Allowed_Cdf, sizeof t->uv_mode);
  memcpy(t->partition8, Default_Partition_W8_Cdf, sizeof t->partition8);
  memcpy(t->partition16, Default_Partition_W16_Cdf, sizeof t->partition16);
  memcpy(t->partition32, Default_Partition_W32_Cdf, sizeof t->partition32);
  memcpy(t->partition64, Default_Partition_W64_Cdf, sizeof t->partition64);
  memcpy(t->skip, Default_Skip_Cdf, sizeof t->skip);
  memcpy(t->tx_type, Default_Intra_Tx_Type_Set2_Cdf, sizeof t->tx_type);
  memcpy(t->txb_skip, Default_Txb_Skip_Cdf[q], sizeof t->txb_skip);
  memcpy(t->eob16, Default_Eob_Pt_16_Cdf[q], sizeof t->eob16);
  memcpy(t->eob64, Default_Eob_Pt_64_Cdf[q], sizeof t->eob64);
  memcpy(t->eob256, Default_Eob_Pt_256_Cdf[q], sizeof t->eob256);
  memcpy(t->eob1024, Default_Eob_Pt_1024_Cdf[q], sizeof t->eob1024);
  memcpy(t->eob_extra, Default_Eob_Extra_Cdf[q], sizeof t->eob_extra);
  memcpy(t->dc_sign, Default_Dc_Sign_Cdf[q], sizeof t->dc_sign);
  memcpy(t->base_eob, Default_Coeff_Base_Eob_Cdf[q], sizeof t->base_eob);
  memcpy(t->base, Default_Coeff_Base_Cdf[q], sizeof t->base);
  memcpy(t->br, Default_Coeff_Br_Cdf[q], sizeof t->br);
}

// ---------------------------------------------------------------- transforms
//
// A transform is named by t = 0..3 for 4x4, 8x8, 16x16 and 32x32, which is
// also TX_4X4..TX_32X32 and the txSzCtx of the specification.

static const uint16_t *const SCANS[4] = {Default_Scan_4x4, Default_Scan_8x8, Default_Scan_16x16, Default_Scan_32x32};

/** cos128 of section 7.13.2.1. */
static int cos128(int angle) {
  int a = angle & 255;
  if (a <= 64) return Cos128_Lookup[a];
  if (a <= 128) return -Cos128_Lookup[128 - a];
  if (a <= 192) return -Cos128_Lookup[a - 128];
  return Cos128_Lookup[256 - a];
}
static int sin128(int angle) { return cos128(angle - 64); }

static int brev(int bits, int x) {
  int t = 0;
  for (int i = 0; i < bits; i++) t |= ((x >> i) & 1) << (bits - 1 - i);
  return t;
}

/** B( a, b, angle, flip ) of section 7.13.2.1. The values fit 16 bits, the products 32. */
static inline void butterfly(int *t, int a, int b, int angle, int flip) {
  int c = cos128(angle), s = sin128(angle);
  int x = t[a] * c - t[b] * s;
  int y = t[a] * s + t[b] * c;
  x = (x + 2048) >> 12;
  y = (y + 2048) >> 12;
  t[a] = flip ? y : x;
  t[b] = flip ? x : y;
}

/** H( a, b, flip, r ) of section 7.13.2.1 with r = 16. */
static inline void hadamard(int *t, int a, int b, int flip) {
  if (flip) {
    int s = a;
    a = b;
    b = s;
  }
  int x = t[a], y = t[b];
  t[a] = clip3(-32768, 32767, x + y);
  t[b] = clip3(-32768, 32767, x - y);
}

/** The inverse DCT of section 7.13.2.3 for 4 to 32 points (n = 2..5); the numbers are its steps. */
static NOINLINE void inverse_dct(int *t, int n) {
  int copy[32];
  for (int i = 0; i < (1 << n); i++) copy[i] = t[i];
  for (int i = 0; i < (1 << n); i++) t[i] = copy[brev(n, i)];
  if (n >= 5)
    for (int i = 0; i < 8; i++) butterfly(t, 16 + i, 31 - i, 6 + (brev(3, 7 - i) << 3), 0); // 3
  if (n >= 4)
    for (int i = 0; i < 4; i++) butterfly(t, 8 + i, 15 - i, 12 + (brev(2, 3 - i) << 4), 0); // 5
  if (n >= 5)
    for (int i = 0; i < 8; i++) hadamard(t, 16 + 2 * i, 17 + 2 * i, i & 1); // 6
  if (n >= 3)
    for (int i = 0; i < 2; i++) butterfly(t, 4 + i, 7 - i, 56 - 32 * i, 0); // 8
  if (n >= 4)
    for (int i = 0; i < 4; i++) hadamard(t, 8 + 2 * i, 9 + 2 * i, i & 1); // 9
  if (n >= 5)
    for (int i = 0; i < 2; i++)
      for (int j = 0; j < 2; j++) butterfly(t, 30 - 4 * i - j, 17 + 4 * i + j, 24 + (j << 6) + ((1 - i) << 5), 1); // 10
  for (int i = 0; i < 2; i++) butterfly(t, 2 * i, 2 * i + 1, 32 + 16 * i, 1 - i); // 12
  if (n >= 3)
    for (int i = 0; i < 2; i++) hadamard(t, 4 + 2 * i, 5 + 2 * i, i); // 13
  if (n >= 4)
    for (int i = 0; i < 2; i++) butterfly(t, 14 - i, 9 + i, 48 + 64 * i, 1); // 14
  if (n >= 5)
    for (int i = 0; i < 4; i++)
      for (int j = 0; j < 2; j++) hadamard(t, 16 + 4 * i + j, 19 + 4 * i - j, i & 1); // 15
  for (int i = 0; i < 2; i++) hadamard(t, i, 3 - i, 0); // 17
  if (n >= 3) butterfly(t, 6, 5, 32, 1); // 18
  if (n >= 4)
    for (int i = 0; i < 2; i++)
      for (int j = 0; j < 2; j++) hadamard(t, 8 + 4 * i + j, 11 + 4 * i - j, i); // 19
  if (n >= 5)
    for (int i = 0; i < 4; i++) butterfly(t, 29 - i, 18 + i, 48 + (i >> 1) * 64, 1); // 20
  if (n >= 3)
    for (int i = 0; i < 4; i++) hadamard(t, i, 7 - i, 0); // 22
  if (n >= 4)
    for (int i = 0; i < 2; i++) butterfly(t, 13 - i, 10 + i, 32, 1); // 23
  if (n >= 5)
    for (int i = 0; i < 2; i++)
      for (int j = 0; j < 4; j++) hadamard(t, 16 + 8 * i + j, 23 + 8 * i - j, i); // 24
  if (n >= 4)
    for (int i = 0; i < 8; i++) hadamard(t, i, 15 - i, 0); // 26
  if (n >= 5)
    for (int i = 0; i < 4; i++) butterfly(t, 27 - i, 20 + i, 32, 1); // 27
  if (n >= 5)
    for (int i = 0; i < 16; i++) hadamard(t, i, 31 - i, 0); // 29
}

/**
 * The 2D inverse transform of section 7.13.3 for DCT_DCT, and the
 * reconstruction of section 7.12.3: Dequant is in raster order, the result
 * is added to the prediction already in the picture. Rows from `rows` on
 * are all zero, and stay zero through the row pass.
 */
static NOINLINE void inverse_add(const int *dequant, int t, int rows, unsigned char *pixels, int stride) {
  int log2n = t + 2, n = 1 << log2n;
  int row_shift = t == 0 ? 0 : t == 1 ? 1 : 2; // Transform_Row_Shift
  int residual[1024];
  int line[32];
  for (int i = 0; i < n; i++) {
    if (i >= rows) {
      for (int j = 0; j < n; j++) residual[i * n + j] = 0;
      continue;
    }
    for (int j = 0; j < n; j++) line[j] = dequant[i * n + j];
    inverse_dct(line, log2n); // rowClampRange = BitDepth + 8
    for (int j = 0; j < n; j++) residual[i * n + j] = clip3(-32768, 32767, round2(line[j], row_shift)); // colClampRange 16
  }
  for (int j = 0; j < n; j++) {
    for (int i = 0; i < n; i++) line[i] = residual[i * n + j];
    inverse_dct(line, log2n);
    for (int i = 0; i < n; i++) {
      unsigned char *p = pixels + i * stride + j;
      *p = (unsigned char)clip3(0, 255, *p + round2(line[i], 4));
    }
  }
}

/**
 * The forward DCT, scaled so that the inverse above brings it back: AV1
 * coefficients times their quantizer step are 8 times those of an
 * orthonormal 2D DCT for every size (at 32x32 a half of that is stored,
 * which the decoder's dqDenom of 2 stands for). The basis comes from the
 * same cosine table; BASIS[t][x][k] is function k at sample x.
 */
static float BASIS[4][32 * 32];

static void basis_start(void) {
  for (int t = 0; t < 4; t++) {
    int n = 4 << t;
    float ac = t == 0 ? 0.70710678f : t == 1 ? 0.5f : t == 2 ? 0.35355339f : 0.25f; // sqrt(2 / n)
    for (int x = 0; x < n; x++)
      for (int k = 0; k < n; k++) BASIS[t][x * n + k] = (float)cos128((16 >> t) * (2 * x + 1) * k) / 4096.0f * (k ? ac : ac * 0.70710678f);
  }
}

static NOINLINE void forward(int t, const int *residual, float *out) {
  int n = 4 << t;
  const float *basis = BASIS[t];
  float tmp[1024];
  // Along the rows: tmp[i][k] = sum over x of basis[x][k] * residual[i][x].
  for (int i = 0; i < n; i++) {
    float *row = tmp + i * n;
    for (int k = 0; k < n; k++) row[k] = 0;
    for (int x = 0; x < n; x++) {
      float v = (float)residual[i * n + x];
      const float *b = basis + x * n;
      for (int k = 0; k < n; k++) row[k] += b[k] * v;
    }
  }
  // Down the columns: out[k][j] = 8 * sum over y of basis[y][k] * tmp[y][j].
  for (int k = 0; k < n; k++) {
    float *row = out + k * n;
    for (int j = 0; j < n; j++) row[j] = 0;
    for (int y = 0; y < n; y++) {
      float b = 8.0f * basis[y * n + k];
      const float *from = tmp + y * n;
      for (int j = 0; j < n; j++) row[j] += b * from[j];
    }
  }
}

// ---------------------------------------------------------------- the frame

/** What the search keeps for one 32x32 area: cells are 8x8, numbered in Z order, so a block's cells are consecutive. */
typedef struct {
  int luma[1024], chroma[2][256]; // quantized coefficients, each block's in raster order at its first cell
  int eob[3][16];
  unsigned char size[16]; // of the block that starts at the cell: 1, 2 or 3 for 8, 16 or 32
} Area;

typedef struct {
  int width, height;        // the picture
  int mi_cols, mi_rows;     // in 4x4 units, always even
  int stride[3], rows[3];   // planes, padded to whole 64x64 superblocks
  unsigned char *source[3]; // what is coded
  unsigned char *recon[3];  // what the decoder will show
  int qindex, dc_q, ac_q;
  float lambda;
  // Contexts, in 4-sample units of each plane, for the whole width; above
  // ones are cleared per tile, left ones per superblock row.
  unsigned char *above_level[3], *above_dc[3];
  unsigned char left_level[3][16], left_dc[3][16];
  unsigned char *skips, *sizes; // per 8x8 cell of the padded picture
  int cells;                    // cells in a row of those
  int tile_cols_log2, tile_rows_log2, tile_cols, tile_rows;
  int col_starts[65], row_starts[65];
  int mi_row_start, mi_row_end, mi_col_start, mi_col_end;
  unsigned char *strip; // RGBA rows on their way in
  unsigned char *out;
  int out_size;
  Cdfs cdfs;
  Area area;
} Frame;

#define STRIP 32 // rows handed over at a time

static int inside(const Frame *f, int r, int c) {
  return c >= f->mi_col_start && c < f->mi_col_end && r >= f->mi_row_start && r < f->mi_row_end;
}

/** The Z-order number of the 8x8 cell at mi position (r, c) inside its 32x32 area. */
static inline int cell_of(int r, int c) {
  int x = (c >> 1) & 3, y = (r >> 1) & 3;
  return (x & 1) | ((y & 1) << 1) | ((x & 2) << 1) | ((y & 2) << 2);
}

/**
 * DC_PRED of section 7.11.2.5, into the reconstruction. A block may reach
 * past the coded area (a 32x32 one, by up to 16 samples); the edge is then
 * read no further than the last coded sample, as section 7.11.2 says.
 */
static void predict_dc(unsigned char *p, int stride, int t, int have_left, int have_above, int last_x, int last_y) {
  int log2n = t + 2, n = 1 << log2n;
  int sum = 0, value;
  if (have_above)
    for (int k = 0; k < n; k++) sum += p[-stride + imin(k, last_x)];
  if (have_left)
    for (int k = 0; k < n; k++) sum += p[imin(k, last_y) * stride - 1];
  if (have_left && have_above) value = (sum + n) / (2 * n);
  else if (have_left || have_above) value = (sum + (n >> 1)) >> log2n;
  else value = 128;
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) p[i * stride + j] = (unsigned char)value;
}

// The contexts of section 8.3.2 for the levels of a 2D transform: `levels`
// holds, in raster order, what the decoder knows of each coefficient while
// it reads them from the last to the first (the level, at most 15).

static inline int base_ctx(const unsigned char *levels, int t, int row, int col) {
  int n = 4 << t;
  if (!(row | col)) return 0;
  int mag = 0;
  for (int i = 0; i < 5; i++) {
    int rr = row + Sig_Ref_Diff_Offset[0][i][0], cc = col + Sig_Ref_Diff_Offset[0][i][1];
    if (rr < n && cc < n) mag += imin(levels[rr * n + cc], 3);
  }
  return imin((mag + 1) >> 1, 4) + Coeff_Base_Ctx_Offset[t][imin(row, 4)][imin(col, 4)];
}

static inline int br_ctx(const unsigned char *levels, int t, int row, int col) {
  int n = 4 << t;
  int mag = 0;
  for (int i = 0; i < 3; i++) {
    int rr = row + Mag_Ref_Offset_With_Tx_Class[0][i][0], cc = col + Mag_Ref_Offset_With_Tx_Class[0][i][1];
    if (rr < n && cc < n) mag += levels[rr * n + cc];
  }
  mag = imin((mag + 1) >> 1, 6);
  return !(row | col) ? mag : row < 2 && col < 2 ? mag + 7 : mag + 14;
}

static inline int eob_ctx(int t, int c) {
  int area = 16 << (2 * t);
  return c == 0 ? 0 : c <= area / 8 ? 1 : c <= area / 4 ? 2 : 3;
}

/** The price of the part of a level above 2: coeff_br symbols, then Exp-Golomb bits. */
static inline int tail_price(const uint16_t *cdf, int level) {
  int bits = 0;
  int rest = imin(level, 15) - 3;
  for (int i = 0; i < 4; i++) {
    int s = imin(rest, 3);
    bits += price(cdf, s);
    rest -= s;
    if (s < 3) break;
  }
  if (level > 14) bits += 256 * (2 * floor_log2((unsigned)(level - 14)) + 1);
  return bits;
}

/**
 * Quantize one transform block for the least error + lambda * bits. Every
 * coefficient starts at the nearest level. Then one pass from the last
 * coefficient to the first, the order in which the decoder reads them, so
 * the contexts of a coefficient are already settled when its turn comes:
 * the last coefficients are dropped while that pays for itself (the block
 * ends earlier), every other one may go down by one level.
 * @param target the coefficients times their steps, raster order
 * @param quant the levels with their signs, raster order
 * @returns the number of coefficients up to the last one kept, in scan order
 */
static NOINLINE int quantize(const Frame *f, int t, int type, const float *target, int *quant) {
  const Cdfs *cdfs = &f->cdfs;
  const uint16_t *scan = SCANS[t];
  int log2n = t + 2, n = 1 << log2n, count = n * n;
  int half = t == 3; // dqDenom 2
  float lambda = f->lambda / 256.0f;
  // The nearest levels, in raster order so that the loop is done four at a time.
  float per_step = 1.0f / (float)f->ac_q;
  for (int i = 0; i < count; i++) quant[i] = (int)((target[i] < 0 ? -target[i] : target[i]) * per_step + 0.5f);
  quant[0] = (int)((target[0] < 0 ? -target[0] : target[0]) / (float)f->dc_q + 0.5f);
  int last = count - 1;
  while (last >= 0 && !quant[scan[last]]) last--;
  if (last < 0) return 0;
  unsigned char levels[1024];
  memset(levels, 0, (size_t)count);
  int eob = 0;
  for (int c = last; c >= 0; c--) {
    int pos = scan[c];
    int level = quant[pos];
    if (!level) continue;
    int row = pos >> log2n, col = pos & (n - 1);
    int step = pos ? f->ac_q : f->dc_q;
    float a = target[pos] < 0 ? -target[pos] : target[pos];
    const uint16_t *base = eob ? cdfs->base[t][type][base_ctx(levels, t, row, col)] : cdfs->base_eob[t][type][eob_ctx(t, c)];
    const uint16_t *more = level > 2 ? cdfs->br[t][type][br_ctx(levels, t, row, col)] : 0;
    float best = 0;
    int kept = 0;
    for (int l = level; l >= imax(level - 1, eob ? 0 : 1); l--) {
      // The error of a level in the picture: the transform is 8 times an orthonormal one.
      int back = half ? imin(((l * step) >> 1) << 1, 65534) : imin(l * step, 32767);
      float e = (a - (float)back) * 0.125f;
      int bits = price(base, eob ? imin(l, 3) : imin(l, 3) - 1);
      if (l) bits += 256; // the sign
      if (l > 2) bits += tail_price(more, l);
      float cost = e * e + lambda * (float)bits;
      if (l == level || cost < best) best = cost, kept = l;
    }
    if (!eob) {
      // To keep it as the last one, the zeros between it and the one before must be paid for too.
      levels[pos] = (unsigned char)imin(kept, 15);
      int zeros = 0;
      for (int j = c - 1; j >= 0 && !quant[scan[j]]; j--) {
        int p = scan[j];
        zeros += price(cdfs->base[t][type][base_ctx(levels, t, p >> log2n, p & (n - 1))], 0);
      }
      float drop = a * 0.125f;
      if (drop * drop <= best + lambda * (float)zeros) {
        levels[pos] = 0;
        quant[pos] = 0;
        continue;
      }
      eob = c + 1;
    }
    levels[pos] = (unsigned char)imin(kept, 15);
    quant[pos] = kept;
  }
  for (int c = 0; c < eob; c++)
    if (target[scan[c]] < 0) quant[scan[c]] = -quant[scan[c]];
  return eob;
}

/**
 * Predict, transform and quantize one plane of a block, and reconstruct it
 * as the decoder will.
 * @param x, y where the block is in the plane
 * @param quant the levels, raster order
 * @returns the number of coefficients to code
 */
static NOINLINE int make_block(Frame *f, int plane, int x, int y, int t, int have_left, int have_above, int *quant) {
  int n = 4 << t, count = n * n;
  int stride = f->stride[plane];
  unsigned char *rec = f->recon[plane] + y * stride + x;
  const unsigned char *src = f->source[plane] + y * stride + x;
  int coded_w = plane ? f->mi_cols * 2 : f->mi_cols * 4, coded_h = plane ? f->mi_rows * 2 : f->mi_rows * 4;
  predict_dc(rec, stride, t, have_left, have_above, coded_w - 1 - x, coded_h - 1 - y);
  int residual[1024];
  float coeff[1024];
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) residual[i * n + j] = src[i * stride + j] - rec[i * stride + j];
  forward(t, residual, coeff);
  int eob = quantize(f, t, plane > 0, coeff, quant);
  if (!eob) return 0;
  // Section 7.12.3.
  int *dequant = residual;
  int rows = 0;
  for (int i = 0; i < count; i++) {
    int dq = quant[i] * (i ? f->ac_q : f->dc_q);
    int magnitude = (iabs(dq) & 0xFFFFFF) >> (t == 3);
    dequant[i] = clip3(-(1 << 15), (1 << 15) - 1, dq < 0 ? -magnitude : magnitude);
    if (dequant[i]) rows = (i >> (t + 2)) + 1;
  }
  inverse_add(dequant, t, rows, rec, stride);
  return eob;
}

/** coeffs( ) of section 5.11.39 for one transform block of type DCT_DCT, as large as its block. */
static NOINLINE void write_coeffs(Frame *f, Coder *ec, int plane, int t, int x4, int y4, const int *quant, int eob) {
  Cdfs *cdfs = &f->cdfs;
  int log2n = t + 2, n = 1 << log2n, w4 = n >> 2;
  int type = plane > 0;
  int max_x4 = plane ? f->mi_cols >> 1 : f->mi_cols;
  int max_y4 = plane ? f->mi_rows >> 1 : f->mi_rows;
  int ly4 = y4 & (plane ? 7 : 15); // within the superblock row
  // all_zero: a luma transform is as large as its block, so its context is 0.
  int ctx = 0;
  if (plane) {
    int above = 0, left = 0;
    for (int i = 0; i < w4; i++) {
      if (x4 + i < max_x4) above |= f->above_level[plane][x4 + i] | f->above_dc[plane][x4 + i];
      if (y4 + i < max_y4) left |= f->left_level[plane][ly4 + i] | f->left_dc[plane][ly4 + i];
    }
    ctx = 7 + (above != 0) + (left != 0);
  }
  code(ec, cdfs->txb_skip[t][ctx], 2, eob == 0);
  int cul = 0, dc_category = 0;
  if (eob) {
    // transform_type: with reduced_tx_set the set is TX_SET_INTRA_2 up to 16x16, where DCT_DCT is
    // symbol 1 of Tx_Type_Intra_Inv_Set2; 32x32 is always DCT_DCT.
    if (!plane && t < 3) code(ec, cdfs->tx_type[t], 5, 1);
    int eob_pt = eob < 3 ? eob : floor_log2((unsigned)(eob - 1)) + 2;
    if (t == 0) code(ec, cdfs->eob16[type][0], 5, eob_pt - 1);
    else if (t == 1) code(ec, cdfs->eob64[type][0], 7, eob_pt - 1);
    else if (t == 2) code(ec, cdfs->eob256[type][0], 9, eob_pt - 1);
    else code(ec, cdfs->eob1024[type], 11, eob_pt - 1);
    if (eob_pt >= 3) {
      int rest = eob - ((1 << (eob_pt - 2)) + 1);
      int shift = eob_pt - 3;
      code(ec, cdfs->eob_extra[t][type][eob_pt - 3], 2, (rest >> shift) & 1);
      if (shift) literal(ec, (unsigned)rest & ((1u << shift) - 1), shift);
    }
    const uint16_t *scan = SCANS[t];
    unsigned char levels[1024];
    memset(levels, 0, (size_t)(n * n));
    for (int c = eob - 1; c >= 0; c--) {
      int pos = scan[c];
      int level = iabs(quant[pos]);
      int row = pos >> log2n, col = pos & (n - 1);
      if (c == eob - 1) code(ec, cdfs->base_eob[t][type][eob_ctx(t, c)], 3, imin(level, 3) - 1);
      else code(ec, cdfs->base[t][type][base_ctx(levels, t, row, col)], 4, imin(level, 3));
      if (level > 2) {
        uint16_t *cdf = cdfs->br[t][type][br_ctx(levels, t, row, col)];
        int rest = imin(level, 15) - 3;
        for (int i = 0; i < 4; i++) {
          int s = imin(rest, 3);
          code(ec, cdf, 4, s);
          rest -= s;
          if (s < 3) break;
        }
      }
      levels[pos] = (unsigned char)imin(level, 15);
    }
    for (int c = 0; c < eob; c++) {
      int pos = scan[c];
      int value = quant[pos];
      int level = iabs(value);
      if (level) {
        if (c == 0) {
          int sign = 0;
          for (int i = 0; i < w4; i++) {
            if (x4 + i < max_x4) sign += f->above_dc[plane][x4 + i] == 1 ? -1 : f->above_dc[plane][x4 + i] == 2;
            if (y4 + i < max_y4) sign += f->left_dc[plane][ly4 + i] == 1 ? -1 : f->left_dc[plane][ly4 + i] == 2;
          }
          code(ec, cdfs->dc_sign[type][sign < 0 ? 1 : sign > 0 ? 2 : 0], 2, value < 0);
        } else {
          literal(ec, value < 0, 1);
        }
      }
      if (level > 14) {
        // Exp-Golomb of level - 14: length - 1 zeros, a one, then the lower bits.
        unsigned x = (unsigned)(level - 14);
        int length = floor_log2(x) + 1;
        literal(ec, 1, length);
        literal(ec, x & ((1u << (length - 1)) - 1), length - 1);
      }
      if (pos == 0 && level) dc_category = value < 0 ? 1 : 2;
      cul += level;
    }
    cul = imin(63, cul);
  }
  for (int i = 0; i < w4; i++) {
    f->above_level[plane][x4 + i] = (unsigned char)cul;
    f->above_dc[plane][x4 + i] = (unsigned char)dc_category;
    f->left_level[plane][ly4 + i] = (unsigned char)cul;
    f->left_dc[plane][ly4 + i] = (unsigned char)dc_category;
  }
}

/**
 * intra_frame_mode_info( ) and residual( ) of a block of 8 << (bsl - 1)
 * samples at mi position (r, c): skip, the two modes (DC_PRED, whose
 * context is 0), the coefficients.
 */
static NOINLINE void write_block(Frame *f, Coder *ec, int r, int c, int bsl, const int *const quant[3], const int eob[3]) {
  int avail_u = inside(f, r - 1, c), avail_l = inside(f, r, c - 1);
  int skip = !eob[0] && !eob[1] && !eob[2];
  int cell = (r >> 1) * f->cells + (c >> 1), n8 = 1 << (bsl - 1);
  int ctx = (avail_u ? f->skips[cell - f->cells] : 0) + (avail_l ? f->skips[cell - 1] : 0);
  code(ec, f->cdfs.skip[ctx], 2, skip);
  code(ec, f->cdfs.y_mode, 13, 0);
  code(ec, f->cdfs.uv_mode, 14, 0);
  for (int i = 0; i < n8; i++)
    for (int j = 0; j < n8; j++) {
      f->skips[cell + i * f->cells + j] = (unsigned char)skip;
      f->sizes[cell + i * f->cells + j] = (unsigned char)bsl;
    }
  if (skip) {
    // reset_block_context
    for (int plane = 0; plane < 3; plane++) {
      int w4 = plane ? n8 : 2 * n8;
      int x4 = plane ? c >> 1 : c, y4 = (plane ? r >> 1 : r) & (plane ? 7 : 15);
      for (int i = 0; i < w4; i++) {
        f->above_level[plane][x4 + i] = f->above_dc[plane][x4 + i] = 0;
        f->left_level[plane][y4 + i] = f->left_dc[plane][y4 + i] = 0;
      }
    }
    return;
  }
  write_coeffs(f, ec, 0, bsl, c, r, quant[0], eob[0]);
  write_coeffs(f, ec, 1, bsl - 1, c >> 1, r >> 1, quant[1], eob[1]);
  write_coeffs(f, ec, 2, bsl - 1, c >> 1, r >> 1, quant[2], eob[2]);
}

/**
 * The partition symbol of section 5.11.4 for a block that is kept whole
 * (PARTITION_NONE) or split in four; at the edge of the picture, where a
 * block has to be split, the shorter symbol or none.
 */
static void write_split(Frame *f, Coder *ec, int r, int c, int bsl, int split) {
  int half = 1 << (bsl - 1);
  int has_rows = r + half < f->mi_rows, has_cols = c + half < f->mi_cols;
  if (bsl == 1) {
    code(ec, f->cdfs.partition8[0], 4, 0); // no neighbour is smaller than 8x8
    return;
  }
  int cell = (r >> 1) * f->cells + (c >> 1);
  int above = inside(f, r - 1, c) && f->sizes[cell - f->cells] < bsl;
  int left = inside(f, r, c - 1) && f->sizes[cell - 1] < bsl;
  int ctx = left * 2 + above;
  uint16_t *cdf = bsl == 2 ? f->cdfs.partition16[ctx] : bsl == 3 ? f->cdfs.partition32[ctx] : f->cdfs.partition64[ctx];
#define P(v) (cdf[v] - cdf[(v) - 1])
  if (has_rows && has_cols) {
    code(ec, cdf, 10, split ? 3 : 0); // PARTITION_SPLIT, PARTITION_NONE
  } else if (has_cols) {
    // split_or_horz: PARTITION_VERT and the others that split vertically count as a split.
    int psum = P(2) + P(3) + P(4) + P(6) + P(7) + P(9);
    uint16_t bool_cdf[3] = {(uint16_t)(32768 - psum), 32768, 0};
    code_fixed(ec, bool_cdf, 2, 1);
  } else if (has_rows) {
    int psum = P(1) + P(3) + P(4) + P(5) + P(6) + P(8);
    uint16_t bool_cdf[3] = {(uint16_t)(32768 - psum), 32768, 0};
    code_fixed(ec, bool_cdf, 2, 1);
  }
#undef P
}

/** The contexts a block of this size touches, to put them back after a trial. */
typedef struct {
  unsigned char above_level[3][8], above_dc[3][8], left_level[3][8], left_dc[3][8], skips[16], sizes[16];
} Contexts;

static void contexts(Frame *f, int r, int c, int bsl, Contexts *s, int restore) {
  int n8 = 1 << (bsl - 1);
#define SWAP(kept, live) (restore ? (void)((live) = (kept)) : (void)((kept) = (live)))
  for (int p = 0; p < 3; p++) {
    int w4 = p ? n8 : 2 * n8;
    int x4 = p ? c >> 1 : c, y4 = (p ? r >> 1 : r) & (p ? 7 : 15);
    for (int i = 0; i < w4; i++) {
      SWAP(s->above_level[p][i], f->above_level[p][x4 + i]);
      SWAP(s->above_dc[p][i], f->above_dc[p][x4 + i]);
      SWAP(s->left_level[p][i], f->left_level[p][y4 + i]);
      SWAP(s->left_dc[p][i], f->left_dc[p][y4 + i]);
    }
  }
  int cell = (r >> 1) * f->cells + (c >> 1);
  for (int i = 0; i < n8; i++)
    for (int j = 0; j < n8; j++) {
      SWAP(s->skips[i * 4 + j], f->skips[cell + i * f->cells + j]);
      SWAP(s->sizes[i * 4 + j], f->sizes[cell + i * f->cells + j]);
    }
#undef SWAP
}

/** Copy the reconstruction of a block out (restore = 0) or back in. */
static void pixels(Frame *f, int r, int c, int bsl, unsigned char *kept, int restore) {
  for (int p = 0; p < 3; p++) {
    int n = p ? 4 << (bsl - 1) : 8 << (bsl - 1);
    unsigned char *at = f->recon[p] + (p ? r * 2 : r * 4) * f->stride[p] + (p ? c * 2 : c * 4);
    for (int i = 0; i < n; i++, at += f->stride[p], kept += n)
      if (restore) memcpy(at, kept, (size_t)n);
      else memcpy(kept, at, (size_t)n);
  }
}

/** The squared error of a block against the source, over the part inside the coded area. */
static NOINLINE int error_of(const Frame *f, int r, int c, int bsl) {
  int sum = 0;
  for (int p = 0; p < 3; p++) {
    int n = p ? 4 << (bsl - 1) : 8 << (bsl - 1);
    int x = p ? c * 2 : c * 4, y = p ? r * 2 : r * 4;
    int w = imin(n, (p ? f->mi_cols * 2 : f->mi_cols * 4) - x), h = imin(n, (p ? f->mi_rows * 2 : f->mi_rows * 4) - y);
    const unsigned char *a = f->source[p] + y * f->stride[p] + x, *b = f->recon[p] + y * f->stride[p] + x;
    for (int i = 0; i < h; i++, a += f->stride[p], b += f->stride[p])
      for (int j = 0; j < w; j++) sum += (a[j] - b[j]) * (a[j] - b[j]);
  }
  return sum;
}

/** Put the levels of a block coded whole where write_tree looks for them. */
static void keep(Area *area, int cell, int bsl, const int *const quant[3], const int eob[3]) {
  area->size[cell] = (unsigned char)bsl;
  for (int p = 0; p < 3; p++) area->eob[p][cell] = eob[p];
  memcpy(area->luma + cell * 64, quant[0], sizeof(int) << (2 * bsl + 4));
  memcpy(area->chroma[0] + cell * 16, quant[1], sizeof(int) << (2 * bsl + 2));
  memcpy(area->chroma[1] + cell * 16, quant[2], sizeof(int) << (2 * bsl + 2));
}

/**
 * Find how to code the block at (r, c): whole, or as four smaller ones,
 * each searched the same way. Leaves the reconstruction in the picture, the
 * levels and sizes in f->area, and the contexts as they are after the block.
 * @returns error + lambda * bits of what was chosen
 */
static NOINLINE float search(Frame *f, int r, int c, int bsl) {
  int half = 1 << (bsl - 1);
  int whole = r + half < f->mi_rows && c + half < f->mi_cols;
  int cell = cell_of(r, c);
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 1;
  float best = -1;
  Contexts before, after;
  // Levels and reconstruction of the block coded whole, until the split has been tried.
  int luma[1024], chroma[2][256], eob[3];
  unsigned char kept[1536];
  const int *const quant[3] = {luma, chroma[0], chroma[1]};
  if (whole) {
    int avail_u = inside(f, r - 1, c), avail_l = inside(f, r, c - 1);
    if (bsl > 1) contexts(f, r, c, bsl, &before, 0);
    write_split(f, &dry, r, c, bsl, 0);
    eob[0] = make_block(f, 0, c * 4, r * 4, bsl, avail_l, avail_u, luma);
    eob[1] = make_block(f, 1, c * 2, r * 2, bsl - 1, avail_l, avail_u, chroma[0]);
    eob[2] = make_block(f, 2, c * 2, r * 2, bsl - 1, avail_l, avail_u, chroma[1]);
    write_block(f, &dry, r, c, bsl, quant, eob);
    best = (float)error_of(f, r, c, bsl) + f->lambda * (float)dry.bits / 256.0f;
    // A block with nothing to code is not split: smaller ones would only add bits.
    if (bsl == 1 || (!eob[0] && !eob[1] && !eob[2])) {
      keep(&f->area, cell, bsl, quant, eob);
      return best;
    }
    pixels(f, r, c, bsl, kept, 0);
    contexts(f, r, c, bsl, &after, 0);
    contexts(f, r, c, bsl, &before, 1);
  }
  dry.bits = 0;
  write_split(f, &dry, r, c, bsl, 1);
  float split = f->lambda * (float)dry.bits / 256.0f;
  for (int i = 0; i < 4 && (best < 0 || split < best); i++) {
    int rr = r + (i >> 1) * half, cc = c + (i & 1) * half;
    if (rr < f->mi_rows && cc < f->mi_cols) split += search(f, rr, cc, bsl - 1);
  }
  // Split: the smaller blocks have left their sizes and levels in the area.
  if (best < 0 || split < best) return split;
  pixels(f, r, c, bsl, kept, 1);
  contexts(f, r, c, bsl, &after, 1);
  keep(&f->area, cell, bsl, quant, eob);
  return best;
}

/** decode_partition( ) of section 5.11.4 for what the search chose. */
static void write_tree(Frame *f, Coder *ec, int r, int c, int bsl) {
  if (r >= f->mi_rows || c >= f->mi_cols) return;
  const Area *area = &f->area;
  int cell = cell_of(r, c), half = 1 << (bsl - 1);
  int whole = area->size[cell] == bsl;
  write_split(f, ec, r, c, bsl, !whole);
  if (whole) {
    const int *const quant[3] = {area->luma + cell * 64, area->chroma[0] + cell * 16, area->chroma[1] + cell * 16};
    const int eob[3] = {area->eob[0][cell], area->eob[1][cell], area->eob[2][cell]};
    write_block(f, ec, r, c, bsl, quant, eob);
    return;
  }
  for (int i = 0; i < 4; i++) write_tree(f, ec, r + (i >> 1) * half, c + (i & 1) * half, bsl - 1);
}

/** A 64x64 superblock: always split, then each 32x32 area is searched and written. */
static void write_superblock(Frame *f, Coder *ec, int r, int c) {
  write_split(f, ec, r, c, 4, 1);
  for (int i = 0; i < 4; i++) {
    int rr = r + (i >> 1) * 8, cc = c + (i & 1) * 8;
    if (rr >= f->mi_rows || cc >= f->mi_cols) continue;
    Contexts before;
    contexts(f, rr, cc, 3, &before, 0);
    search(f, rr, cc, 3);
    contexts(f, rr, cc, 3, &before, 1);
    write_tree(f, ec, rr, cc, 3);
  }
}

static int tile_log2(int block, int target) {
  int k = 0;
  while ((block << k) < target) k++;
  return k;
}

/** tile_info( ) of section 5.9.15 with uniform spacing and as few tiles as allowed. */
static void layout_tiles(Frame *f) {
  int sb_cols = (f->mi_cols + 15) >> 4, sb_rows = (f->mi_rows + 15) >> 4;
  int min_cols = tile_log2(4096 >> 6, sb_cols);
  int min_tiles = imax(min_cols, tile_log2((4096 * 2304) >> 12, sb_rows * sb_cols));
  f->tile_cols_log2 = min_cols;
  int width = (sb_cols + (1 << min_cols) - 1) >> min_cols;
  int i = 0;
  for (int start = 0; start < sb_cols; start += width) f->col_starts[i++] = start << 4;
  f->col_starts[i] = f->mi_cols;
  f->tile_cols = i;
  f->tile_rows_log2 = imax(min_tiles - min_cols, 0);
  int height = (sb_rows + (1 << f->tile_rows_log2) - 1) >> f->tile_rows_log2;
  i = 0;
  for (int start = 0; start < sb_rows; start += height) f->row_starts[i++] = start << 4;
  f->row_starts[i] = f->mi_rows;
  f->tile_rows = i;
}

static void write_tile_info(const Frame *f, Bits *b) {
  int sb_cols = (f->mi_cols + 15) >> 4, sb_rows = (f->mi_rows + 15) >> 4;
  put(b, 1, 1); // uniform_tile_spacing_flag
  if (f->tile_cols_log2 < tile_log2(1, imin(sb_cols, 64))) put(b, 0, 1); // increment_tile_cols_log2
  if (f->tile_rows_log2 < tile_log2(1, imin(sb_rows, 64))) put(b, 0, 1); // increment_tile_rows_log2
  if (f->tile_cols_log2 || f->tile_rows_log2) {
    put(b, 0, f->tile_cols_log2 + f->tile_rows_log2); // context_update_tile_id
    put(b, 3, 2);                                       // tile_size_bytes_minus_1: four bytes
  }
}

/** Annex A: the lowest level whose picture size and width allow this picture; 31 if none does. */
static int level_for(int width, int height) {
  static const int idx[7] = {0, 1, 4, 5, 8, 12, 16}; // 2.0, 2.1, 3.0, 3.1, 4.0, 5.0, 6.0
  static const int area[7] = {147456, 278784, 665856, 1065024, 2359296, 8912896, 35651584};
  static const int widest[7] = {2048, 2816, 4352, 5504, 6144, 8192, 16384};
  static const int tallest[7] = {1152, 1584, 2448, 3096, 3456, 4352, 8704};
  for (int i = 0; i < 7; i++)
    if (width * height <= area[i] && width <= widest[i] && height <= tallest[i]) return idx[i];
  return 31;
}

static void leb128(Bits *b, unsigned value) {
  do {
    unsigned byte = value & 127;
    value >>= 7;
    put(b, byte | (value ? 128 : 0), 8);
  } while (value);
}

/** sequence_header_obu( ) of section 5.5, reduced for a still picture. */
static int write_sequence_header(const Frame *f, unsigned char *out) {
  unsigned char body[32];
  Bits b = {body, 0};
  int wbits = imax(1, floor_log2((unsigned)imax(f->width - 1, 1)) + 1);
  int hbits = imax(1, floor_log2((unsigned)imax(f->height - 1, 1)) + 1);
  put(&b, 0, 3); // seq_profile: 8-bit 4:2:0
  put(&b, 1, 1); // still_picture
  put(&b, 1, 1); // reduced_still_picture_header
  put(&b, (unsigned)level_for(f->width, f->height), 5);
  put(&b, (unsigned)wbits - 1, 4);
  put(&b, (unsigned)hbits - 1, 4);
  put(&b, (unsigned)f->width - 1, wbits);
  put(&b, (unsigned)f->height - 1, hbits);
  put(&b, 0, 1); // use_128x128_superblock
  put(&b, 0, 1); // enable_filter_intra
  put(&b, 0, 1); // enable_intra_edge_filter
  put(&b, 0, 1); // enable_superres
  put(&b, 0, 1); // enable_cdef
  put(&b, 0, 1); // enable_restoration
  // color_config( ): 8 bits, colour described as sRGB with the BT.601 matrix, full range.
  put(&b, 0, 1);  // high_bitdepth
  put(&b, 0, 1);  // mono_chrome
  put(&b, 1, 1);  // color_description_present_flag
  put(&b, 1, 8);  // color_primaries: BT.709
  put(&b, 13, 8); // transfer_characteristics: sRGB
  put(&b, 6, 8);  // matrix_coefficients: BT.601
  put(&b, 1, 1);  // color_range: full
  put(&b, 0, 2);  // chroma_sample_position: unknown
  put(&b, 0, 1);  // separate_uv_delta_q
  put(&b, 0, 1);  // film_grain_params_present
  trailing(&b);
  int size = b.bits >> 3;
  Bits o = {out, 0};
  put(&o, (1 << 3) | 2, 8); // obu_type OBU_SEQUENCE_HEADER, obu_has_size_field
  leb128(&o, (unsigned)size);
  for (int i = 0; i < size; i++) put(&o, body[i], 8);
  return o.bits >> 3;
}

/** The uncompressed frame header of section 5.9 for this picture. */
static void write_frame_header(const Frame *f, Bits *b) {
  put(b, 0, 1); // disable_cdf_update: let the probabilities adapt
  put(b, 0, 1); // allow_screen_content_tools
  put(b, 0, 1); // render_and_frame_size_different
  write_tile_info(f, b);
  put(b, (unsigned)f->qindex, 8); // base_q_idx
  put(b, 0, 1);                   // DeltaQYDc: delta_coded
  put(b, 0, 1);                   // DeltaQUDc
  put(b, 0, 1);                   // DeltaQUAc
  put(b, 0, 1);                   // using_qmatrix
  put(b, 0, 1);                   // segmentation_enabled
  put(b, 0, 1);                   // delta_q_present (base_q_idx is never 0 here)
  put(b, 0, 6);                   // loop_filter_level[ 0 ]
  put(b, 0, 6);                   // loop_filter_level[ 1 ]
  put(b, 0, 3);                   // loop_filter_sharpness
  put(b, 0, 1);                   // loop_filter_delta_enabled
  put(b, 0, 1);                   // tx_mode_select: TX_MODE_LARGEST
  put(b, 1, 1);                   // reduced_tx_set
  align(b);
}

// ---------------------------------------------------------------- the picture comes in

static Frame *frame;

/** Forget everything allocated. */
__attribute__((export_name("reset"))) void reset(void) {
  heap_top = heap_start;
  frame = 0;
}

/**
 * Start a picture at qindex 1..255.
 * @param lambda1000 lambda as thousandths of the squared AC step in the picture's units; encode.ts has the usual value
 * @returns where to put RGBA rows, at most STRIP of them at a time, for feed( ); 0 on failure
 */
__attribute__((export_name("begin"))) unsigned char *begin(int width, int height, int qindex, int lambda1000) {
  if (width < 1 || height < 1 || width > 65536 || height > 65536 || qindex < 1 || qindex > 255) return 0;
  basis_start();
  prices_start();
  Frame *f = grab(sizeof(Frame));
  if (!f) return 0;
  memset(f, 0, sizeof(Frame));
  f->width = width;
  f->height = height;
  f->mi_cols = 2 * ((width + 7) >> 3);
  f->mi_rows = 2 * ((height + 7) >> 3);
  f->stride[0] = (width + 63) & ~63;
  f->rows[0] = (height + 63) & ~63;
  f->stride[1] = f->stride[2] = f->stride[0] >> 1;
  f->rows[1] = f->rows[2] = f->rows[0] >> 1;
  for (int p = 0; p < 3; p++) {
    size_t n = (size_t)f->stride[p] * (size_t)f->rows[p];
    f->source[p] = grab(n);
    f->recon[p] = grab(n);
    f->above_level[p] = grab((size_t)f->stride[p] / 4);
    f->above_dc[p] = grab((size_t)f->stride[p] / 4);
    if (!f->source[p] || !f->recon[p] || !f->above_level[p] || !f->above_dc[p]) return 0;
  }
  f->cells = f->stride[0] >> 3;
  size_t cells = (size_t)f->cells * (size_t)(f->rows[0] >> 3);
  f->skips = grab(cells);
  f->sizes = grab(cells);
  f->strip = grab((size_t)width * 4 * STRIP);
  if (!f->skips || !f->sizes || !f->strip) return 0;
  f->qindex = qindex;
  f->dc_q = Dc_Qlookup[0][qindex];
  f->ac_q = Ac_Qlookup[0][qindex];
  float step = (float)f->ac_q / 8.0f;
  f->lambda = (float)lambda1000 / 1000.0f * step * step;
  frame = f;
  return f->strip;
}

/**
 * Take `count` rows of the strip as rows y0.. of the picture: RGB to Y'CbCr
 * with the BT.601 matrix, full range, 16 fractional bits; chroma is the
 * mean of each 2x2 group. y0 is even, and so is count except at the bottom.
 * The planes are padded to the right by repeating the last column.
 */
__attribute__((export_name("feed"))) void feed(int y0, int count) {
  Frame *f = frame;
  int w = f->width;
  int ls = f->stride[0], cs = f->stride[1];
  for (int y = 0; y < count; y++) {
    const unsigned char *row = f->strip + (size_t)y * (size_t)w * 4;
    unsigned char *to = f->source[0] + (size_t)(y0 + y) * (size_t)ls;
    for (int x = 0; x < w; x++) {
      const unsigned char *p = row + x * 4;
      to[x] = (unsigned char)((19595 * p[0] + 38470 * p[1] + 7471 * p[2] + 32768) >> 16);
    }
    for (int x = w; x < ls; x++) to[x] = to[w - 1];
  }
  int cw = (w + 1) >> 1;
  for (int y = 0; y < (count + 1) >> 1; y++) {
    unsigned char *cb_to = f->source[1] + (size_t)((y0 >> 1) + y) * (size_t)cs;
    unsigned char *cr_to = f->source[2] + (size_t)((y0 >> 1) + y) * (size_t)cs;
    for (int x = 0; x < cw; x++) {
      int cb = 0, cr = 0;
      for (int dy = 0; dy < 2; dy++)
        for (int dx = 0; dx < 2; dx++) {
          const unsigned char *p = f->strip + ((size_t)imin(2 * y + dy, count - 1) * (size_t)w + (size_t)imin(2 * x + dx, w - 1)) * 4;
          cb += -11059 * p[0] - 21709 * p[1] + 32768 * p[2];
          cr += 32768 * p[0] - 27439 * p[1] - 5329 * p[2];
        }
      cb_to[x] = (unsigned char)clip3(0, 255, 128 + ((cb + 131072) >> 18));
      cr_to[x] = (unsigned char)clip3(0, 255, 128 + ((cr + 131072) >> 18));
    }
    for (int x = cw; x < cs; x++) cb_to[x] = cb_to[cw - 1], cr_to[x] = cr_to[cw - 1];
  }
}

// ---------------------------------------------------------------- the whole picture

/** Make sure the output can take `more` bytes after `used`; it is the last thing on the heap. */
static int reserve(Frame *f, int used, int more) {
  while (used + more > f->out_size) {
    if ((uintptr_t)(f->out + f->out_size) != heap_top || !grab(GROW)) return 0;
    f->out_size += GROW;
  }
  return 1;
}

/**
 * Encode the picture that was fed in.
 * @returns the size of the OBUs (sequence header, then the frame), 0 on failure; see output( )
 */
__attribute__((export_name("finish"))) int finish(void) {
  Frame *f = frame;
  if (!f) return 0;
  // Pad the planes downwards by repeating the last row.
  for (int p = 0; p < 3; p++) {
    int have = p ? (f->height + 1) >> 1 : f->height;
    const unsigned char *from = f->source[p] + (size_t)(have - 1) * (size_t)f->stride[p];
    for (int y = have; y < f->rows[p]; y++) memcpy(f->source[p] + (size_t)y * (size_t)f->stride[p], from, (size_t)f->stride[p]);
  }
  layout_tiles(f);
  f->out_size = GROW;
  f->out = grab(GROW);
  if (!f->out) return 0;
  unsigned char *out = f->out;
  int size = write_sequence_header(f, out);

  // The frame OBU: its header, then the tiles; its size is known only at the end.
  unsigned char header[64];
  Bits hb = {header, 0};
  write_frame_header(f, &hb);
  int tiles = f->tile_cols * f->tile_rows;
  if (tiles > 1) {
    put(&hb, 0, 1); // tile_start_and_end_present_flag
    align(&hb);
  }
  int header_bytes = hb.bits >> 3;
  unsigned char *payload = out + size + 16; // room for the OBU header and its size
  for (int i = 0; i < header_bytes; i++) payload[i] = header[i];
  int at = header_bytes;
  for (int tile = 0; tile < tiles; tile++) {
    int row = tile / f->tile_cols, col = tile % f->tile_cols;
    f->mi_row_start = f->row_starts[row];
    f->mi_row_end = f->row_starts[row + 1];
    f->mi_col_start = f->col_starts[col];
    f->mi_col_end = f->col_starts[col + 1];
    cdfs_start(&f->cdfs, f->qindex);
    for (int p = 0; p < 3; p++) {
      memset(f->above_level[p], 0, (size_t)f->stride[p] / 4);
      memset(f->above_dc[p], 0, (size_t)f->stride[p] / 4);
    }
    int last_tile = tile == tiles - 1;
    int room = last_tile ? 0 : 4;
    int start = size + 16 + at + room;
    if (!reserve(f, start, 64)) return 0;
    Coder ec;
    coder_start(&ec, out + start, f->out_size - start);
    for (int r = f->mi_row_start; r < f->mi_row_end; r += 16) {
      memset(f->left_level, 0, sizeof f->left_level);
      memset(f->left_dc, 0, sizeof f->left_dc);
      for (int c = f->mi_col_start; c < f->mi_col_end; c += 16) write_superblock(f, &ec, r, c);
    }
    coder_finish(&ec);
    if (ec.failed) return 0;
    f->out_size = start + ec.capacity;
    if (!last_tile) {
      unsigned n = (unsigned)ec.size - 1; // tile_size_minus_1, little-endian
      for (int i = 0; i < 4; i++) payload[at + i] = (unsigned char)(n >> (8 * i));
    }
    at += room + ec.size;
  }
  // OBU header and size, then move the payload next to it.
  Bits o = {out + size, 0};
  put(&o, (6 << 3) | 2, 8); // OBU_FRAME, obu_has_size_field
  leb128(&o, (unsigned)at);
  int head = o.bits >> 3;
  unsigned char *to = out + size + head;
  for (int i = 0; i < at; i++) to[i] = payload[i];
  return size + head + at;
}

__attribute__((export_name("output"))) unsigned char *output(void) { return frame->out; }

/** seq_level_idx of the picture, for the av1C box and the brands. */
__attribute__((export_name("level"))) int level(void) { return level_for(frame->width, frame->height); }

/** The reconstruction, as a decoder will show it (padded planes); for tests. */
__attribute__((export_name("plane"))) unsigned char *plane(int index) { return frame->recon[index]; }
__attribute__((export_name("planeStride"))) int plane_stride(int index) { return frame->stride[index]; }

/** How many 8x8 cells belong to blocks of 8, 16 and 32 samples (bsl 1, 2, 3); for tests and measurements. */
__attribute__((export_name("blocks"))) int blocks(int bsl) {
  int count = 0;
  for (int r = 0; r < frame->mi_rows >> 1; r++)
    for (int c = 0; c < frame->mi_cols >> 1; c++) count += frame->sizes[r * frame->cells + c] == bsl;
  return count;
}
