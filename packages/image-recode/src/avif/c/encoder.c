// A still AV1 picture (AV1 Bitstream and Decoding Process Specification,
// version 1.0.0 with errata), written for an AVIF file. Stage 1: 8 bits,
// 4:2:0, every block 8x8 and predicted from its edges (DC_PRED), an 8x8
// DCT for luma and 4x4 for chroma, the arithmetic coder of section 8.2 run
// backwards. No loop filter, CDEF or restoration is switched on, so the
// decoded picture is exactly the reconstruction kept here.
//
// Section numbers below are those of the specification. Built with
// clang --target=wasm32 and no C library: see scripts/build-avif.mjs.

#include "tables.h"

typedef unsigned long size_t;
typedef __UINTPTR_TYPE__ uintptr_t;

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

/** Space for the caller's pixels; everything is released by the next call of encode. */
__attribute__((export_name("alloc"))) void *alloc(int size) { return grab((size_t)size); }

/** Forget everything allocated. */
__attribute__((export_name("reset"))) void reset(void) { heap_top = heap_start; }

// ---------------------------------------------------------------- small helpers

// Kept as functions of their own: Chrome starts WebAssembly in a quick
// compiler and moves a function to the optimizing one only for later calls,
// so one large function would run unoptimized for a whole picture.
#define NOINLINE __attribute__((noinline))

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

// ---------------------------------------------------------------- arithmetic coder
//
// The inverse of the symbol decoder of section 8.2. The decoder keeps a
// 16-bit range R and compares the coded value against
//   cur(s) = ((R >> 8) * (f(s) >> 6) >> 1) + 4 * (N - s - 1),  f(s) = 32768 - cdf[s],
// symbol s owning the values from cur(s) up to cur(s - 1) (R for s = 0),
// counted downwards from the top of the range. Here the interval is kept as
// [low, low + R) counted upwards in units of 2^-(15 + D), where D is the
// number of bits shifted in so far, so symbol s moves low up by R - cur(s - 1).

typedef struct {
  unsigned char *data;
  int size, capacity;
  unsigned long long low;
  unsigned rng;
  int frame;  // bits of low that are not yet written, 15 + D - written
  int failed; // out of space
} Coder;

static void coder_start(Coder *ec, unsigned char *data, int capacity) {
  ec->data = data;
  ec->size = 0;
  ec->capacity = capacity;
  ec->low = 0;
  ec->rng = 32768;
  ec->frame = 15;
  ec->failed = 0;
}

static void carry(Coder *ec) {
  for (int at = ec->size - 1; at >= 0; at--) {
    if (++ec->data[at]) return;
  }
}

static void emit(Coder *ec, unsigned byte) {
  if (ec->size >= ec->capacity) {
    ec->failed = 1;
    return;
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
  unsigned top = s ? cut(ec->rng, cdf, n, s - 1) : ec->rng;
  unsigned bottom = cut(ec->rng, cdf, n, s);
  ec->low += ec->rng - top;
  ec->rng = top - bottom;
  renormalize(ec);
}

static void code(Coder *ec, uint16_t *cdf, int n, int s) {
  code_fixed(ec, cdf, n, s);
  adapt(cdf, n, s);
}

/** read_bool and read_literal of section 8.2.3 and 8.2.5: equal chances, no adaptation. */
static void literal(Coder *ec, unsigned value, int n) {
  static const uint16_t half[3] = {1 << 14, 1 << 15, 0};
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
  uint16_t y_mode[5][5][14];
  uint16_t uv_mode[13][15];
  uint16_t partition8[4][5];
  uint16_t partition16[4][11];
  uint16_t partition32[4][11];
  uint16_t partition64[4][11];
  uint16_t skip[3][3];
  uint16_t tx_type[3][13][6];
  uint16_t txb_skip[5][13][3];
  uint16_t eob16[2][2][6];
  uint16_t eob64[2][2][8];
  uint16_t eob_extra[5][2][9][3];
  uint16_t dc_sign[2][3][3];
  uint16_t base_eob[5][2][4][4];
  uint16_t base[5][2][42][5];
  uint16_t br[5][2][21][5];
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
  memcpy(t->eob_extra, Default_Eob_Extra_Cdf[q], sizeof t->eob_extra);
  memcpy(t->dc_sign, Default_Dc_Sign_Cdf[q], sizeof t->dc_sign);
  memcpy(t->base_eob, Default_Coeff_Base_Eob_Cdf[q], sizeof t->base_eob);
  memcpy(t->base, Default_Coeff_Base_Cdf[q], sizeof t->base);
  memcpy(t->br, Default_Coeff_Br_Cdf[q], sizeof t->br);
}

// ---------------------------------------------------------------- transforms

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

/** B( a, b, angle, flip ) of section 7.13.2.1. */
static void butterfly(int *t, int a, int b, int angle, int flip) {
  long long x = (long long)t[a] * cos128(angle) - (long long)t[b] * sin128(angle);
  long long y = (long long)t[a] * sin128(angle) + (long long)t[b] * cos128(angle);
  t[a] = (int)((x + 2048) >> 12);
  t[b] = (int)((y + 2048) >> 12);
  if (flip) {
    int s = t[a];
    t[a] = t[b];
    t[b] = s;
  }
}

/** H( a, b, flip, r ) of section 7.13.2.1. */
static void hadamard(int *t, int a, int b, int flip, int r) {
  if (flip) {
    int s = a;
    a = b;
    b = s;
  }
  int x = t[a], y = t[b];
  int lo = -(1 << (r - 1)), hi = (1 << (r - 1)) - 1;
  t[a] = clip3(lo, hi, x + y);
  t[b] = clip3(lo, hi, x - y);
}

/** The inverse DCT of section 7.13.2.3 for n = 2 (4 points) and n = 3 (8 points). */
static void inverse_dct(int *t, int n, int r) {
  int copy[8];
  for (int i = 0; i < (1 << n); i++) copy[i] = t[i];
  for (int i = 0; i < (1 << n); i++) t[i] = copy[brev(n, i)];
  if (n >= 3)
    for (int i = 0; i < 2; i++) butterfly(t, 4 + i, 7 - i, 56 - 32 * i, 0); // step 8
  for (int i = 0; i < 2; i++) butterfly(t, 2 * i, 2 * i + 1, 32 + 16 * i, 1 - i); // step 12
  if (n >= 3)
    for (int i = 0; i < 2; i++) hadamard(t, 4 + 2 * i, 5 + 2 * i, i, r); // step 13
  for (int i = 0; i < 2; i++) hadamard(t, i, 3 - i, 0, r); // step 17
  if (n >= 3) butterfly(t, 6, 5, 32, 1); // step 18
  if (n >= 3)
    for (int i = 0; i < 4; i++) hadamard(t, i, 7 - i, 0, r); // step 22
}

/**
 * The 2D inverse transform of section 7.13.3 for DCT_DCT, and the
 * reconstruction of section 7.12.3: Dequant is in raster order, the result
 * is added to the prediction already in the picture.
 */
NOINLINE static void inverse_add(const int *dequant, int log2n, unsigned char *pixels, int stride) {
  int n = 1 << log2n;
  int row_shift = log2n == 3 ? 1 : 0; // Transform_Row_Shift of TX_8X8 and TX_4X4
  int residual[64];
  int t[8];
  for (int i = 0; i < n; i++) {
    for (int j = 0; j < n; j++) t[j] = dequant[i * n + j];
    inverse_dct(t, log2n, 16); // rowClampRange = BitDepth + 8
    for (int j = 0; j < n; j++) residual[i * n + j] = clip3(-32768, 32767, round2(t[j], row_shift)); // colClampRange 16
  }
  for (int j = 0; j < n; j++) {
    for (int i = 0; i < n; i++) t[i] = residual[i * n + j];
    inverse_dct(t, log2n, 16);
    for (int i = 0; i < n; i++) {
      unsigned char *p = pixels + i * stride + j;
      *p = (unsigned char)clip3(0, 255, *p + round2(t[i], 4));
    }
  }
}

/**
 * The forward DCT, scaled so that the inverse above brings it back: AV1
 * coefficients are 8 times those of an orthonormal 2D DCT for both sizes.
 * The basis comes from the same cosine table.
 */
static float basis8[8][8], basis4[4][4];

static void basis_start(void) {
  for (int k = 0; k < 8; k++)
    for (int x = 0; x < 8; x++)
      basis8[k][x] = (float)cos128(8 * (2 * x + 1) * k) / 4096.0f * (k ? 0.5f : 0.35355339f);
  for (int k = 0; k < 4; k++)
    for (int x = 0; x < 4; x++)
      basis4[k][x] = (float)cos128(16 * (2 * x + 1) * k) / 4096.0f * (k ? 0.70710678f : 0.5f);
}

NOINLINE static void forward8(const int *residual, float *out) {
  float tmp[64];
  for (int i = 0; i < 8; i++)
    for (int k = 0; k < 8; k++) {
      float s = 0;
      for (int x = 0; x < 8; x++) s += basis8[k][x] * (float)residual[i * 8 + x];
      tmp[i * 8 + k] = s;
    }
  for (int k = 0; k < 8; k++)
    for (int j = 0; j < 8; j++) {
      float s = 0;
      for (int y = 0; y < 8; y++) s += basis8[k][y] * tmp[y * 8 + j];
      out[k * 8 + j] = 8.0f * s;
    }
}

NOINLINE static void forward4(const int *residual, float *out) {
  float tmp[16];
  for (int i = 0; i < 4; i++)
    for (int k = 0; k < 4; k++) {
      float s = 0;
      for (int x = 0; x < 4; x++) s += basis4[k][x] * (float)residual[i * 4 + x];
      tmp[i * 4 + k] = s;
    }
  for (int k = 0; k < 4; k++)
    for (int j = 0; j < 4; j++) {
      float s = 0;
      for (int y = 0; y < 4; y++) s += basis4[k][y] * tmp[y * 4 + j];
      out[k * 4 + j] = 8.0f * s;
    }
}

// ---------------------------------------------------------------- the frame

typedef struct {
  int width, height;          // the picture
  int mi_cols, mi_rows;       // in 4x4 units, always even
  int stride[3], rows[3];     // planes, padded to whole 8x8 luma blocks
  unsigned char *source[3];   // what is coded
  unsigned char *recon[3];    // what the decoder will show
  int qindex, dc_q[2], ac_q[2];
  // Contexts, in 4-sample units of each plane, for the whole width; above
  // ones are cleared per tile, left ones per superblock row.
  unsigned char *above_level[3], *above_dc[3];
  unsigned char left_level[3][16], left_dc[3][16];
  unsigned char *skips; // per 8x8 block
  int tile_cols_log2, tile_rows_log2, tile_cols, tile_rows;
  int col_starts[65], row_starts[65];
  int mi_row_start, mi_row_end, mi_col_start, mi_col_end;
  Cdfs cdfs;
} Frame;

static int inside(const Frame *f, int r, int c) {
  return c >= f->mi_col_start && c < f->mi_col_end && r >= f->mi_row_start && r < f->mi_row_end;
}

/** DC_PRED of section 7.11.2.5, into the reconstruction. */
static void predict_dc(unsigned char *p, int stride, int n, int log2n, int have_left, int have_above) {
  int sum = 0, value;
  if (have_left && have_above) {
    for (int k = 0; k < n; k++) sum += p[k * stride - 1] + p[-stride + k];
    value = (sum + n) / (2 * n);
  } else if (have_left) {
    for (int k = 0; k < n; k++) sum += p[k * stride - 1];
    value = (sum + (n >> 1)) >> log2n;
  } else if (have_above) {
    for (int k = 0; k < n; k++) sum += p[-stride + k];
    value = (sum + (n >> 1)) >> log2n;
  } else {
    value = 128;
  }
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) p[i * stride + j] = (unsigned char)value;
}

/** One transform block: its quantized coefficients in raster order, and where the last one is in scan order. */
typedef struct {
  int quant[64];
  int eob;
} Block;

/**
 * Predict, transform and quantize one plane of one 8x8 block, and
 * reconstruct it as the decoder will.
 */
NOINLINE static void make_block(Frame *f, int plane, int x, int y, int have_left, int have_above, Block *out) {
  int log2n = plane ? 2 : 3, n = 1 << log2n;
  int stride = f->stride[plane];
  unsigned char *rec = f->recon[plane] + y * stride + x;
  const unsigned char *src = f->source[plane] + y * stride + x;
  predict_dc(rec, stride, n, log2n, have_left, have_above);
  int residual[64];
  float coeff[64];
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) residual[i * n + j] = src[i * stride + j] - rec[i * stride + j];
  if (plane) forward4(residual, coeff);
  else forward8(residual, coeff);
  const uint8_t *scan = plane ? Default_Scan_4x4 : Default_Scan_8x8;
  int type = plane > 0;
  out->eob = 0;
  for (int i = 0; i < n * n; i++) {
    int step = i ? f->ac_q[type] : f->dc_q[type];
    float a = coeff[i] < 0 ? -coeff[i] : coeff[i];
    // A dead zone: small values go to zero sooner than plain rounding would take them.
    int level = (int)(a / (float)step + (i ? 0.38f : 0.5f));
    if (level > 65535) level = 65535;
    out->quant[i] = coeff[i] < 0 ? -level : level;
  }
  for (int c = n * n - 1; c >= 0; c--)
    if (out->quant[scan[c]]) {
      out->eob = c + 1;
      break;
    }
  if (!out->eob) return;
  int dequant[64];
  for (int i = 0; i < n * n; i++) {
    long long dq = (long long)out->quant[i] * (i ? f->ac_q[type] : f->dc_q[type]);
    int sign = dq < 0;
    long long magnitude = (sign ? -dq : dq) & 0xFFFFFF;
    dequant[i] = clip3(-(1 << 15), (1 << 15) - 1, (int)(sign ? -magnitude : magnitude));
  }
  inverse_add(dequant, log2n, rec, stride);
}

/**
 * coeffs( ) of section 5.11.39 for one transform block: plane 0 is TX_8X8,
 * chroma TX_4X4, the type is DCT_DCT.
 */
NOINLINE static void write_coeffs(Frame *f, Coder *ec, int plane, int x4, int y4, const Block *b) {
  Cdfs *t = &f->cdfs;
  int log2n = plane ? 2 : 3, n = 1 << log2n, w4 = n >> 2;
  int tx = plane ? 0 : 1; // TX_4X4, TX_8X8; also txSzCtx
  int type = plane > 0;
  int max_x4 = plane ? f->mi_cols >> 1 : f->mi_cols;
  int max_y4 = plane ? f->mi_rows >> 1 : f->mi_rows;
  int ly4 = y4 & (plane ? 7 : 15); // within the superblock row
  // all_zero: for luma the transform is as large as the block, so the context is 0.
  int ctx = 0;
  if (plane) {
    int above = 0, left = 0;
    for (int i = 0; i < w4; i++) {
      if (x4 + i < max_x4) above |= f->above_level[plane][x4 + i] | f->above_dc[plane][x4 + i];
      if (y4 + i < max_y4) left |= f->left_level[plane][ly4 + i] | f->left_dc[plane][ly4 + i];
    }
    ctx = 7 + (above != 0) + (left != 0);
  }
  code(ec, t->txb_skip[tx][ctx], 2, b->eob == 0);
  int cul = 0, dc_category = 0;
  if (b->eob) {
    // transform_type: TX_SET_INTRA_2 (reduced_tx_set), DCT_DCT is symbol 1 of Tx_Type_Intra_Inv_Set2.
    if (!plane) code(ec, t->tx_type[1][0], 5, 1);
    int eob = b->eob;
    int eob_pt = eob < 3 ? eob : floor_log2((unsigned)(eob - 1)) + 2;
    if (plane) code(ec, t->eob16[type][0], 5, eob_pt - 1);
    else code(ec, t->eob64[type][0], 7, eob_pt - 1);
    if (eob_pt >= 3) {
      int rest = eob - ((1 << (eob_pt - 2)) + 1);
      int shift = eob_pt - 3;
      code(ec, t->eob_extra[tx][type][eob_pt - 3], 2, (rest >> shift) & 1);
      for (int i = shift - 1; i >= 0; i--) literal(ec, (unsigned)(rest >> i) & 1, 1);
    }
    const uint8_t *scan = plane ? Default_Scan_4x4 : Default_Scan_8x8;
    int levels[64] = {0}; // Quant as the decoder has it while reading the levels
    for (int c = eob - 1; c >= 0; c--) {
      int pos = scan[c];
      int level = iabs(b->quant[pos]);
      int row = pos >> log2n, col = pos & (n - 1);
      if (c == eob - 1) {
        int k = c == 0 ? 0 : c <= (n * n) / 8 ? 1 : c <= (n * n) / 4 ? 2 : 3;
        code(ec, t->base_eob[tx][type][k], 3, imin(level, 3) - 1);
      } else {
        int k = 0;
        if (pos) {
          int mag = 0;
          for (int i = 0; i < 5; i++) {
            int rr = row + Sig_Ref_Diff_Offset[0][i][0], cc = col + Sig_Ref_Diff_Offset[0][i][1];
            if (rr < n && cc < n) mag += imin(levels[(rr << log2n) + cc], 3);
          }
          k = imin((mag + 1) >> 1, 4) + Coeff_Base_Ctx_Offset[tx][imin(row, 4)][imin(col, 4)];
        }
        code(ec, t->base[tx][type][k], 4, imin(level, 3));
      }
      if (level > 2) {
        int mag = 0;
        for (int i = 0; i < 3; i++) {
          int rr = row + Mag_Ref_Offset_With_Tx_Class[0][i][0], cc = col + Mag_Ref_Offset_With_Tx_Class[0][i][1];
          if (rr < n && cc < n) mag += imin(levels[rr * n + cc], 15);
        }
        mag = imin((mag + 1) >> 1, 6);
        int k = pos == 0 ? mag : row < 2 && col < 2 ? mag + 7 : mag + 14;
        int rest = imin(level, 15) - 3;
        for (int i = 0; i < 4; i++) {
          int s = imin(rest, 3);
          code(ec, t->br[tx][type][k], 4, s);
          rest -= s;
          if (s < 3) break;
        }
      }
      levels[pos] = imin(level, 15);
    }
    for (int c = 0; c < eob; c++) {
      int pos = scan[c];
      int value = b->quant[pos];
      int level = iabs(value);
      if (level) {
        if (c == 0) {
          int sign = 0;
          for (int i = 0; i < w4; i++) {
            if (x4 + i < max_x4) sign += f->above_dc[plane][x4 + i] == 1 ? -1 : f->above_dc[plane][x4 + i] == 2;
            if (y4 + i < max_y4) sign += f->left_dc[plane][ly4 + i] == 1 ? -1 : f->left_dc[plane][ly4 + i] == 2;
          }
          code(ec, t->dc_sign[type][sign < 0 ? 1 : sign > 0 ? 2 : 0], 2, value < 0);
        } else {
          literal(ec, value < 0, 1);
        }
      }
      if (level > 14) {
        // Exp-Golomb of level - 14: length - 1 zeros, a one, then the lower bits.
        unsigned x = (unsigned)(level - 14);
        int length = floor_log2(x) + 1;
        for (int i = 1; i < length; i++) literal(ec, 0, 1);
        literal(ec, 1, 1);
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

/** decode_block( ) of section 5.11.5 for an 8x8 block at mi position (r, c). */
NOINLINE static void write_block(Frame *f, Coder *ec, int r, int c) {
  int avail_u = inside(f, r - 1, c), avail_l = inside(f, r, c - 1);
  Block blocks[3];
  make_block(f, 0, c * 4, r * 4, avail_l, avail_u, &blocks[0]);
  make_block(f, 1, c * 2, r * 2, avail_l, avail_u, &blocks[1]);
  make_block(f, 2, c * 2, r * 2, avail_l, avail_u, &blocks[2]);
  int skip = !blocks[0].eob && !blocks[1].eob && !blocks[2].eob;
  int bcol = c >> 1, brow = r >> 1, bcols = f->mi_cols >> 1;
  // intra_frame_mode_info: skip, then the modes. Both modes are DC_PRED, whose context is 0.
  int ctx = (avail_u ? f->skips[(brow - 1) * bcols + bcol] : 0) + (avail_l ? f->skips[brow * bcols + bcol - 1] : 0);
  code(ec, f->cdfs.skip[ctx], 2, skip);
  code(ec, f->cdfs.y_mode[0][0], 13, 0);
  code(ec, f->cdfs.uv_mode[0], 14, 0);
  f->skips[brow * bcols + bcol] = (unsigned char)skip;
  if (skip) {
    // reset_block_context
    for (int plane = 0; plane < 3; plane++) {
      int w4 = plane ? 1 : 2;
      int x4 = plane ? c >> 1 : c, y4 = (plane ? r >> 1 : r) & (plane ? 7 : 15);
      for (int i = 0; i < w4; i++) {
        f->above_level[plane][x4 + i] = f->above_dc[plane][x4 + i] = 0;
        f->left_level[plane][y4 + i] = f->left_dc[plane][y4 + i] = 0;
      }
    }
    return;
  }
  write_coeffs(f, ec, 0, c, r, &blocks[0]);
  write_coeffs(f, ec, 1, c >> 1, r >> 1, &blocks[1]);
  write_coeffs(f, ec, 2, c >> 1, r >> 1, &blocks[2]);
}

/**
 * decode_partition( ) of section 5.11.4: split every superblock down to
 * 8x8 blocks. Partition contexts: every block is 8x8, so a neighbour that
 * exists is always narrower than a block of 16 or more.
 */
static void write_partition(Frame *f, Coder *ec, int r, int c, int log2mi) {
  if (r >= f->mi_rows || c >= f->mi_cols) return;
  int avail_u = inside(f, r - 1, c), avail_l = inside(f, r, c - 1);
  int half = 1 << (log2mi - 1);
  int has_rows = r + half < f->mi_rows, has_cols = c + half < f->mi_cols;
  if (log2mi == 1) {
    code(ec, f->cdfs.partition8[0], 4, 0); // PARTITION_NONE; both neighbours are 8x8 too
    write_block(f, ec, r, c);
    return;
  }
  int ctx = avail_l * 2 + avail_u;
  uint16_t *cdf = log2mi == 2 ? f->cdfs.partition16[ctx] : log2mi == 3 ? f->cdfs.partition32[ctx] : f->cdfs.partition64[ctx];
#define P(v) (cdf[v] - cdf[(v) - 1])
  if (has_rows && has_cols) {
    code(ec, cdf, 10, 3); // PARTITION_SPLIT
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
  write_partition(f, ec, r, c, log2mi - 1);
  write_partition(f, ec, r, c + half, log2mi - 1);
  write_partition(f, ec, r + half, c, log2mi - 1);
  write_partition(f, ec, r + half, c + half, log2mi - 1);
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

// ---------------------------------------------------------------- colour

/**
 * RGB to Y'CbCr with the BT.601 matrix, full range, 16 fractional bits.
 * Chroma is the mean of each 2x2 group. The picture is padded to whole
 * 8x8 blocks by repeating its last column and row.
 */
static void convert(Frame *f, const unsigned char *rgba) {
  int w = f->width, h = f->height;
  int ls = f->stride[0], cs = f->stride[1];
  for (int y = 0; y < f->rows[0]; y++) {
    const unsigned char *row = rgba + (size_t)imin(y, h - 1) * w * 4;
    for (int x = 0; x < ls; x++) {
      const unsigned char *p = row + imin(x, w - 1) * 4;
      f->source[0][y * ls + x] = (unsigned char)((19595 * p[0] + 38470 * p[1] + 7471 * p[2] + 32768) >> 16);
    }
  }
  for (int y = 0; y < f->rows[1]; y++)
    for (int x = 0; x < cs; x++) {
      int cb = 0, cr = 0;
      for (int dy = 0; dy < 2; dy++)
        for (int dx = 0; dx < 2; dx++) {
          const unsigned char *p = rgba + ((size_t)imin(2 * y + dy, h - 1) * w + imin(2 * x + dx, w - 1)) * 4;
          cb += -11059 * p[0] - 21709 * p[1] + 32768 * p[2];
          cr += 32768 * p[0] - 27439 * p[1] - 5329 * p[2];
        }
      f->source[1][y * cs + x] = (unsigned char)clip3(0, 255, 128 + ((cb + 131072) >> 18));
      f->source[2][y * cs + x] = (unsigned char)clip3(0, 255, 128 + ((cr + 131072) >> 18));
    }
}

// ---------------------------------------------------------------- the whole picture

static unsigned char *result;
static int result_size;
static Frame *last;

/**
 * Encode RGBA pixels (alpha is ignored) at qindex 1..255.
 * @returns the size of the OBUs (sequence header, then the frame), 0 on failure; see output( )
 */
__attribute__((export_name("encode"))) int encode(const unsigned char *rgba, int width, int height, int qindex) {
  if (width < 1 || height < 1 || width > 65536 || height > 65536 || qindex < 1 || qindex > 255) return 0;
  basis_start();
  Frame *f = grab(sizeof(Frame));
  if (!f) return 0;
  memset(f, 0, sizeof(Frame));
  last = f;
  f->width = width;
  f->height = height;
  f->mi_cols = 2 * ((width + 7) >> 3);
  f->mi_rows = 2 * ((height + 7) >> 3);
  f->stride[0] = f->mi_cols * 4;
  f->rows[0] = f->mi_rows * 4;
  f->stride[1] = f->stride[2] = f->stride[0] >> 1;
  f->rows[1] = f->rows[2] = f->rows[0] >> 1;
  for (int p = 0; p < 3; p++) {
    size_t n = (size_t)f->stride[p] * f->rows[p];
    f->source[p] = grab(n);
    f->recon[p] = grab(n);
    f->above_level[p] = grab((size_t)f->stride[p] / 4 + 16);
    f->above_dc[p] = grab((size_t)f->stride[p] / 4 + 16);
    if (!f->source[p] || !f->recon[p] || !f->above_level[p] || !f->above_dc[p]) return 0;
  }
  f->skips = grab((size_t)(f->mi_cols >> 1) * (f->mi_rows >> 1));
  if (!f->skips) return 0;
  f->qindex = qindex;
  f->dc_q[0] = f->dc_q[1] = Dc_Qlookup[0][qindex];
  f->ac_q[0] = f->ac_q[1] = Ac_Qlookup[0][qindex];
  convert(f, rgba);
  layout_tiles(f);

  // Room for the worst case: a few bits per sample at most, plus the headers.
  size_t capacity = (size_t)f->stride[0] * f->rows[0] * 3 + 4096;
  unsigned char *out = grab(capacity);
  if (!out) return 0;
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
    cdfs_start(&f->cdfs, qindex);
    for (int p = 0; p < 3; p++) {
      memset(f->above_level[p], 0, (size_t)f->stride[p] / 4 + 16);
      memset(f->above_dc[p], 0, (size_t)f->stride[p] / 4 + 16);
    }
    int last_tile = tile == tiles - 1;
    int room = last_tile ? 0 : 4;
    Coder ec;
    coder_start(&ec, payload + at + room, (int)(capacity - (size_t)(payload + at + room - out)));
    for (int r = f->mi_row_start; r < f->mi_row_end; r += 16) {
      memset(f->left_level, 0, sizeof f->left_level);
      memset(f->left_dc, 0, sizeof f->left_dc);
      for (int c = f->mi_col_start; c < f->mi_col_end; c += 16) write_partition(f, &ec, r, c, 4);
    }
    coder_finish(&ec);
    if (ec.failed) return 0;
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
  result = out;
  result_size = size + head + at;
  return result_size;
}

__attribute__((export_name("output"))) unsigned char *output(void) { return result; }

/** The sequence header OBU alone, for the av1C box: it is at the start of the output. */
__attribute__((export_name("sequenceHeaderSize"))) int sequence_header_size(void) { return 2 + result[1]; }

/** The reconstruction, as a decoder will show it (padded planes); for tests. */
__attribute__((export_name("plane"))) unsigned char *plane(int index) { return last ? last->recon[index] : 0; }
__attribute__((export_name("planeStride"))) int plane_stride(int index) { return last ? last->stride[index] : 0; }

/** seq_level_idx of the last picture, for the av1C box and the brands. */
__attribute__((export_name("level"))) int level(void) { return last ? level_for(last->width, last->height) : 0; }
