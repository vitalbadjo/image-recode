// A still AV1 picture (AV1 Bitstream and Decoding Process Specification,
// version 1.0.0 with errata), written for an AVIF file. 8 bits, 4:2:0.
// Blocks are square, 8x8, 16x16 or 32x32, each transformed whole (chroma at
// half the size). A block is predicted from its edges in one of the thirteen
// intra modes, the directional ones at any of their angles; chroma may also
// be predicted from the luma of its block (CfL). The transform is a DCT, an
// ADST or one of each up to 16x16. The size, the modes, the transform and the
// coefficients to keep are chosen for the least error + lambda * bits. The
// arithmetic coder is that of section 8.2 run backwards. No loop filter,
// CDEF, restoration or edge filter is switched on, so the decoded picture is
// exactly the reconstruction kept here.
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
// For what runs once per block or less: the compiler's fast forms of these loops cost more bytes than they save time.
#define SMALL __attribute__((minsize))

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

/**
 * log2 of x >= 1 in steps of 1/4096, in integers only: the line between
 * powers of two with a parabola added, within 0.01. cellLogs( ) in
 * layout.ts counts the same way.
 */
static int log2_q12(int x) {
  int e = 31 - __builtin_clz((unsigned)x), f = ((x - (1 << e)) << 12) >> e;
  return (e << 12) + f + ((((f * (4096 - f)) >> 12) * 355) >> 10);
}

/** 2 to the power y, |y| < 30: a polynomial for the fraction, within 2e-5. */
static float exp2_of(float y) {
  float whole = __builtin_floorf(y), x = y - whole;
  float p = 1.0f + x * (0.6931472f + x * (0.2402265f + x * (0.0555041f + x * 0.0096181f)));
  for (int i = (int)whole; i > 0; i--) p *= 2.0f;
  for (int i = (int)whole; i < 0; i++) p *= 0.5f;
  return p;
}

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

static SMALL void prices_start(void) {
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
  unsigned low; // below 2^frame, plus at most one carry bit; 32 bits are enough (see renormalize)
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
  // low is below 2^frame + 2^16 with frame at most 23 here, so a shift of at most 8 keeps it below 2^32;
  // after each such step whole bytes go out and frame is again below 24. The bytes are those of one shift by d.
  while (d > 0) {
    int s = d < 8 ? d : 8;
    d -= s;
    ec->low <<= s;
    ec->frame += s;
    if (ec->low >> ec->frame) {
      carry(ec);
      ec->low -= 1u << ec->frame;
    }
    // Bits more than 16 above the bottom can only change by a carry, which reaches back into the buffer.
    while (ec->frame >= 24) {
      emit(ec, ec->low >> (ec->frame - 8));
      ec->frame -= 8;
      ec->low &= (1u << ec->frame) - 1;
    }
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
static SMALL void coder_finish(Coder *ec) {
  // low is below 2^24 here (frame < 24), so all of this fits in 32 bits.
  unsigned low = ec->low;
  unsigned k = low <= (1u << 14) ? 0 : (low - (1u << 14) + (1u << 15) - 1) >> 15;
  unsigned value = (k << 15) + (1u << 14);
  if (value >> ec->frame) {
    carry(ec);
    value -= 1u << ec->frame;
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
  uint16_t angle[8][8];
  uint16_t cfl_sign[9];
  uint16_t cfl_alpha[6][17];
  uint16_t partition8[4][5];
  uint16_t partition16[4][11];
  uint16_t partition32[4][11];
  uint16_t partition64[4][11];
  uint16_t skip[3][3];
  uint16_t tx_type[3][13][6];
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
  // Palettes of luma (section 5.11.46): has_palette_y by bsizeCtx and ctx, has_palette_uv (always 0 here)
  // by ctx, the size by bsizeCtx, the colour indices by size - 2 and context.
  uint16_t palette_y[7][3][3];
  uint16_t palette_uv[2][3];
  uint16_t palette_size[7][8];
  uint16_t palette_color[7][5][9];
  // Intra block copy: use_intrabc, the motion vector with MvCtx = MV_INTRABC_CONTEXT (by component where the
  // specification has one), inter_tx_type of TX_SET_INTER_3 by square size.
  uint16_t intrabc[3], mv_joint[5], mv_sign[2][3], mv_class[2][12], mv_class0[2][3], mv_bit[2][10][3], inter_tx[4][3];
} Cdfs;

/** init_non_coeff_cdfs and init_coeff_cdfs of section 6.8.2, for the parts used here. */
static SMALL void cdfs_start(Cdfs *t, int qindex) {
  int q = qindex <= 20 ? 0 : qindex <= 60 ? 1 : qindex <= 120 ? 2 : 3;
  memcpy(t->y_mode, Default_Intra_Frame_Y_Mode_Cdf, sizeof t->y_mode);
  memcpy(t->uv_mode, Default_Uv_Mode_Cfl_Allowed_Cdf, sizeof t->uv_mode);
  memcpy(t->angle, Default_Angle_Delta_Cdf, sizeof t->angle);
  memcpy(t->cfl_sign, Default_Cfl_Sign_Cdf, sizeof t->cfl_sign);
  memcpy(t->cfl_alpha, Default_Cfl_Alpha_Cdf, sizeof t->cfl_alpha);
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
  memcpy(t->palette_y, Default_Palette_Y_Mode_Cdf, sizeof t->palette_y);
  memcpy(t->palette_uv, Default_Palette_Uv_Mode_Cdf, sizeof t->palette_uv);
  memcpy(t->palette_size, Default_Palette_Y_Size_Cdf, sizeof t->palette_size);
  static const uint16_t *const colors[7] = {&Default_Palette_Size_2_Y_Color_Cdf[0][0], &Default_Palette_Size_3_Y_Color_Cdf[0][0],
                                            &Default_Palette_Size_4_Y_Color_Cdf[0][0], &Default_Palette_Size_5_Y_Color_Cdf[0][0],
                                            &Default_Palette_Size_6_Y_Color_Cdf[0][0], &Default_Palette_Size_7_Y_Color_Cdf[0][0],
                                            &Default_Palette_Size_8_Y_Color_Cdf[0][0]};
  for (int n = 2; n <= 8; n++)
    for (int ctx = 0; ctx < 5; ctx++) memcpy(t->palette_color[n - 2][ctx], colors[n - 2] + ctx * (n + 1), sizeof(uint16_t) * (size_t)(n + 1));
  memcpy(t->intrabc, Default_Intrabc_Cdf, sizeof t->intrabc);
  memcpy(t->mv_joint, Default_Mv_Joint_Cdf, sizeof t->mv_joint);
  memcpy(t->mv_class, Default_Mv_Class_Cdf, sizeof t->mv_class);
  for (int comp = 0; comp < 2; comp++) {
    memcpy(t->mv_sign[comp], Default_Mv_Sign_Cdf, sizeof t->mv_sign[comp]);
    memcpy(t->mv_class0[comp], Default_Mv_Class0_Bit_Cdf, sizeof t->mv_class0[comp]);
    memcpy(t->mv_bit[comp], Default_Mv_Bit_Cdf, sizeof t->mv_bit[comp]);
  }
  memcpy(t->inter_tx, Default_Inter_Tx_Type_Set3_Cdf, sizeof t->inter_tx);
}

// ---------------------------------------------------------------- transforms
//
// A transform is named by t = 0..3 for 4x4, 8x8, 16x16 and 32x32, which is
// also TX_4X4..TX_32X32 and the txSzCtx of the specification, and by its
// type: bit 0 is set for an ADST down the columns, bit 1 for an ADST along
// the rows. These are DCT_DCT, ADST_DCT, DCT_ADST and ADST_ADST, in the
// numbering of the specification; 32x32 is always DCT_DCT.

static const uint16_t *const SCANS[4] = {Default_Scan_4x4, Default_Scan_8x8, Default_Scan_16x16, Default_Scan_32x32};

// The identity transform both ways (IDTX), for sharp edges: type 4 here. Its coefficients are the residual
// times 8 at every size, as the inverse of section 7.13.3 takes them (at 32x32 with dqDenom 2), and it uses
// the default scan and the contexts of the 2D transforms (section 5.11.39).
#define IDTX 4
/** The symbol of intra_tx_type for each type here, in the order of Tx_Type_Intra_Inv_Set2. */
static const unsigned char INTRA_TX_SYMBOL[5] = {1, 3, 4, 2, 0};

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

/** The inverse ADST of sections 7.13.2.4 to 7.13.2.9 for 4, 8 and 16 points (n = 2..4). */
static SMALL NOINLINE void inverse_adst(int *t, int n) {
  if (n == 2) {
    int s0 = 1321 * t[0], s1 = 2482 * t[0], s2 = 3344 * t[1], s3 = 3803 * t[2];
    int s4 = 1321 * t[2], s5 = 2482 * t[3], s6 = 3803 * t[3];
    int b7 = t[0] - t[2] + t[3];
    s0 += s3 + s5;
    s1 -= s4 + s6;
    s3 = s2;
    s2 = 3344 * b7;
    t[0] = round2(s0 + s3, 12);
    t[1] = round2(s1 + s3, 12);
    t[2] = round2(s2, 12);
    t[3] = round2(s0 + s1 - s3, 12);
    return;
  }
  int n0 = 1 << n;
  int copy[16];
  for (int i = 0; i < n0; i++) copy[i] = t[i];
  for (int i = 0; i < n0; i++) t[i] = copy[(i & 1) ? i - 1 : n0 - i - 1];
  if (n == 3) {
    for (int i = 0; i < 4; i++) butterfly(t, 2 * i, 2 * i + 1, 60 - 16 * i, 1);
    for (int i = 0; i < 4; i++) hadamard(t, i, 4 + i, 0);
    for (int i = 0; i < 2; i++) butterfly(t, 4 + 3 * i, 5 + i, 48 - 32 * i, 1);
    for (int i = 0; i < 2; i++)
      for (int j = 0; j < 2; j++) hadamard(t, 4 * j + i, 2 + 4 * j + i, 0);
    for (int i = 0; i < 2; i++) butterfly(t, 2 + 4 * i, 3 + 4 * i, 32, 1);
  } else {
    for (int i = 0; i < 8; i++) butterfly(t, 2 * i, 2 * i + 1, 62 - 8 * i, 1);
    for (int i = 0; i < 8; i++) hadamard(t, i, 8 + i, 0);
    for (int i = 0; i < 2; i++) {
      butterfly(t, 8 + 2 * i, 9 + 2 * i, 56 - 32 * i, 1);
      butterfly(t, 13 + 2 * i, 12 + 2 * i, 8 + 32 * i, 1);
    }
    for (int i = 0; i < 4; i++)
      for (int j = 0; j < 2; j++) hadamard(t, 8 * j + i, 4 + 8 * j + i, 0);
    for (int i = 0; i < 2; i++)
      for (int j = 0; j < 2; j++) butterfly(t, 4 + 8 * j + 3 * i, 5 + 8 * j + i, 48 - 32 * i, 1);
    for (int i = 0; i < 2; i++)
      for (int j = 0; j < 4; j++) hadamard(t, 4 * j + i, 2 + 4 * j + i, 0);
    for (int i = 0; i < 4; i++) butterfly(t, 2 + 4 * i, 3 + 4 * i, 32, 1);
  }
  for (int i = 0; i < n0; i++) copy[i] = t[i];
  for (int i = 0; i < n0; i++) {
    int a = (i >> 3) & 1, b = ((i >> 2) ^ (i >> 3)) & 1, c = ((i >> 1) ^ (i >> 2)) & 1, d = (i ^ (i >> 1)) & 1;
    int from = ((d << 3) | (c << 2) | (b << 1) | a) >> (4 - n);
    t[i] = (i & 1) ? -copy[from] : copy[from];
  }
}

/** The inverse identity transforms of section 7.13.2.15, for 4 to 32 points (n = 2..5). */
static void inverse_identity(int *t, int n) {
  for (int i = 0; i < (1 << n); i++) t[i] = n == 2 ? round2(t[i] * 5793, 12) : n == 3 ? t[i] * 2 : n == 4 ? round2(t[i] * 11586, 12) : t[i] * 4;
}

/**
 * The 2D inverse transform of section 7.13.3, and the reconstruction of
 * section 7.12.3: Dequant is in raster order, the result is added to the
 * prediction already in the picture. Rows from `rows` on are all zero, and
 * stay zero through the row pass. Type IDTX is the identity both ways.
 */
static NOINLINE void inverse_add(const int *dequant, int t, int type, int rows, unsigned char *pixels, int stride) {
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
    if (type == IDTX) inverse_identity(line, log2n);
    else if (type & 2) inverse_adst(line, log2n);
    else inverse_dct(line, log2n); // rowClampRange = BitDepth + 8
    for (int j = 0; j < n; j++) residual[i * n + j] = clip3(-32768, 32767, round2(line[j], row_shift)); // colClampRange 16
  }
  for (int j = 0; j < n; j++) {
    for (int i = 0; i < n; i++) line[i] = residual[i * n + j];
    if (type == IDTX) inverse_identity(line, log2n);
    else if (type & 1) inverse_adst(line, log2n);
    else inverse_dct(line, log2n);
    for (int i = 0; i < n; i++) {
      unsigned char *p = pixels + i * stride + j;
      *p = (unsigned char)clip3(0, 255, *p + round2(line[i], 4));
    }
  }
}

/**
 * The forward transforms, scaled so that the inverse above brings them back:
 * AV1 coefficients times their quantizer step are 8 times those of an
 * orthonormal 2D transform for every size (at 32x32 a half of that is
 * stored, which the decoder's dqDenom of 2 stands for). BASIS[kind][t][x][k]
 * is function k at sample x, of the DCT (kind 0) or the ADST (kind 1). The
 * DCT comes from the cosine table. The ADST is taken from the inverse
 * transform itself, run on one coefficient at a time, so that it is the
 * transform the decoder undoes whatever its order and signs.
 */
static float BASIS[2][4][32 * 32];

static SMALL void basis_start(void) {
  for (int t = 0; t < 4; t++) {
    int n = 4 << t;
    float ac = t == 0 ? 0.70710678f : t == 1 ? 0.5f : t == 2 ? 0.35355339f : 0.25f; // sqrt(2 / n)
    for (int x = 0; x < n; x++)
      for (int k = 0; k < n; k++) BASIS[0][t][x * n + k] = (float)cos128((16 >> t) * (2 * x + 1) * k) / 4096.0f * (k ? ac : ac * 0.70710678f);
    if (t == 3) break;
    for (int k = 0; k < n; k++) {
      int line[16];
      for (int x = 0; x < n; x++) line[x] = x == k ? 4096 : 0;
      inverse_adst(line, t + 2);
      float norm = 0;
      for (int x = 0; x < n; x++) norm += (float)(line[x] * line[x]);
      norm = __builtin_sqrtf(norm);
      for (int x = 0; x < n; x++) BASIS[1][t][x * n + k] = (float)line[x] / norm;
    }
  }
}

/** The first half of a forward transform, along the rows: kind 0 is the DCT, 1 the ADST. */
static NOINLINE void forward_rows(int t, int kind, const int *residual, float *out) {
  int n = 4 << t;
  const float *basis = BASIS[kind][t];
  // out[i][k] = sum over x of basis[x][k] * residual[i][x].
  for (int i = 0; i < n; i++) {
    float *row = out + i * n;
    for (int k = 0; k < n; k++) row[k] = 0;
    for (int x = 0; x < n; x++) {
      float v = (float)residual[i * n + x];
      const float *b = basis + x * n;
      for (int k = 0; k < n; k++) row[k] += b[k] * v;
    }
  }
}

/** The second half, down the columns of what forward_rows left. */
static NOINLINE void forward_columns(int t, int kind, const float *rows, float *out) {
  int n = 4 << t;
  const float *basis = BASIS[kind][t];
  // out[k][j] = 8 * sum over y of basis[y][k] * rows[y][j].
  for (int k = 0; k < n; k++) {
    float *row = out + k * n;
    for (int j = 0; j < n; j++) row[j] = 0;
    for (int y = 0; y < n; y++) {
      float b = 8.0f * basis[y * n + k];
      const float *from = rows + y * n;
      for (int j = 0; j < n; j++) row[j] += b * from[j];
    }
  }
}

// ---------------------------------------------------------------- the frame

/** How one block is predicted and transformed. */
typedef struct {
  signed char y, y_delta;   // intra_frame_y_mode 0..12 and AngleDeltaY -3..3
  signed char uv, uv_delta; // uv_mode 0..13 (13 is CfL) and AngleDeltaUV
  signed char alpha_u, alpha_v; // CflAlphaU and CflAlphaV, -16..16
  signed char tx;               // the type of the luma transform
  unsigned char palette;        // PaletteSizeY: 0, or 2..8 colours
  unsigned char colors[8];      // palette_colors_y, ascending
  signed char ibc;              // use_intrabc: a copy of the part of the tile already coded, by the vector mv
  short mv[2];                  // row and column, in whole luma samples
} Mode;

#define CFL 13
static inline int directional(int mode) { return mode >= 1 && mode <= 8; }
/** Mode_To_Txfm of the specification: the transform type that a chroma block takes from its mode. */
static const unsigned char MODE_TX[14] = {0, 1, 2, 0, 3, 1, 2, 2, 1, 3, 1, 2, 3, 0};
/** Intra_Mode_Context of section 8.3.2. */
static const unsigned char MODE_CONTEXT[13] = {0, 1, 2, 3, 4, 4, 4, 4, 3, 0, 1, 2, 0};

/** What the search keeps for one 32x32 area: cells are 8x8, numbered in Z order, so a block's cells are consecutive. */
typedef struct {
  int luma[1024], chroma[2][1024]; // quantized coefficients, each block's in raster order at its first cell
  int eob[3][16];
  Mode mode[16];
  unsigned char size[16]; // of the block that starts at the cell: 1, 2 or 3 for 8, 16 or 32
  unsigned char map[1024]; // the colour indices of a block with a palette, like the levels
  int ss;                  // f->ss, for the size of a cell's chroma
} Area;

typedef struct {
  int width, height;        // the picture
  int mi_cols, mi_rows;     // in 4x4 units, always even
  int planes;               // 3, or 1 for a picture of grey levels only (the alpha of an image)
  int ss;                   // chroma: 1 at half size both ways (4:2:0, profile 0), 0 at full size (4:4:4, profile 1)
  int band;                 // the row of tiles being coded, or -1 for the whole picture
  int y0, y1;               // the luma rows held: those of the band, padded to whole superblocks
  int stride[3], rows[3];   // planes, padded to whole 64x64 superblocks
  unsigned char *source[3]; // what is coded
  unsigned char *recon[3];  // what the decoder will show
  int qindex, dc_q, ac_q;
  float lambda;     // against squared errors, for the block being searched: base_lambda / its weight
  float lambda_sad; // against sums of absolute differences, in the quick comparison of modes
  float base_lambda;
  int mean_log;     // the mean of cell_log over the whole picture, from the page; -1: no weights
  int *cell_log;    // per 16x16 cell of the band: log2 of the variance of its 8x8 blocks, see weigh( )
  // Contexts, in 4-sample units of each plane, for the whole width; above
  // ones are cleared per tile, left ones per superblock row.
  unsigned char *above_level[3], *above_dc[3];
  unsigned char left_level[3][16], left_dc[3][16];
  unsigned char *skips, *sizes, *ymodes; // per 8x8 cell of the padded picture
  unsigned char *palette_sizes, *palette_colors; // PaletteSizes and PaletteColors of luma per cell (8 colours each)
  unsigned char *ibc;                                  // per cell: IsInters, which in an intra frame are the copies
  int *mvs;                                            // per cell: their vectors, row << 16 | column, in luma samples
  int *hash_head, *hash_next; // the 8x8 windows of the tile that may be copied, by a hash of their luma
  int cells;                             // cells in a row of those
  // BlockDecoded of section 5.11.3 for the superblock, per 8x8 cell, from -1 to 8 both ways.
  unsigned char decoded[10][10];
  int tile_cols_log2, tile_rows_log2, tile_cols, tile_rows;
  int col_starts[65], row_starts[65];
  int mi_row_start, mi_row_end, mi_col_start, mi_col_end;
  unsigned char *strip; // RGBA rows on their way in
  unsigned char *out;
  int out_size, out_start;
  int tools;     // SCREEN, INTRABC: chosen for the whole picture by the page (layout.ts)
  int counts[11]; // for tests: blocks by kind
  Cdfs cdfs;
  Area area;
} Frame;

#define STRIP 32 // rows handed over at a time

// Tools for screen content, for the whole picture: allow_screen_content_tools (palettes) and the identity
// transform; allow_intrabc (copies of blocks from the part of the tile already coded).
#define SCREEN 1
#define INTRABC 2
// Not a tool: the chroma at full size (4:4:4, profile 1) instead of half size both ways.
#define FULL_CHROMA 4

static int inside(const Frame *f, int r, int c) {
  return c >= f->mi_col_start && c < f->mi_col_end && r >= f->mi_row_start && r < f->mi_row_end;
}

/** The Z-order number of the 8x8 cell at mi position (r, c) inside its 32x32 area. */
static inline int cell_of(int r, int c) {
  int x = (c >> 1) & 3, y = (r >> 1) & 3;
  return (x & 1) | ((y & 1) << 1) | ((x & 2) << 1) | ((y & 2) << 2);
}

// ---------------------------------------------------------------- prediction (section 7.11.2)

/** The edge of a block: samples -1 to 2n - 1 above it and to its left, valid from index -1. */
typedef struct {
  unsigned char above_store[68], left_store[68];
  unsigned char *above, *left;
  int have_left, have_above;
} Edge;

/**
 * AboveRow and LeftCol of section 7.11.2 for the block of n samples at
 * (x, y) of a plane, for the block at mi position (r, c) of 8 << (bsl - 1)
 * luma samples. A block may reach past the coded area, and its edge past
 * what is decoded: the last sample that exists is repeated.
 */
static SMALL void edge_of(const Frame *f, int plane, int r, int c, int bsl, Edge *e) {
  int sh = plane ? f->ss : 0, n = (8 << (bsl - 1)) >> sh, n8 = 1 << (bsl - 1);
  int x = (c * 4) >> sh, y = (r * 4) >> sh;
  int stride = f->stride[plane];
  const unsigned char *p = f->recon[plane] + y * stride + x;
  int last_x = ((f->mi_cols * 4) >> sh) - 1 - x, last_y = ((f->mi_rows * 4) >> sh) - 1 - y;
  int cy = (r >> 1) & 7, cx = (c >> 1) & 7;
  int have_left = inside(f, r, c - 1), have_above = inside(f, r - 1, c);
  int above_right = f->decoded[cy][cx + n8 + 1], below_left = f->decoded[cy + n8 + 1][cx];
  unsigned char *above = e->above = e->above_store + 4, *left = e->left = e->left_store + 4;
  e->have_left = have_left;
  e->have_above = have_above;
  if (have_above) {
    int limit = imin(last_x, (above_right ? 2 * n : n) - 1);
    for (int i = 0; i < 2 * n; i++) above[i] = p[imin(limit, i) - stride];
  } else {
    for (int i = 0; i < 2 * n; i++) above[i] = have_left ? p[-1] : 127;
  }
  if (have_left) {
    int limit = imin(last_y, (below_left ? 2 * n : n) - 1);
    for (int i = 0; i < 2 * n; i++) left[i] = p[imin(limit, i) * stride - 1];
  } else {
    for (int i = 0; i < 2 * n; i++) left[i] = have_above ? p[-stride] : 129;
  }
  above[-1] = left[-1] = have_above && have_left ? p[-stride - 1] : have_above ? p[-stride] : have_left ? p[-1] : 128;
}

static const uint8_t *const SMOOTH[4] = {Sm_Weights_Tx_4x4, Sm_Weights_Tx_8x8, Sm_Weights_Tx_16x16, Sm_Weights_Tx_32x32};

/**
 * One intra mode into n x n samples at `to` (n = 4 << t): DC (7.11.2.5),
 * the directional modes at Mode_To_Angle + 3 * delta degrees (7.11.2.4,
 * without the edge filter and upsampling, which the sequence header
 * switches off), the smooth modes (7.11.2.6) and Paeth (7.11.2.2).
 */
static NOINLINE void predict(unsigned char *to, int stride, int t, int mode, int delta, const Edge *e) {
  int log2n = t + 2, n = 1 << log2n;
  const unsigned char *above = e->above, *left = e->left;
  if (mode == 0) {
    int sum = 0, value;
    if (e->have_above)
      for (int k = 0; k < n; k++) sum += above[k];
    if (e->have_left)
      for (int k = 0; k < n; k++) sum += left[k];
    if (e->have_left && e->have_above) value = (sum + n) / (2 * n);
    else if (e->have_left || e->have_above) value = (sum + (n >> 1)) >> log2n;
    else value = 128;
    for (int i = 0; i < n; i++) memset(to + i * stride, value, (size_t)n);
  } else if (mode <= 8) {
    int angle = Mode_To_Angle[mode] + 3 * delta;
    if (angle == 90) {
      for (int i = 0; i < n; i++) memcpy(to + i * stride, above, (size_t)n);
    } else if (angle == 180) {
      for (int i = 0; i < n; i++) memset(to + i * stride, left[i], (size_t)n);
    } else if (angle < 90) {
      // Each row is a stretch of the edge above, shifted by a fraction of a sample.
      int dx = Dr_Intra_Derivative[angle], last = 2 * n - 1;
      for (int i = 0; i < n; i++) {
        int at = (i + 1) * dx, shift = (at >> 1) & 31, keep = 32 - shift;
        const unsigned char *from = above + (at >> 6);
        unsigned char *row = to + i * stride;
        int run = clip3(0, n, last - (at >> 6));
        for (int j = 0; j < run; j++) row[j] = (unsigned char)((from[j] * keep + from[j + 1] * shift + 16) >> 5);
        for (int j = run; j < n; j++) row[j] = above[last];
      }
    } else if (angle < 180) {
      // The right part of a row comes from above, the rest from the left edge.
      int dx = Dr_Intra_Derivative[180 - angle], dy = Dr_Intra_Derivative[angle - 90];
      for (int i = 0; i < n; i++) {
        int back = -(i + 1) * dx, shift = (back >> 1) & 31, keep = 32 - shift;
        const unsigned char *from = above + (back >> 6);
        unsigned char *row = to + i * stride;
        int start = imin(n, imax(0, -1 - (back >> 6)));
        for (int j = 0; j < start; j++) {
          int at = (i << 6) - (j + 1) * dy, base = at >> 6, part = (at >> 1) & 31;
          row[j] = (unsigned char)((left[base] * (32 - part) + left[base + 1] * part + 16) >> 5);
        }
        for (int j = start; j < n; j++) row[j] = (unsigned char)((from[j] * keep + from[j + 1] * shift + 16) >> 5);
      }
    } else {
      // Each column is a stretch of the left edge.
      int dy = Dr_Intra_Derivative[270 - angle];
      unsigned char column[32];
      for (int j = 0; j < n; j++) {
        int at = (j + 1) * dy, shift = (at >> 1) & 31, keep = 32 - shift;
        const unsigned char *from = left + (at >> 6);
        for (int i = 0; i < n; i++) column[i] = (unsigned char)((from[i] * keep + from[i + 1] * shift + 16) >> 5);
        for (int i = 0; i < n; i++) to[i * stride + j] = column[i];
      }
    }
  } else if (mode <= 11) {
    const uint8_t *w = SMOOTH[t];
    int right = above[n - 1], bottom = left[n - 1];
    for (int i = 0; i < n; i++) {
      unsigned char *row = to + i * stride;
      int wi = w[i], edge = left[i], rest = (256 - wi) * bottom;
      if (mode == 9)
        for (int j = 0; j < n; j++) row[j] = (unsigned char)((wi * above[j] + rest + w[j] * edge + (256 - w[j]) * right + 256) >> 9);
      else if (mode == 10)
        for (int j = 0; j < n; j++) row[j] = (unsigned char)((wi * above[j] + rest + 128) >> 8);
      else
        for (int j = 0; j < n; j++) row[j] = (unsigned char)((w[j] * edge + (256 - w[j]) * right + 128) >> 8);
    }
  } else {
    int corner = above[-1];
    for (int i = 0; i < n; i++) {
      unsigned char *row = to + i * stride;
      int edge = left[i];
      for (int j = 0; j < n; j++) {
        int base = above[j] + edge - corner;
        int by_left = iabs(base - edge), by_top = iabs(base - above[j]), by_corner = iabs(base - corner);
        row[j] = (unsigned char)(by_left <= by_top && by_left <= by_corner ? edge : by_top <= by_corner ? above[j] : corner);
      }
    }
  }
}

/**
 * The luma of a block as chroma from luma takes it (section 7.11.5): the
 * sum of each 2x2 group (in 4:4:4 each sample) with three fractional bits,
 * less its average over the block. For the chroma block of n = 4 << t
 * samples at (x, y).
 */
static SMALL void cfl_luma(const Frame *f, int x, int y, int t, short *ac) {
  int n = 4 << t, stride = f->stride[0], sum = 0, ss = f->ss;
  const unsigned char *luma = f->recon[0] + (y << ss) * stride + (x << ss);
  for (int i = 0; i < n; i++, luma += stride << ss)
    for (int j = 0; j < n; j++) {
      // 4:4:4: each sample << 3.
      int v = ss ? (luma[2 * j] + luma[2 * j + 1] + luma[2 * j + stride] + luma[2 * j + stride + 1]) << 1 : luma[j] << 3;
      ac[i * n + j] = (short)v;
      sum += v;
    }
  int average = round2(sum, 2 * (t + 2));
  for (int i = 0; i < n * n; i++) ac[i] = (short)(ac[i] - average);
}

/** Chroma from luma over a DC prediction already at `to`. */
static SMALL void cfl_apply(unsigned char *to, int stride, int n, const short *ac, int alpha) {
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) {
      int scaled = alpha * ac[i * n + j];
      scaled = scaled < 0 ? -((32 - scaled) >> 6) : (scaled + 32) >> 6; // Round2Signed
      to[i * stride + j] = (unsigned char)clip3(0, 255, to[i * stride + j] + scaled);
    }
}

// ---------------------------------------------------------------- coefficients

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

/** The end of a block, of section 5.11.39: eob_pt, eob_extra and the bits after it. */
static NOINLINE void write_eob(Coder *ec, Cdfs *cdfs, int t, int type, int eob) {
  int eob_pt = eob < 3 ? eob : floor_log2((unsigned)(eob - 1)) + 2;
  code(ec, t == 0 ? cdfs->eob16[type][0] : t == 1 ? cdfs->eob64[type][0] : t == 2 ? cdfs->eob256[type][0] : cdfs->eob1024[type], 5 + 2 * t, eob_pt - 1);
  if (eob_pt >= 3) {
    int rest = eob - ((1 << (eob_pt - 2)) + 1);
    int shift = eob_pt - 3;
    code(ec, cdfs->eob_extra[t][type][eob_pt - 3], 2, (rest >> shift) & 1);
    if (shift) literal(ec, (unsigned)rest & ((1u << shift) - 1), shift);
  }
}

/** Its price: a dry coder leaves the probabilities as they are, so the cast does not change them. */
static int eob_price(const Cdfs *cdfs, int t, int type, int eob) {
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 2;
  write_eob(&dry, (Cdfs *)cdfs, t, type, eob);
  return (int)dry.bits;
}

/**
 * Quantize one transform block for the least error + lambda * bits. Every
 * coefficient starts at the nearest level. Then one pass from the last
 * coefficient to the first, the order in which the decoder reads them, so
 * the contexts of a coefficient are already settled when its turn comes:
 * each may go down by one level, to zero too. Then the end of the block is
 * chosen among all places, with the price of coding it.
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
  // While at it, where the block ends: J of an end after c is (the levels before c coded) + (c as the last one) +
  // (the end) + (the error of dropping those after c). The first part is all the levels coded but the last, less those
  // from c on: that total is the same for every end, so the least of the rest says which end.
  float coded = 0, dropped = 0, least = 0;
  int end = 0;
  for (int c = last; c >= 0; c--) {
    int pos = scan[c];
    int level = quant[pos];
    int row = pos >> log2n, col = pos & (n - 1);
    int step = pos ? f->ac_q : f->dc_q;
    float a = target[pos] < 0 ? -target[pos] : target[pos];
    const uint16_t *base = c < last ? cdfs->base[t][type][base_ctx(levels, t, row, col)] : cdfs->base_eob[t][type][eob_ctx(t, c)];
    const uint16_t *more = level > 2 ? cdfs->br[t][type][br_ctx(levels, t, row, col)] : 0;
    float best = 0, error = 0;
    int kept = 0, tail = 0;
    for (int l = level; l >= imax(level - 1, c < last ? 0 : 1); l--) {
      // The error of a level in the picture: the transform is 8 times an orthonormal one.
      int back = half ? imin(((l * step) >> 1) << 1, 65534) : imin(l * step, 32767);
      float e = (a - (float)back) * 0.125f;
      int bits = l ? 256 + (l > 2 ? tail_price(more, l) : 0) : 0; // the sign, and the part above 2
      float cost = e * e + lambda * (float)(bits + price(base, c < last ? imin(l, 3) : imin(l, 3) - 1));
      if (l == level || cost < best) best = cost, kept = l, error = e * e, tail = bits;
    }
    if (c < last) coded += best;
    if (kept) {
      float as_last = error + lambda * (float)(price(cdfs->base_eob[t][type][eob_ctx(t, c)], imin(kept, 3) - 1) + tail + eob_price(cdfs, t, type, c + 1));
      float j = as_last + dropped - coded;
      if (!end || j < least) least = j, end = c + 1;
    }
    dropped += a * a * (1.0f / 64.0f);
    levels[pos] = (unsigned char)imin(kept, 15);
    quant[pos] = kept;
  }
  // No level at all, if that is cheaper.
  if (end && dropped < least + coded) end = 0;
  for (int c = end; c <= last; c++) quant[scan[c]] = 0;
  int eob = end;
  for (int c = 0; c < eob; c++)
    if (target[scan[c]] < 0) quant[scan[c]] = -quant[scan[c]];
  return eob;
}

/** Section 7.12.3: the levels of a transform block, dequantized, inverse transformed and added to the prediction at `rec`. */
static SMALL NOINLINE void reconstruct(const Frame *f, int t, int type, const int *quant, unsigned char *rec, int stride) {
  int count = 16 << (2 * t);
  int dequant[1024];
  int rows = 0;
  for (int i = 0; i < count; i++) {
    int dq = quant[i] * (i ? f->ac_q : f->dc_q);
    int magnitude = (iabs(dq) & 0xFFFFFF) >> (t == 3);
    dequant[i] = clip3(-(1 << 15), (1 << 15) - 1, dq < 0 ? -magnitude : magnitude);
    if (dequant[i]) rows = (i >> (t + 2)) + 1;
  }
  inverse_add(dequant, t, type, rows, rec, stride);
}

/**
 * coeffs( ) of section 5.11.39 for one transform block, as large as its
 * block. A coder with dry = 2 only prices it: the contexts that the next
 * blocks read stay as they are.
 */
static NOINLINE void write_coeffs(Frame *f, Coder *ec, int plane, int t, int x4, int y4, const int *quant, int eob, const Mode *mode) {
  Cdfs *cdfs = &f->cdfs;
  int log2n = t + 2, n = 1 << log2n, w4 = n >> 2;
  int type = plane > 0;
  int sh = plane ? f->ss : 0, max_x4 = f->mi_cols >> sh, max_y4 = f->mi_rows >> sh;
  int ly4 = y4 & (15 >> sh); // within the superblock row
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
    // transform_type: with reduced_tx_set the set is TX_SET_INTRA_2 up to 16x16, whose symbols 1 to 4 are
    // DCT_DCT, ADST_ADST, ADST_DCT, DCT_ADST (Tx_Type_Intra_Inv_Set2); 32x32 is always DCT_DCT. A chroma
    // block takes its type from its mode.
    // A block that copies is inter: its set is TX_SET_INTER_3 up to 32x32, IDTX (symbol 0) or DCT_DCT, and
    // its chroma takes the type of the luma.
    if (!plane && mode->ibc) code(ec, cdfs->inter_tx[t], 2, mode->tx != IDTX);
    else if (!plane && t < 3) code(ec, cdfs->tx_type[t][mode->y], 5, INTRA_TX_SYMBOL[mode->tx]);
    write_eob(ec, cdfs, t, type, eob);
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
  if (ec->dry == 2) return;
  for (int i = 0; i < w4; i++) {
    f->above_level[plane][x4 + i] = (unsigned char)cul;
    f->above_dc[plane][x4 + i] = (unsigned char)dc_category;
    f->left_level[plane][ly4 + i] = (unsigned char)cul;
    f->left_dc[plane][ly4 + i] = (unsigned char)dc_category;
  }
}

/** intra_frame_y_mode and intra_angle_info_y( ) of section 5.11.7 for the block at mi position (r, c). */
static SMALL void write_y_mode(Frame *f, Coder *ec, int r, int c, const Mode *m) {
  int cell = (r >> 1) * f->cells + (c >> 1);
  int above = MODE_CONTEXT[inside(f, r - 1, c) ? f->ymodes[cell - f->cells] : 0];
  int left = MODE_CONTEXT[inside(f, r, c - 1) ? f->ymodes[cell - 1] : 0];
  code(ec, f->cdfs.y_mode[above][left], 13, m->y);
  if (directional(m->y)) code(ec, f->cdfs.angle[m->y - 1], 7, m->y_delta + 3);
}

/** uv_mode (every block here is one that allows CfL), read_cfl_alphas( ) and intra_angle_info_uv( ). */
static SMALL void write_uv_mode(Frame *f, Coder *ec, const Mode *m) {
  code(ec, f->cdfs.uv_mode[m->y], 14, m->uv);
  if (m->uv == CFL) {
    // CFL_SIGN_ZERO, CFL_SIGN_NEG, CFL_SIGN_POS
    int u = m->alpha_u < 0 ? 1 : m->alpha_u > 0 ? 2 : 0, v = m->alpha_v < 0 ? 1 : m->alpha_v > 0 ? 2 : 0;
    code(ec, f->cdfs.cfl_sign, 8, u * 3 + v - 1);
    if (u) code(ec, f->cdfs.cfl_alpha[(u - 1) * 3 + v], 16, iabs(m->alpha_u) - 1);
    if (v) code(ec, f->cdfs.cfl_alpha[(v - 1) * 3 + u], 16, iabs(m->alpha_v) - 1);
  }
  if (directional(m->uv)) code(ec, f->cdfs.angle[m->uv - 1], 7, m->uv_delta + 3);
}

// ---------------------------------------------------------------- palettes (sections 5.11.46, 5.11.49, 5.11.50)

static int ceil_log2(int x) { return x < 2 ? 0 : floor_log2((unsigned)(x - 1)) + 1; }
static int bits_for(int x) { return x ? floor_log2((unsigned)x) + 1 : 0; }

/** get_palette_cache( ): the colours of the palettes above (inside the superblock) and to the left, ascending, each once. */
static int palette_cache(const Frame *f, int r, int c, unsigned char *cache) {
  int cell = (r >> 1) * f->cells + (c >> 1);
  int above_n = r & 15 ? f->palette_sizes[cell - f->cells] : 0; // (MiRow * MI_SIZE) % 64
  int left_n = inside(f, r, c - 1) ? f->palette_sizes[cell - 1] : 0;
  const unsigned char *above = f->palette_colors + (cell - f->cells) * 8, *left = f->palette_colors + (cell - 1) * 8;
  int a = 0, l = 0, n = 0;
  while (a < above_n || l < left_n) {
    int v;
    if (a < above_n && (l >= left_n || above[a] <= left[l])) {
      v = above[a++];
      if (l < left_n && left[l] == v) l++;
    } else {
      v = left[l++];
    }
    if (!n || cache[n - 1] != v) cache[n++] = (unsigned char)v;
  }
  return n;
}

/**
 * The colours of a palette: a flag for each colour of the cache while some
 * are missing, then the others in ascending order, the first whole and the
 * rest as differences less one.
 */
static SMALL NOINLINE void write_palette_colors(Frame *f, Coder *ec, int r, int c, const Mode *m) {
  int n = m->palette;
  unsigned char cache[16], rest[8];
  int used[8] = {0}, cached = palette_cache(f, r, c, cache), idx = 0, count = 0;
  for (int i = 0; i < cached && idx < n; i++) {
    int take = 0;
    for (int j = 0; j < n && !take; j++)
      if (!used[j] && m->colors[j] == cache[i]) used[j] = take = 1;
    literal(ec, (unsigned)take, 1); // use_palette_color_cache_y
    idx += take;
  }
  for (int j = 0; j < n; j++)
    if (!used[j]) rest[count++] = m->colors[j];
  if (!count) return;
  literal(ec, rest[0], 8);
  if (count < 2) return;
  int most = 0;
  for (int j = 1; j < count; j++) most = imax(most, rest[j] - rest[j - 1] - 1);
  int extra = clip3(0, 3, bits_for(most) - 5), bits = 5 + extra;
  literal(ec, (unsigned)extra, 2); // palette_num_extra_bits_y
  for (int j = 1; j < count; j++) {
    literal(ec, (unsigned)(rest[j] - rest[j - 1] - 1), bits); // palette_delta_y
    bits = imin(bits, ceil_log2(256 - rest[j] - 1));
  }
}

/** get_palette_color_context( ): the order of the colours by how much the neighbours use them, and the context. */
static int color_context(const unsigned char *map, int w, int r, int c, int n, int *order) {
  int scores[8] = {0};
  for (int i = 0; i < 8; i++) order[i] = i;
  if (c > 0) scores[map[r * w + c - 1]] += 2;
  if (r > 0 && c > 0) scores[map[(r - 1) * w + c - 1]] += 1;
  if (r > 0) scores[map[(r - 1) * w + c]] += 2;
  for (int i = 0; i < 3; i++) {
    int best = i;
    for (int j = i + 1; j < n; j++)
      if (scores[j] > scores[best]) best = j;
    int score = scores[best], color = order[best];
    for (int k = best; k > i; k--) scores[k] = scores[k - 1], order[k] = order[k - 1];
    scores[i] = score, order[i] = color;
  }
  return Palette_Color_Context[scores[0] * Palette_Color_Hash_Multipliers[0] + scores[1] * Palette_Color_Hash_Multipliers[1] +
                               scores[2] * Palette_Color_Hash_Multipliers[2]];
}

/** palette_tokens( ) of luma: the first index as NS(n), the others along the anti-diagonals, by rank. */
static SMALL NOINLINE void write_palette_map(Frame *f, Coder *ec, int n, const unsigned char *map, int w) {
  int bits = floor_log2((unsigned)n) + 1, m = (1 << bits) - n, v = map[0];
  if (v < m) {
    literal(ec, (unsigned)v, bits - 1);
  } else {
    literal(ec, (unsigned)(v + m) >> 1, bits - 1);
    literal(ec, (unsigned)(v + m) & 1, 1);
  }
  uint16_t (*cdfs)[9] = f->cdfs.palette_color[n - 2];
  for (int i = 1; i < 2 * w - 1; i++)
    for (int j = imin(i, w - 1); j >= imax(0, i - w + 1); j--) {
      int order[8], ctx = color_context(map, w, i - j, j, n, order), s = 0;
      while (order[s] != map[(i - j) * w + j]) s++;
      code(ec, cdfs[ctx], n, s);
    }
}

/** The palette part of palette_mode_info( ) for luma: only for a DC block. */
static SMALL void write_palette_y(Frame *f, Coder *ec, int r, int c, int bsl, const Mode *m) {
  if (m->y) return;
  int cell = (r >> 1) * f->cells + (c >> 1);
  int ctx = (inside(f, r - 1, c) && f->palette_sizes[cell - f->cells]) + (inside(f, r, c - 1) && f->palette_sizes[cell - 1]);
  code(ec, f->cdfs.palette_y[2 * bsl - 2][ctx], 2, m->palette != 0); // bsizeCtx
  if (!m->palette) return;
  code(ec, f->cdfs.palette_size[2 * bsl - 2], 7, m->palette - 2);
  write_palette_colors(f, ec, r, c, m);
}

/**
 * has_palette_uv of a DC chroma block: always 0. A palette for the chroma
 * gave less than one per cent on screenshots, for 1.4 KB more of the module.
 */
static void write_palette_uv(Frame *f, Coder *ec, const Mode *m) {
  if (!m->uv) code(ec, f->cdfs.palette_uv[m->palette != 0], 2, 0);
}

/**
 * Up to k colours for the values of a histogram: Lloyd's algorithm in one
 * dimension, started from the quantiles. Returns how many distinct colours
 * there are, ascending.
 */
static SMALL int palette_of(const int *hist, int pixels, int k, unsigned char *colors) {
  int center[8], n = 0, seen = 0;
  for (int v = 0, i = 0; v < 256 && i < k; v++) {
    seen += hist[v];
    while (i < k && seen * k > (2 * i + 1) * pixels / 2) center[i++] = v;
  }
  for (int round = 0; round < 8; round++) {
    int sum[8] = {0}, weight[8] = {0}, j = 0;
    for (int v = 0; v < 256; v++) {
      if (!hist[v]) continue;
      while (j + 1 < k && 2 * v > center[j] + center[j + 1]) j++;
      while (j > 0 && 2 * v <= center[j - 1] + center[j]) j--;
      sum[j] += hist[v] * v, weight[j] += hist[v];
    }
    int moved = 0;
    for (int i = 0; i < k; i++)
      if (weight[i]) {
        int to = (2 * sum[i] + weight[i]) / (2 * weight[i]);
        moved |= to != center[i];
        center[i] = to;
      }
    if (!moved) break;
  }
  for (int i = 0; i < k; i++)
    if (!n || center[i] != colors[n - 1]) colors[n++] = (unsigned char)center[i];
  return n;
}

// ---------------------------------------------------------------- intra block copy (sections 5.11.26, 7.10.2, 7.11.3)

/** The stack of candidate vectors of find_mv_stack( ), in an intra frame: only blocks that copy count. */
typedef struct {
  int count, weight[8], mv[8]; // row << 16 | column, in luma samples
} MvStack;

/** add_ref_mv_candidate( ) and the search stack process for the cell at mi position (r, c). */
static void add_candidate(const Frame *f, MvStack *s, int r, int c, int weight) {
  int cell = (r >> 1) * f->cells + (c >> 1);
  if (!f->ibc[cell]) return;
  int mv = f->mvs[cell], i = 0; // whole samples, which lower_mv_precision( ) leaves as they are
  while (i < s->count && s->mv[i] != mv) i++;
  if (i < s->count) s->weight[i] += weight;
  else if (s->count < 8) s->mv[s->count] = mv, s->weight[s->count++] = weight;
}

/** The scan row process (across = 1) or the scan col process, deltaRow or deltaCol = delta. */
static void scan_line(const Frame *f, MvStack *s, int r, int c, int n4, int delta, int across) {
  int along = 0, end = imin(n4, across ? f->mi_cols - c : f->mi_rows - r);
  if (delta < -1) {
    // deltaRow += MiRow & 1 and deltaCol = 1 - (MiCol & 1), or the other way: MiRow and MiCol are even here.
    along = 1;
  }
  for (int i = 0; i < end;) {
    int rr = across ? r + delta : r + along + i, cc = across ? c + along + i : c + delta;
    if (!inside(f, rr, cc)) break;
    int len = imin(n4, 1 << f->sizes[(rr >> 1) * f->cells + (cc >> 1)]);
    if (delta < -1) len = imax(2, len);
    add_candidate(f, s, rr, cc, 2 * len);
    i += len;
  }
}

/** The scan point process: only a place already decoded counts. */
static void scan_point(const Frame *f, MvStack *s, int r, int c, int dr, int dc) {
  int rr = r + dr, cc = c + dc;
  int y = (rr >> 1) - ((r >> 1) & ~7), x = (cc >> 1) - ((c >> 1) & ~7); // the cell within the superblock, from -1
  if (inside(f, rr, cc) && y >= -1 && y <= 8 && x >= -1 && x <= 8 && f->decoded[y + 1][x + 1]) add_candidate(f, s, rr, cc, 4);
}

/**
 * The sorting process: stable, by weight, between start and end. As
 * insertions, which give the same order as its exchanges of neighbours
 * (and which the compiler does not turn into 64-bit moves).
 */
static void sort_stack(MvStack *s, int start, int end) {
  for (int i = start + 1; i < end; i++) {
    int w = s->weight[i], mv = s->mv[i], j = i;
    for (; j > start && s->weight[j - 1] < w; j--) s->weight[j] = s->weight[j - 1], s->mv[j] = s->mv[j - 1];
    s->weight[j] = w, s->mv[j] = mv;
  }
}

/** find_mv_stack( 0 ) and the PredMv of assign_mv( ) for a block that copies; row << 16 | column. */
static SMALL NOINLINE int predicted_mv(const Frame *f, int r, int c, int bsl) {
  MvStack s = {0};
  int n4 = 1 << bsl;
  scan_line(f, &s, r, c, n4, -1, 1);
  scan_line(f, &s, r, c, n4, -1, 0);
  scan_point(f, &s, r, c, -1, n4); // Max( bw4, bh4 ) <= 16
  int nearest = s.count;
  for (int i = 0; i < nearest; i++) s.weight[i] += 640; // REF_CAT_LEVEL
  scan_point(f, &s, r, c, -1, -1);
  scan_line(f, &s, r, c, n4, -3, 1);
  scan_line(f, &s, r, c, n4, -3, 0);
  scan_line(f, &s, r, c, n4, -5, 1); // bh4 > 1
  scan_line(f, &s, r, c, n4, -5, 0);
  sort_stack(&s, 0, nearest);
  sort_stack(&s, nearest, s.count);
  // The extra search finds nothing in an intra frame: the rest of the stack is the zero vector.
  // The clamping process leaves a vector inside the tile as it is.
  int mv = s.count ? s.mv[0] : 0;
  if (!mv && s.count > 1) mv = s.mv[1];
  if (!mv) mv = r - 16 < f->mi_row_start ? -(64 + 256) & 0xffff : -64 * 65536; // INTRABC_DELAY_PIXELS
  return mv;
}

static inline int mv_row(int mv) { return mv >> 16; }
static inline int mv_col(int mv) { return (short)(mv & 0xffff); }

/** read_mv_component( ) for a difference of whole samples: mv_fr = 3 and mv_hp = 1 are implied. */
static void write_mv_component(Frame *f, Coder *ec, int comp, int diff) {
  int u = iabs(diff) - 1; // mag = 8 * (u + 1) in eighths
  code(ec, f->cdfs.mv_sign[comp], 2, diff < 0);
  int cls = u < 2 ? 0 : floor_log2((unsigned)u);
  code(ec, f->cdfs.mv_class[comp], 11, cls);
  if (!cls) {
    code(ec, f->cdfs.mv_class0[comp], 2, u);
    return;
  }
  for (int i = 0; i < cls; i++) code(ec, f->cdfs.mv_bit[comp][i], 2, ((u - (1 << cls)) >> i) & 1);
}

/** read_mv( ) of the vector of a block that copies, against its prediction. */
static SMALL void write_mv(Frame *f, Coder *ec, int r, int c, int bsl, const Mode *m) {
  int pred = predicted_mv(f, r, c, bsl);
  int dr = m->mv[0] - mv_row(pred), dc = m->mv[1] - mv_col(pred);
  code(ec, f->cdfs.mv_joint, 4, (dr != 0) * 2 + (dc != 0)); // MV_JOINT_HNZVZ is 1: the column alone
  if (dr) write_mv_component(f, ec, 0, dr);
  if (dc) write_mv_component(f, ec, 1, dc);
}

/**
 * is_mv_valid( ) for a copy by (dr, dc) samples, and more: in 4:2:0 an odd
 * vector puts the chroma between samples, and the one after the block must
 * be decoded as well, so the block is taken two samples larger that way.
 */
static int copy_valid(const Frame *f, int r, int c, int bsl, int dr, int dc) {
  int n = 8 << (bsl - 1);
  if (iabs(dr) >= 2048 || iabs(dc) >= 2048) return 0; // Abs( Mv ) < 1 << 14 in eighths
  int top = r * 4 + dr, left = c * 4 + dc, bottom = top + n + (dr & f->ss) * 2, right = left + n + (dc & f->ss) * 2;
  if (top < f->mi_row_start * 4 || left < f->mi_col_start * 4 || bottom > f->mi_row_end * 4 || right > f->mi_col_end * 4) return 0;
  int active_row = r >> 4, active_col = c >> 4, src_row = (bottom - 1) >> 6, src_col = (right - 1) >> 6;
  int per_row = ((f->mi_col_end - f->mi_col_start - 1) >> 4) + 1;
  if (src_row * per_row + src_col >= active_row * per_row + active_col - 4) return 0; // INTRABC_DELAY_SB64
  return src_row <= active_row && src_col < active_col - 4 + 5 * (active_row - src_row);
}

/** The prediction of a block that copies (section 7.11.3.4): whole samples, and in chroma halves by bilinear filters. */
static SMALL void predict_copy(Frame *f, int r, int c, int bsl, const Mode *m) {
  for (int p = 0; p < f->planes; p++) {
    int sh = p ? f->ss : 0, n = (8 << (bsl - 1)) >> sh, stride = f->stride[p];
    int dr = m->mv[0] >> sh, dc = m->mv[1] >> sh; // floor halves
    int hr = m->mv[0] & sh, hc = m->mv[1] & sh;
    unsigned char *rec = f->recon[p] + ((r * 4) >> sh) * stride + ((c * 4) >> sh);
    const unsigned char *from = rec + dr * stride + dc;
    for (int i = 0; i < n; i++)
      for (int j = 0; j < n; j++) {
        const unsigned char *a = from + i * stride + j;
        rec[i * stride + j] = (unsigned char)(hr && hc ? (a[0] + a[1] + a[stride] + a[stride + 1] + 2) >> 2
                                              : hr       ? (a[0] + a[stride] + 1) >> 1
                                              : hc       ? (a[0] + a[1] + 1) >> 1
                                                         : a[0]);
      }
  }
}

/**
 * intra_frame_mode_info( ) and residual( ) of a block of 8 << (bsl - 1)
 * samples at mi position (r, c): skip, the modes, the coefficients.
 */
static SMALL NOINLINE void write_block(Frame *f, Coder *ec, int r, int c, int bsl, const int *const quant[3], const int eob[3], const Mode *m,
                                       const unsigned char *map) {
  int avail_u = inside(f, r - 1, c), avail_l = inside(f, r, c - 1);
  int skip = !eob[0] && !eob[1] && !eob[2];
  int cell = (r >> 1) * f->cells + (c >> 1), n8 = 1 << (bsl - 1);
  int ctx = (avail_u ? f->skips[cell - f->cells] : 0) + (avail_l ? f->skips[cell - 1] : 0);
  code(ec, f->cdfs.skip[ctx], 2, skip);
  if (f->tools & INTRABC) code(ec, f->cdfs.intrabc, 2, m->ibc);
  if (m->ibc) {
    write_mv(f, ec, r, c, bsl, m);
  } else {
    write_y_mode(f, ec, r, c, m);
    if (f->planes > 1) write_uv_mode(f, ec, m);
  }
  if (f->tools && !m->ibc) {
    write_palette_y(f, ec, r, c, bsl, m);
    if (f->planes > 1) write_palette_uv(f, ec, m);
    if (m->palette) write_palette_map(f, ec, m->palette, map, 8 << (bsl - 1));
  }
  for (int i = 0; i < n8; i++)
    for (int j = 0; j < n8; j++) {
      int at = cell + i * f->cells + j;
      f->skips[at] = (unsigned char)skip;
      f->sizes[at] = (unsigned char)bsl;
      f->ymodes[at] = (unsigned char)m->y;
      if (!f->tools) continue;
      f->palette_sizes[at] = m->palette;
      memcpy(f->palette_colors + at * 8, m->colors, 8);
      if (f->tools & INTRABC) {
        f->ibc[at] = (unsigned char)m->ibc;
        f->mvs[at] = m->mv[0] * 65536 + (m->mv[1] & 0xffff);
      }
    }
  if (!ec->dry && m->ibc) {
    f->counts[9]++;
    if (eob[0] && m->tx == IDTX) f->counts[10]++;
  } else if (!ec->dry) {
    f->counts[m->y == 0 ? 0 : directional(m->y) ? 1 : 2]++;
    if (f->planes > 1) f->counts[m->uv == CFL ? 3 : 4]++;
    f->counts[!eob[0] || bsl == 3 ? 5 : m->tx ? 6 : 7]++;
    if (m->palette) f->counts[8]++;
    if (eob[0] && m->tx == IDTX) f->counts[10]++;
  }
  if (skip) {
    // reset_block_context
    for (int plane = 0; plane < f->planes; plane++) {
      int sh = plane ? f->ss : 0, w4 = (2 * n8) >> sh;
      int x4 = c >> sh, y4 = (r >> sh) & (15 >> sh);
      for (int i = 0; i < w4; i++) {
        f->above_level[plane][x4 + i] = f->above_dc[plane][x4 + i] = 0;
        f->left_level[plane][y4 + i] = f->left_dc[plane][y4 + i] = 0;
      }
    }
    return;
  }
  write_coeffs(f, ec, 0, bsl, c, r, quant[0], eob[0], m);
  if (f->planes == 1) return;
  write_coeffs(f, ec, 1, bsl - f->ss, c >> f->ss, r >> f->ss, quant[1], eob[1], m);
  write_coeffs(f, ec, 2, bsl - f->ss, c >> f->ss, r >> f->ss, quant[2], eob[2], m);
}

/**
 * The partition symbol of section 5.11.4 for a block that is kept whole
 * (PARTITION_NONE) or split in four; at the edge of the picture, where a
 * block has to be split, the shorter symbol or none.
 */
static SMALL void write_split(Frame *f, Coder *ec, int r, int c, int bsl, int split) {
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
  unsigned char above_level[3][8], above_dc[3][8], left_level[3][8], left_dc[3][8], skips[16], sizes[16], ymodes[16];
  unsigned char palette_sizes[16], palette_colors[16][8], ibc[16];
  int mvs[16];
} Contexts;

static SMALL void contexts(Frame *f, int r, int c, int bsl, Contexts *s, int restore) {
  int n8 = 1 << (bsl - 1);
#define SWAP(kept, live) (restore ? (void)((live) = (kept)) : (void)((kept) = (live)))
  for (int p = 0; p < f->planes; p++) {
    int sh = p ? f->ss : 0, w4 = (2 * n8) >> sh;
    int x4 = c >> sh, y4 = (r >> sh) & (15 >> sh);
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
      SWAP(s->ymodes[i * 4 + j], f->ymodes[cell + i * f->cells + j]);
      if (f->tools) {
        int at = cell + i * f->cells + j;
        SWAP(s->palette_sizes[i * 4 + j], f->palette_sizes[at]);
        for (int k = 0; k < 8; k++) SWAP(s->palette_colors[i * 4 + j][k], f->palette_colors[at * 8 + k]);
      }
      if (f->tools & INTRABC) {
        SWAP(s->ibc[i * 4 + j], f->ibc[cell + i * f->cells + j]);
        SWAP(s->mvs[i * 4 + j], f->mvs[cell + i * f->cells + j]);
      }
    }
#undef SWAP
}

/** Mark the cells of a block as decoded or not, for the edges of the blocks after it. */
static SMALL void mark(Frame *f, int r, int c, int bsl, int decoded) {
  int cy = (r >> 1) & 7, cx = (c >> 1) & 7, n8 = 1 << (bsl - 1);
  for (int i = 0; i < n8; i++)
    for (int j = 0; j < n8; j++) f->decoded[cy + i + 1][cx + j + 1] = (unsigned char)decoded;
}

/** Copy the reconstruction of a block out (restore = 0) or back in. */
static SMALL void pixels(Frame *f, int r, int c, int bsl, unsigned char *kept, int restore) {
  for (int p = 0; p < f->planes; p++) {
    int sh = p ? f->ss : 0, n = (8 << (bsl - 1)) >> sh;
    unsigned char *at = f->recon[p] + ((r * 4) >> sh) * f->stride[p] + ((c * 4) >> sh);
    for (int i = 0; i < n; i++, at += f->stride[p], kept += n)
      if (restore) memcpy(at, kept, (size_t)n);
      else memcpy(kept, at, (size_t)n);
  }
}

/** The squared error of a block against the source, over the part inside the coded area. */
static SMALL NOINLINE int error_of(const Frame *f, int r, int c, int bsl) {
  int sum = 0;
  for (int p = 0; p < f->planes; p++) {
    int sh = p ? f->ss : 0, n = (8 << (bsl - 1)) >> sh;
    int x = (c * 4) >> sh, y = (r * 4) >> sh;
    int w = imin(n, ((f->mi_cols * 4) >> sh) - x), h = imin(n, ((f->mi_rows * 4) >> sh) - y);
    const unsigned char *a = f->source[p] + y * f->stride[p] + x, *b = f->recon[p] + y * f->stride[p] + x;
    for (int i = 0; i < h; i++, a += f->stride[p], b += f->stride[p])
      for (int j = 0; j < w; j++) sum += (a[j] - b[j]) * (a[j] - b[j]);
  }
  return sum;
}

/** Put the levels of a block coded whole where write_tree looks for them. */
static SMALL void keep(Area *area, int cell, int bsl, const int *const quant[3], const int eob[3], const Mode *m, const unsigned char *map) {
  area->size[cell] = (unsigned char)bsl;
  area->mode[cell] = *m;
  for (int p = 0; p < 3; p++) area->eob[p][cell] = eob[p];
  memcpy(area->luma + cell * 64, quant[0], sizeof(int) << (2 * bsl + 4));
  int ss = 2 * area->ss; // a cell holds 64 >> ss chroma levels
  memcpy(area->chroma[0] + (cell << (6 - ss)), quant[1], sizeof(int) << (2 * bsl + 4 - ss));
  memcpy(area->chroma[1] + (cell << (6 - ss)), quant[2], sizeof(int) << (2 * bsl + 4 - ss));
  if (m->palette) memcpy(area->map + cell * 64, map, (size_t)1 << (2 * bsl + 4));
}

/** The sum of absolute differences between a prediction and the source. */
static NOINLINE int sad(const unsigned char *pred, const unsigned char *src, int stride, int n) {
  int sum = 0;
  for (int i = 0; i < n; i++, pred += n, src += stride)
    for (int j = 0; j < n; j++) sum += iabs(pred[j] - src[j]);
  return sum;
}

/** A way to predict a block, with its quick cost: differences from the source and the bits of the mode. */
typedef struct {
  float cost;
  int bits; // of the mode, in 1/256
  signed char mode, delta, alpha[2];
} Candidate;

/** Move the `keep` cheapest candidates to the front. */
static SMALL void cheapest(Candidate *list, int count, int keep) {
  for (int i = 0; i < keep && i < count; i++) {
    int best = i;
    for (int j = i + 1; j < count; j++)
      if (list[j].cost < list[best].cost) best = j;
    Candidate swap = list[i];
    list[i] = list[best];
    list[best] = swap;
  }
}

/** Rough bits of a level, in bits: 3 + 2 * log2(level), filled in by begin( ). */
static float RATE[16];

/**
 * What a transformed residual will cost, without quantizing and pricing
 * it: for a coefficient that rounds to zero its squared error, for another
 * the error of rounding and the rough bits of its level. Exact pricing of
 * every candidate made files 2% smaller and took a third longer.
 * @param some set to whether any coefficient is not zero
 */
static NOINLINE float estimate(const Frame *f, int t, const float *coeff, int *some) {
  int count = 16 << (2 * t);
  float per_step = 1.0f / (float)f->ac_q, rounding = (float)(f->ac_q * f->ac_q) * (1.0f / 12.0f / 64.0f), lambda = f->lambda;
  float sum = 0;
  int any = 0;
  for (int i = 0; i < count; i++) {
    float a = coeff[i] < 0 ? -coeff[i] : coeff[i];
    int level = (int)(a * per_step + 0.5f);
    any |= level;
    sum += level ? rounding + lambda * RATE[imin(level, 15)] : a * a * (1.0f / 64.0f);
  }
  *some = any != 0;
  return sum;
}

#define TRIED 3 // the modes that are transformed, after a quick look at all of them

/**
 * What coding a transformed residual really costs, in the contexts of now:
 * the squared error of the reconstruction over the prediction, within the
 * picture, and lambda times the bits of the coefficients (with the luma's
 * transform type). Sets *eob.
 */
static SMALL NOINLINE float exact(Frame *f, int plane, int t, int type, const float *coeff, const unsigned char *pred, const unsigned char *src,
                                  int x4, int y4, const Mode *m, int *eob) {
  int n = 4 << t, stride = f->stride[plane], quant[1024];
  unsigned char rec[1024];
  memcpy(rec, pred, (size_t)(n * n));
  *eob = quantize(f, t, plane > 0, coeff, quant);
  if (*eob) reconstruct(f, t, type, quant, rec, n);
  int sh = plane ? f->ss : 0, w = imin(n, ((f->mi_cols * 4) >> sh) - x4 * 4), h = imin(n, ((f->mi_rows * 4) >> sh) - y4 * 4);
  int sum = 0;
  for (int i = 0; i < h; i++)
    for (int j = 0; j < w; j++) sum += (src[i * stride + j] - rec[i * n + j]) * (src[i * stride + j] - rec[i * n + j]);
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 2;
  write_coeffs(f, &dry, plane, t, x4, y4, quant, *eob, m);
  return (float)sum + f->lambda * (float)dry.bits / 256.0f;
}

/**
 * Choose the luma mode and transform of a block, and reconstruct it. All
 * thirteen modes are compared by the differences they leave, then the
 * other angles of the two best directions; the best few are transformed
 * with a DCT and estimated, and the winner is priced exactly with the DCT and
 * the ADST down, across and both ways.
 */
/** Each pixel of a block to the nearest colour of a palette: the map, and the prediction it gives. */
static void paint(const unsigned char *src, int stride, int n, const unsigned char *colors, int k, unsigned char *map, unsigned char *pred) {
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) {
      int v = src[i * stride + j], best = 0;
      for (int q = 1; q < k; q++)
        if (iabs(colors[q] - v) < iabs(colors[best] - v)) best = q;
      map[i * n + j] = (unsigned char)best;
      pred[i * n + j] = colors[best];
    }
}

/**
 * For screen content: the luma as a palette of 2 to 8 colours with the DC
 * mode, and what is left over coded with the DCT or the identity. Replaces
 * the mode in m when error + lambda * bits is less than `best`.
 */
static SMALL NOINLINE float palette_luma(Frame *f, int r, int c, int bsl, Mode *m, float best, float *coeff, int *some, unsigned char *map) {
  int t = bsl, n = 4 << t, stride = f->stride[0];
  const unsigned char *src = f->source[0] + r * 4 * stride + c * 4;
  int hist[256], distinct = 0;
  for (int v = 0; v < 256; v++) hist[v] = 0; // a loop: an initializer of this size would be memory.fill, which wasm2js turns into a helper of its own
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) hist[src[i * stride + j]]++;
  for (int v = 0; v < 256; v++) distinct += hist[v] > 0;
  // In blocks of 32 only an exact palette: an approximate one is chosen there by its estimate and costs more than it says.
  if (distinct < 2 || (bsl > 2 && distinct > 8)) return best;
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 2;
  Mode trial = {0};
  write_y_mode(f, &dry, r, c, &trial);
  int cell = (r >> 1) * f->cells + (c >> 1);
  int ctx = (inside(f, r - 1, c) && f->palette_sizes[cell - f->cells]) + (inside(f, r, c - 1) && f->palette_sizes[cell - 1]);
  const uint16_t *flag = f->cdfs.palette_y[2 * bsl - 2][ctx];
  if (!m->y) best += f->lambda * (float)price(flag, 0) / 256.0f;
  int base = (int)dry.bits + price(flag, 1);
  unsigned char pred[1024], tried[1024];
  int residual[1024];
  float rows[1024], trial_coeff[1024];
  for (int k = distinct <= 8 ? distinct : 2; k <= imin(8, distinct); k++) {
    trial.palette = (unsigned char)k;
    memset(trial.colors, 0, 8);
    if (distinct <= 8) {
      for (int v = 0, q = 0; v < 256; v++)
        if (hist[v]) trial.colors[q++] = (unsigned char)v;
    } else if (palette_of(hist, n * n, k, trial.colors) != k) {
      continue;
    }
    paint(src, stride, n, trial.colors, k, tried, pred);
    dry.bits = 0;
    write_palette_colors(f, &dry, r, c, &trial);
    write_palette_map(f, &dry, k, tried, n);
    int bits = base + (int)dry.bits + price(f->cdfs.palette_size[2 * bsl - 2], k - 2);
    for (int i = 0; i < n; i++)
      for (int j = 0; j < n; j++) residual[i * n + j] = src[i * stride + j] - pred[i * n + j];
    for (int type = 0; type < 2; type++) {
      if (type) {
        if (t == 3) break;
        for (int i = 0; i < n * n; i++) trial_coeff[i] = 8.0f * (float)residual[i];
      } else {
        forward_rows(t, 0, residual, rows);
        forward_columns(t, 0, rows, trial_coeff);
      }
      int levels;
      trial.tx = (signed char)(type ? IDTX : 0);
      float cost = estimate(f, t, trial_coeff, &levels) + f->lambda * (float)(bits + (t < 3 ? price(f->cdfs.tx_type[t][0], INTRA_TX_SYMBOL[trial.tx]) : 0)) / 256.0f;
      if (cost < best) {
        best = cost;
        *some = levels;
        memcpy(coeff, trial_coeff, sizeof(float) * (size_t)(n * n));
        memcpy(map, tried, (size_t)(n * n));
        *m = trial;
      }
    }
  }
  return best;
}

static SMALL NOINLINE void choose_luma(Frame *f, int r, int c, int bsl, Mode *m, int *quant, int *eob, unsigned char *map) {
  int t = bsl, n = 4 << t, stride = f->stride[0];
  m->palette = 0;
  memset(m->colors, 0, sizeof m->colors);
  m->ibc = 0;
  m->mv[0] = m->mv[1] = 0;
  unsigned char *rec = f->recon[0] + r * 4 * stride + c * 4;
  const unsigned char *src = f->source[0] + r * 4 * stride + c * 4;
  Edge edge;
  edge_of(f, 0, r, c, bsl, &edge);
  unsigned char pred[1024];
  Candidate list[25];
  int count = 0;
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 2;
  Mode trial = {0};
  for (int pass = 0; pass < 3; pass++) {
    // The second and third pass are the other angles of the best and the second best direction.
    int around = 0;
    if (pass) {
      float least = 0;
      for (int i = 0; i < 13; i++)
        if (directional(list[i].mode) && (pass == 1 || list[i].mode != list[13].mode) && (!around || list[i].cost < least)) around = list[i].mode, least = list[i].cost;
    }
    for (int k = pass ? -3 : 0; k < (pass ? 4 : 13); k++) {
      if (pass && !k) continue;
      trial.y = (signed char)(pass ? around : k);
      trial.y_delta = (signed char)(pass ? k : 0);
      predict(pred, n, t, trial.y, trial.y_delta, &edge);
      dry.bits = 0;
      write_y_mode(f, &dry, r, c, &trial);
      list[count].cost = (float)sad(pred, src, stride, n) + f->lambda_sad * (float)dry.bits / 256.0f;
      list[count].bits = (int)dry.bits;
      list[count].mode = trial.y;
      list[count++].delta = trial.y_delta;
    }
  }
  cheapest(list, count, TRIED);
  int residual[1024];
  float rows[1024], coeff[2][1024]; // the coefficients: the best so far and the next
  int at = 0, winner = 0, some = 0;
  float best = 0;
  // The best few with a DCT, roughly.
  for (int k = 0; k < TRIED; k++) {
    const Candidate *from = &list[k];
    predict(pred, n, t, from->mode, from->delta, &edge);
    for (int i = 0; i < n; i++)
      for (int j = 0; j < n; j++) residual[i * n + j] = src[i * stride + j] - pred[i * n + j];
    forward_rows(t, 0, residual, rows);
    forward_columns(t, 0, rows, coeff[!at]);
    int bits = from->bits + (t < 3 ? price(f->cdfs.tx_type[t][from->mode], INTRA_TX_SYMBOL[0]) : 0), levels;
    float cost = estimate(f, t, coeff[!at], &levels) + f->lambda * (float)bits / 256.0f;
    if (!k || cost < best) {
      best = cost;
      at = !at;
      some = levels;
      winner = k;
      m->y = from->mode;
      m->y_delta = from->delta;
      m->tx = 0;
    }
  }
  // The four transforms of the best, priced exactly (32x32 has the DCT only); for screen content also the identity
  // transform, on each of the modes tried: it keeps a sharp edge in few coefficients. The best first.
  Candidate first = list[0];
  list[0] = list[winner];
  list[winner] = first;
  winner = 0;
  for (int k = 0; k < (f->tools && t < 3 ? TRIED : 1); k++) {
    const Candidate *from = &list[k];
    if (!k && !some && !f->tools) break;
    predict(pred, n, t, from->mode, from->delta, &edge);
    for (int i = 0; i < n; i++)
      for (int j = 0; j < n; j++) residual[i * n + j] = src[i * stride + j] - pred[i * n + j];
    Mode tried = *m;
    tried.y = from->mode;
    tried.y_delta = from->delta;
    for (int type = k == winner && some ? 0 : IDTX; type <= IDTX; type++) {
      if (type == IDTX) {
        if (!f->tools || t == 3) break;
        for (int i = 0; i < n * n; i++) coeff[!at][i] = 8.0f * (float)residual[i];
      } else {
        if (t == 3 && type) break;
        forward_rows(t, type >> 1, residual, rows);
        forward_columns(t, type & 1, rows, coeff[!at]);
      }
      tried.tx = (signed char)type;
      int levels;
      float cost = exact(f, 0, t, type, coeff[!at], pred, src, c, r, &tried, &levels) + f->lambda * (float)from->bits / 256.0f;
      if ((k == winner && !type) || cost < best) {
        best = cost;
        at = !at;
        some = levels;
        *m = tried;
      }
    }
  }
  if (f->tools) {
    palette_luma(f, r, c, bsl, m, best, coeff[!at], &some, map);
    if (m->palette) at = !at;
  }
  *eob = some ? quantize(f, t, 0, coeff[at], quant) : 0;
  if (m->palette) {
    for (int i = 0; i < n; i++)
      for (int j = 0; j < n; j++) rec[i * stride + j] = m->colors[map[i * n + j]];
  } else {
    predict(rec, stride, t, m->y, m->y_delta, &edge);
  }
  if (*eob) reconstruct(f, t, m->tx, quant, rec, stride);
}

/**
 * Choose the chroma mode of a block whose luma is reconstructed, and
 * reconstruct both chroma planes. The thirteen modes (a direction that the
 * luma took comes with the luma's angle) and chroma from luma are compared
 * by the differences they leave; the best few, DC, the luma's mode, smooth
 * and chroma from luma are priced exactly.
 */
static SMALL NOINLINE void choose_chroma(Frame *f, int r, int c, int bsl, Mode *m, int *const quant[2], int *eob) {
  int t = bsl - f->ss, n = 4 << t, stride = f->stride[1], x = (c * 4) >> f->ss, y = (r * 4) >> f->ss;
  Edge edge[2];
  short luma[1024];
  unsigned char pred[1024];
  edge_of(f, 1, r, c, bsl, &edge[0]);
  edge_of(f, 2, r, c, bsl, &edge[1]);
  cfl_luma(f, x, y, t, luma);
  Candidate list[14];
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 2;
  Mode trial = *m;
  for (int k = 0; k < 14; k++) {
    Candidate *to = &list[k];
    to->mode = (signed char)k;
    to->delta = (signed char)(k == m->y ? m->y_delta : 0);
    to->alpha[0] = to->alpha[1] = 0;
    to->cost = 0;
    for (int p = 0; p < 2; p++) {
      const unsigned char *src = f->source[p + 1] + y * stride + x;
      predict(pred, n, t, k == CFL ? 0 : k, to->delta, &edge[p]);
      if (k == CFL) {
        // The alpha that leaves the least squared error, in eighths.
        float with = 0, own = 0;
        for (int i = 0; i < n; i++)
          for (int j = 0; j < n; j++) {
            float a = (float)luma[i * n + j];
            with += a * (float)(src[i * stride + j] - pred[0]);
            own += a * a;
          }
        float alpha = own > 0 ? 64.0f * with / own : 0;
        to->alpha[p] = (signed char)clip3(-16, 16, (int)(alpha < 0 ? alpha - 0.5f : alpha + 0.5f));
        cfl_apply(pred, n, n, luma, to->alpha[p]);
      }
      to->cost += (float)sad(pred, src, stride, n);
    }
    // Without a slope either way it is the DC mode at a higher price.
    if (k == CFL && !to->alpha[0] && !to->alpha[1]) {
      to->cost = 1e30f;
      continue;
    }
    trial.uv = to->mode, trial.uv_delta = to->delta, trial.alpha_u = to->alpha[0], trial.alpha_v = to->alpha[1];
    dry.bits = 0;
    write_uv_mode(f, &dry, &trial);
    to->bits = (int)dry.bits;
    to->cost += f->lambda_sad * (float)dry.bits / 256.0f;
  }
  cheapest(list, 14, TRIED);
  int residual[1024];
  float rows[1024], coeff[2][2][1024];
  int at = 0, some[2] = {0, 0}, first = 1;
  float best = 0;
  // The best few, DC, the luma's mode, smooth and chroma from luma, priced exactly.
  for (int k = 0; k < 14; k++) {
    const Candidate *from = &list[k];
    if (from->cost >= 1e30f) continue;
    if (k >= TRIED && from->mode && from->mode != m->y && from->mode != 9 && from->mode != CFL) continue;
    int type = t == 3 ? 0 : MODE_TX[from->mode], levels[2]; // 32x32 (4:4:4): DCT only
    float cost = f->lambda * (float)from->bits / 256.0f;
    for (int p = 0; p < 2; p++) {
      const unsigned char *src = f->source[p + 1] + y * stride + x;
      predict(pred, n, t, from->mode == CFL ? 0 : from->mode, from->delta, &edge[p]);
      if (from->mode == CFL) cfl_apply(pred, n, n, luma, from->alpha[p]);
      for (int i = 0; i < n; i++)
        for (int j = 0; j < n; j++) residual[i * n + j] = src[i * stride + j] - pred[i * n + j];
      forward_rows(t, type >> 1, residual, rows);
      forward_columns(t, type & 1, rows, coeff[!at][p]);
      cost += exact(f, p + 1, t, type, coeff[!at][p], pred, src, x >> 2, y >> 2, m, &levels[p]);
    }
    if (first || cost < best) {
      first = 0;
      best = cost;
      at = !at;
      some[0] = levels[0], some[1] = levels[1];
      m->uv = from->mode, m->uv_delta = from->delta, m->alpha_u = from->alpha[0], m->alpha_v = from->alpha[1];
    }
  }
  for (int p = 0; p < 2; p++) {
    unsigned char *rec = f->recon[p + 1] + y * stride + x;
    eob[p] = some[p] ? quantize(f, t, 1, coeff[at][p], quant[p]) : 0;
    predict(rec, stride, t, m->uv == CFL ? 0 : m->uv, m->uv_delta, &edge[p]);
    if (m->uv == CFL) cfl_apply(rec, stride, n, luma, p ? m->alpha_v : m->alpha_u);
    if (eob[p]) reconstruct(f, t, t == 3 ? 0 : MODE_TX[m->uv], quant[p], rec, stride);
  }
}

// ---------------------------------------------------------------- the search for copies

/** A hash of the 8x8 luma window at (y, x) of the source, or -1 when its samples are all the same. */
static int window_hash(const Frame *f, int y, int x) {
  const unsigned char *at = f->source[0] + y * f->stride[0] + x;
  unsigned h = 0, same = 1;
  for (int i = 0; i < 8; i++, at += f->stride[0])
    for (int j = 0; j < 8; j++) {
      h = (h ^ at[j]) * 0x01000193u;
      same &= at[j] == f->source[0][y * f->stride[0] + x];
    }
  return same ? -1 : (int)((h ^ (h >> 16)) & 0xffff);
}

/** Make the windows whose last sample is in superblock (row, col) available to copy. */
static SMALL NOINLINE void add_windows(Frame *f, int row, int col) {
  int y0 = imax(row * 64 - 7, f->mi_row_start * 4), y1 = imin(row * 64 + 56, f->mi_row_end * 4 - 8);
  int x0 = imax(col * 64 - 7, f->mi_col_start * 4), x1 = imin(col * 64 + 56, f->mi_col_end * 4 - 8);
  for (int y = y0; y <= y1; y++)
    for (int x = x0; x <= x1; x++) {
      int h = window_hash(f, y, x), at = (y - f->y0) * f->stride[0] + x;
      if (h < 0) continue;
      f->hash_next[at] = f->hash_head[h];
      f->hash_head[h] = at;
    }
}

/** Sum of absolute differences between the source of a block and its copy by (dr, dc), all planes. */
static SMALL int copy_sad(const Frame *f, int r, int c, int bsl, int dr, int dc, int limit) {
  int sum = 0;
  for (int p = 0; p < f->planes && sum < limit; p++) {
    int sh = p ? f->ss : 0, n = (8 << (bsl - 1)) >> sh, stride = f->stride[p];
    int vr = dr >> sh, vc = dc >> sh, hr = dr & sh, hc = dc & sh;
    int y = (r * 4) >> sh, x = (c * 4) >> sh;
    const unsigned char *src = f->source[p] + y * stride + x, *from = f->recon[p] + (y + vr) * stride + x + vc;
    for (int i = 0; i < n; i++)
      for (int j = 0; j < n; j++) {
        const unsigned char *a = from + i * stride + j;
        int v = hr && hc ? (a[0] + a[1] + a[stride] + a[stride + 1] + 2) >> 2 : hr ? (a[0] + a[stride] + 1) >> 1 : hc ? (a[0] + a[1] + 1) >> 1 : a[0];
        sum += iabs(src[i * stride + j] - v);
      }
  }
  return sum;
}

#define CHAIN 256 // windows looked at for a block, at most

/**
 * The vector for a copy of the block: the predicted one, or one of the
 * windows of the same hash whose luma is the same as the block's in the
 * source, whichever has the least differences + lambda * bits in the
 * reconstruction. Returns 0 when there is none.
 */
static SMALL NOINLINE int choose_copy(Frame *f, int r, int c, int bsl, Mode *m) {
  int n = 8 << (bsl - 1), y = r * 4, x = c * 4, stride = f->stride[0];
  int candidates[8], count = 0;
  int pred = predicted_mv(f, r, c, bsl);
  if (copy_valid(f, r, c, bsl, mv_row(pred), mv_col(pred))) candidates[count++] = pred;
  int h = window_hash(f, y, x);
  const unsigned char *block = f->source[0] + y * stride + x;
  for (int at = h < 0 ? -1 : f->hash_head[h], steps = 0; at >= 0 && steps < CHAIN && count < 8; at = f->hash_next[at], steps++) {
    int sy = at / stride + f->y0, sx = at % stride, dr = sy - y, dc = sx - x;
    // read_mv_component( ) reaches 2048 samples at most (MV_CLASS_10): a vector further from the prediction cannot be written.
    if (iabs(dr - mv_row(pred)) > 2048 || iabs(dc - mv_col(pred)) > 2048) continue;
    if (!copy_valid(f, r, c, bsl, dr, dc)) continue;
    const unsigned char *other = f->source[0] + sy * stride + sx;
    int same = 1;
    for (int i = 0; i < n && same; i++)
      for (int j = 0; j < n && same; j++) same = block[i * stride + j] == other[i * stride + j];
    if (same) candidates[count++] = dr * 65536 + (dc & 0xffff);
  }
  if (!count) return 0;
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 2;
  Mode trial = {0};
  trial.ibc = 1;
  float best = 0;
  int found = 0;
  for (int k = 0; k < count; k++) {
    trial.mv[0] = (short)mv_row(candidates[k]), trial.mv[1] = (short)mv_col(candidates[k]);
    dry.bits = 0;
    write_mv(f, &dry, r, c, bsl, &trial);
    float cost = (float)copy_sad(f, r, c, bsl, trial.mv[0], trial.mv[1], 1 << 30) + f->lambda_sad * (float)dry.bits / 256.0f;
    if (!found || cost < best) best = cost, *m = trial, found = 1;
  }
  return found;
}

/**
 * Code the block as a copy and compare it with what the search has: when
 * error + lambda * bits is less than `best`, the copy takes the place of the
 * mode, levels and reconstruction; otherwise all is as before.
 */
static SMALL NOINLINE float try_copy(Frame *f, int r, int c, int bsl, float best, Mode *mode, int *luma, int chroma[2][1024], int eob[3],
                                     const Contexts *before) {
  Mode copy;
  if (!choose_copy(f, r, c, bsl, &copy)) return best;
  Contexts intra;
  unsigned char kept[3072];
  contexts(f, r, c, bsl, &intra, 0);
  pixels(f, r, c, bsl, kept, 0);
  contexts(f, r, c, bsl, (Contexts *)before, 1);
  int quant[3][1024], ends[3] = {0, 0, 0}, t = bsl, n = 4 << t, at = 0, some = 0, levels;
  predict_copy(f, r, c, bsl, &copy);
  // The luma: DCT or the identity, which the chroma then takes too.
  {
    int stride = f->stride[0], residual[1024];
    const unsigned char *src = f->source[0] + r * 4 * stride + c * 4;
    unsigned char *rec = f->recon[0] + r * 4 * stride + c * 4;
    float rows[1024], coeff[2][1024], least = 0;
    for (int i = 0; i < n; i++)
      for (int j = 0; j < n; j++) residual[i * n + j] = src[i * stride + j] - rec[i * stride + j];
    for (int type = 0; type < 2; type++) {
      if (type) {
        for (int i = 0; i < n * n; i++) coeff[1][i] = 8.0f * (float)residual[i];
      } else {
        forward_rows(t, 0, residual, rows);
        forward_columns(t, 0, rows, coeff[0]);
      }
      float cost = estimate(f, t, coeff[type], &levels) + f->lambda * (float)price(f->cdfs.inter_tx[t], !type) / 256.0f;
      if (!type || cost < least) least = cost, at = type, some = levels;
    }
    copy.tx = at ? IDTX : 0;
    ends[0] = some ? quantize(f, t, 0, coeff[at], quant[0]) : 0;
    if (ends[0]) reconstruct(f, t, copy.tx, quant[0], rec, stride);
  }
  for (int p = 1; p < f->planes; p++) {
    int stride = f->stride[p], m = n >> f->ss, tc = t - f->ss, residual[1024], type = ends[0] ? copy.tx : 0; // all_zero sets TxTypes to DCT_DCT
    const unsigned char *src = f->source[p] + ((r * 4) >> f->ss) * stride + ((c * 4) >> f->ss);
    unsigned char *rec = f->recon[p] + ((r * 4) >> f->ss) * stride + ((c * 4) >> f->ss);
    float rows[1024], coeff[1024];
    for (int i = 0; i < m; i++)
      for (int j = 0; j < m; j++) residual[i * m + j] = src[i * stride + j] - rec[i * stride + j];
    if (type) {
      for (int i = 0; i < m * m; i++) coeff[i] = 8.0f * (float)residual[i];
    } else {
      forward_rows(tc, 0, residual, rows);
      forward_columns(tc, 0, rows, coeff);
    }
    estimate(f, tc, coeff, &levels);
    ends[p] = levels ? quantize(f, tc, 1, coeff, quant[p]) : 0;
    if (ends[p]) reconstruct(f, tc, type, quant[p], rec, stride);
  }
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 1;
  write_split(f, &dry, r, c, bsl, 0);
  const int *const levels_of[3] = {quant[0], quant[1], quant[2]};
  write_block(f, &dry, r, c, bsl, levels_of, ends, &copy, 0);
  float cost = (float)error_of(f, r, c, bsl) + f->lambda * (float)dry.bits / 256.0f;
  if (cost < best) {
    *mode = copy;
    memcpy(luma, quant[0], sizeof(int) << (2 * t + 4));
    memcpy(chroma[0], quant[1], sizeof(int) << (2 * (t - f->ss) + 4));
    memcpy(chroma[1], quant[2], sizeof(int) << (2 * (t - f->ss) + 4));
    for (int p = 0; p < 3; p++) eob[p] = ends[p];
    return cost;
  }
  pixels(f, r, c, bsl, kept, 1);
  contexts(f, r, c, bsl, &intra, 1);
  return best;
}

/**
 * The weight of each 16x16 cell of the band, kept as the mean over its four
 * 8x8 blocks of log2(variance of luma + 20); blocks past the picture repeat
 * its last row and column, as the planes do.
 */
static void weigh(Frame *f) {
  int across = (f->mi_cols + 3) >> 2, stride = f->stride[0];
  for (int y16 = f->y0 >> 4; y16 < (f->y1 + 15) >> 4; y16++)
    for (int x16 = 0; x16 < across; x16++) {
      int sum = 0;
      for (int k = 0; k < 4; k++) {
        int s1 = 0, s2 = 0;
        for (int i = 0; i < 8; i++) {
          int y = imin(y16 * 16 + (k >> 1) * 8 + i, f->height - 1);
          for (int j = 0; j < 8; j++) {
            int v = f->source[0][y * stride + imin(x16 * 16 + (k & 1) * 8 + j, f->width - 1)];
            s1 += v, s2 += v * v;
          }
        }
        sum += log2_q12(((64 * s2 - s1 * s1) >> 12) + 20);
      }
      f->cell_log[(y16 - (f->y0 >> 4)) * across + x16] = sum >> 2;
    }
}

/** w = (variance + 20)^-0.3, normalized over the whole picture: of the 16x16 cell, or the mean of the logs of a 32x32 block's four; 1 without weights. */
static float weight_of(const Frame *f, int r, int c, int bsl) {
  if (f->mean_log < 0) return 1.0f;
  int across = (f->mi_cols + 3) >> 2, y = (r >> 2) - (f->y0 >> 4), x = c >> 2, sum = 0, n = 0;
  int size = bsl == 3 ? 2 : 1;
  for (int i = 0; i < size; i++)
    for (int j = 0; j < size && x + j < across; j++) sum += f->cell_log[(y + i) * across + x + j], n++;
  return exp2_of(-0.3f * (float)(sum / n - f->mean_log) / 4096.0f);
}

#define SETTLED 80 // bits: a block whose error + lambda * bits is under lambda times this is not split

/**
 * Find how to code the block at (r, c): whole, or as four smaller ones,
 * each searched the same way. Leaves the reconstruction in the picture, the
 * levels, modes and sizes in f->area, and the contexts as they are after the block.
 * @returns weight * error + lambda * bits of what was chosen
 */
static SMALL NOINLINE float search(Frame *f, int r, int c, int bsl) {
  int half = 1 << (bsl - 1);
  // The weight of the block: lambda divided by it, the error multiplied by it when blocks of different weights are compared.
  float w = weight_of(f, r, c, bsl);
  f->lambda = f->base_lambda / w;
  f->lambda_sad = __builtin_sqrtf(f->lambda);
  int whole = r + half < f->mi_rows && c + half < f->mi_cols;
  int cell = cell_of(r, c);
  Coder dry;
  coder_start(&dry, 0, 0);
  dry.dry = 1;
  float best = -1;
  Contexts before, after;
  // Levels and reconstruction of the block coded whole, until the split has been tried.
  int luma[1024], chroma[2][1024], eob[3];
  unsigned char kept[3072], map[1024];
  Mode mode;
  const int *const quant[3] = {luma, chroma[0], chroma[1]};
  int *const chroma_quant[2] = {chroma[0], chroma[1]};
  if (whole) {
    if (bsl > 1 || (f->tools & INTRABC)) contexts(f, r, c, bsl, &before, 0);
    write_split(f, &dry, r, c, bsl, 0);
    choose_luma(f, r, c, bsl, &mode, luma, &eob[0], map);
    eob[1] = eob[2] = 0;
    if (f->planes > 1) choose_chroma(f, r, c, bsl, &mode, chroma_quant, &eob[1]);
    mark(f, r, c, bsl, 1);
    write_block(f, &dry, r, c, bsl, quant, eob, &mode, map);
    best = (float)error_of(f, r, c, bsl) + f->lambda * (float)dry.bits / 256.0f;
    if (f->tools & INTRABC) best = try_copy(f, r, c, bsl, best, &mode, luma, chroma, eob, &before);
    // A block with nothing to code is not split: smaller ones would only add bits. Nor is one that is
    // cheap already: trying it cost a twentieth of the time and gained a five hundredth of the size.
    if (bsl == 1 || (!eob[0] && !eob[1] && !eob[2]) || best < f->lambda * SETTLED) {
      keep(&f->area, cell, bsl, quant, eob, &mode, map);
      return best * w;
    }
    best *= w;
    pixels(f, r, c, bsl, kept, 0);
    contexts(f, r, c, bsl, &after, 0);
    contexts(f, r, c, bsl, &before, 1);
    mark(f, r, c, bsl, 0);
  }
  dry.bits = 0;
  write_split(f, &dry, r, c, bsl, 1);
  float split = f->base_lambda * (float)dry.bits / 256.0f;
  for (int i = 0; i < 4 && (best < 0 || split < best); i++) {
    int rr = r + (i >> 1) * half, cc = c + (i & 1) * half;
    if (rr < f->mi_rows && cc < f->mi_cols) split += search(f, rr, cc, bsl - 1);
  }
  // Split: the smaller blocks have left their sizes and levels in the area.
  if (best < 0 || split < best) return split;
  pixels(f, r, c, bsl, kept, 1);
  contexts(f, r, c, bsl, &after, 1);
  mark(f, r, c, bsl, 1);
  keep(&f->area, cell, bsl, quant, eob, &mode, map);
  return best;
}

/** decode_partition( ) of section 5.11.4 for what the search chose. */
static SMALL void write_tree(Frame *f, Coder *ec, int r, int c, int bsl) {
  if (r >= f->mi_rows || c >= f->mi_cols) return;
  const Area *area = &f->area;
  int cell = cell_of(r, c), half = 1 << (bsl - 1);
  int whole = area->size[cell] == bsl;
  write_split(f, ec, r, c, bsl, !whole);
  if (whole) {
    int at = cell << (6 - 2 * f->ss);
    const int *const quant[3] = {area->luma + cell * 64, area->chroma[0] + at, area->chroma[1] + at};
    const int eob[3] = {area->eob[0][cell], area->eob[1][cell], area->eob[2][cell]};
    const unsigned char *map = area->map + cell * 64;
    mark(f, r, c, bsl, 1); // as in the search, for the vectors that find_mv_stack( ) may take above to the right
    write_block(f, ec, r, c, bsl, quant, eob, &area->mode[cell], map);
    return;
  }
  for (int i = 0; i < 4; i++) write_tree(f, ec, r + (i >> 1) * half, c + (i & 1) * half, bsl - 1);
}

/** A 64x64 superblock: always split, then each 32x32 area is searched and written. */
static SMALL void write_superblock(Frame *f, Coder *ec, int r, int c) {
  // clear_block_decoded_flags( ) of section 5.11.3: the row above as far as the tile goes, the column to the left.
  int across = (f->mi_col_end - c) >> 1, down = (f->mi_row_end - r) >> 1;
  for (int y = -1; y <= 8; y++)
    for (int x = -1; x <= 8; x++) f->decoded[y + 1][x + 1] = (unsigned char)(y < 0 ? x < across : x < 0 && y < down);
  f->decoded[9][0] = 0;
  write_split(f, ec, r, c, 4, 1);
  for (int i = 0; i < 4; i++) {
    int rr = r + (i >> 1) * 8, cc = c + (i & 1) * 8;
    if (rr >= f->mi_rows || cc >= f->mi_cols) continue;
    Contexts before;
    contexts(f, rr, cc, 3, &before, 0);
    search(f, rr, cc, 3);
    contexts(f, rr, cc, 3, &before, 1);
    mark(f, rr, cc, 3, 0);
    write_tree(f, ec, rr, cc, 3);
  }
}

static int tile_log2(int block, int target) {
  int k = 0;
  while ((block << k) < target) k++;
  return k;
}

/**
 * tile_info( ) of section 5.9.15 with uniform spacing. The columns are as
 * few as the format allows. The rows split the picture into bands of about
 * TILE_AREA samples, so that several workers can code them at once; how many
 * depends on the size of the picture alone, never on the workers, so the
 * bytes do not either.
 */
#ifndef TILE_AREA
#define TILE_AREA (1536 * 1024)
#endif

static SMALL void layout_tiles(Frame *f) {
  int sb_cols = (f->mi_cols + 15) >> 4, sb_rows = (f->mi_rows + 15) >> 4;
  int min_cols = tile_log2(4096 >> 6, sb_cols);
  int min_tiles = imax(min_cols, tile_log2((4096 * 2304) >> 12, sb_rows * sb_cols));
  f->tile_cols_log2 = min_cols;
  int width = (sb_cols + (1 << min_cols) - 1) >> min_cols;
  int i = 0;
  for (int start = 0; start < sb_cols; start += width) f->col_starts[i++] = start << 4;
  f->col_starts[i] = f->mi_cols;
  f->tile_cols = i;
  // In double, not in 64-bit integers: exact for these sizes, and the JavaScript version needs no 64-bit division.
  int bands = imin(tile_log2(1, (int)(((double)f->width * f->height + TILE_AREA / 2) / TILE_AREA)), tile_log2(1, sb_rows));
  f->tile_rows_log2 = imin(imax(min_tiles - min_cols, bands), 6);
  int height = (sb_rows + (1 << f->tile_rows_log2) - 1) >> f->tile_rows_log2;
  i = 0;
  for (int start = 0; start < sb_rows; start += height) f->row_starts[i++] = start << 4;
  f->row_starts[i] = f->mi_rows;
  f->tile_rows = i;
}

static SMALL void write_tile_info(const Frame *f, Bits *b) {
  int sb_cols = (f->mi_cols + 15) >> 4, sb_rows = (f->mi_rows + 15) >> 4;
  put(b, 1, 1); // uniform_tile_spacing_flag
  if (f->tile_cols_log2 < tile_log2(1, imin(sb_cols, 64))) put(b, 0, 1); // increment_tile_cols_log2
  // increment_tile_rows_log2: one 1 for each step above the fewest rows allowed, then a 0 unless at the most.
  int min_rows = imax(imax(f->tile_cols_log2, tile_log2((4096 * 2304) >> 12, sb_rows * sb_cols)) - f->tile_cols_log2, 0);
  for (int k = min_rows; k < f->tile_rows_log2; k++) put(b, 1, 1);
  if (f->tile_rows_log2 < tile_log2(1, imin(sb_rows, 64))) put(b, 0, 1);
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

/** Whether the decoder filters the picture: not the alpha, and not with intra block copy, which turns the filters off. */
static int filtered(const Frame *f) { return f->planes > 1 && !(f->tools & INTRABC); }

/** sequence_header_obu( ) of section 5.5, reduced for a still picture. */
static SMALL int write_sequence_header(const Frame *f, unsigned char *out) {
  unsigned char body[32];
  Bits b = {body, 0};
  int wbits = imax(1, floor_log2((unsigned)imax(f->width - 1, 1)) + 1);
  int hbits = imax(1, floor_log2((unsigned)imax(f->height - 1, 1)) + 1);
  put(&b, f->planes > 1 && !f->ss, 3); // seq_profile: 0 for 4:2:0 and grey levels, 1 (High) for 4:4:4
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
  put(&b, filtered(f), 1); // enable_cdef
  put(&b, 0, 1); // enable_restoration
  // color_config( ): 8 bits, colour described as sRGB with the BT.601 matrix, full range.
  put(&b, 0, 1); // high_bitdepth
  if (f->planes == 1) {
    // Grey levels only, as the alpha of an image is stored: no colour description, full range.
    put(&b, 1, 1); // mono_chrome
    put(&b, 0, 1); // color_description_present_flag
    put(&b, 1, 1); // color_range
    put(&b, 0, 1); // film_grain_params_present
    trailing(&b);
    goto done;
  }
  if (f->ss) put(&b, 0, 1); // mono_chrome, which profile 1 leaves out
  put(&b, 1, 1);  // color_description_present_flag
  put(&b, 1, 8);  // color_primaries: BT.709
  put(&b, 13, 8); // transfer_characteristics: sRGB
  put(&b, 6, 8);  // matrix_coefficients: BT.601
  put(&b, 1, 1);  // color_range: full
  if (f->ss) put(&b, 0, 2); // chroma_sample_position: unknown; only for 4:2:0
  put(&b, 0, 1);  // separate_uv_delta_q
  put(&b, 0, 1);  // film_grain_params_present
  trailing(&b);
done:;
  int size = b.bits >> 3;
  Bits o = {out, 0};
  put(&o, (1 << 3) | 2, 8); // obu_type OBU_SEQUENCE_HEADER, obu_has_size_field
  leb128(&o, (unsigned)size);
  for (int i = 0; i < size; i++) put(&o, body[i], 8);
  return o.bits >> 3;
}

/** The uncompressed frame header of section 5.9 for this picture. */
static SMALL void write_frame_header(const Frame *f, Bits *b) {
  put(b, 0, 1); // disable_cdf_update: let the probabilities adapt
  put(b, f->tools != 0, 1); // allow_screen_content_tools
  if (f->tools) put(b, 1, 1); // force_integer_mv: an intra frame has it anyway
  put(b, 0, 1);               // render_and_frame_size_different
  if (f->tools) put(b, (f->tools & INTRABC) != 0, 1); // allow_intrabc
  write_tile_info(f, b);
  put(b, (unsigned)f->qindex, 8); // base_q_idx
  put(b, 0, 1);                   // DeltaQYDc: delta_coded
  if (f->planes > 1) put(b, 0, 2); // DeltaQUDc, DeltaQUAc
  put(b, 0, 1);                   // using_qmatrix
  put(b, 0, 1);                   // segmentation_enabled
  put(b, 0, 1);                   // delta_q_present (base_q_idx is never 0 here)
  if (!(f->tools & INTRABC)) {
    // loop_filter_params( ), which a frame with intra block copy leaves out: its filters are off.
    // The decoder smooths the edges between blocks; the level grows with the step, and is 0 for the alpha.
    int level = filtered(f) ? clip3(0, 63, (int)(0.055f * (float)f->ac_q - 1.2f + 0.5f)) : 0;
    put(b, (unsigned)level, 6); // loop_filter_level[ 0 ]
    put(b, (unsigned)level, 6); // loop_filter_level[ 1 ]
    if (f->planes > 1 && level) {
      put(b, (unsigned)level, 6); // loop_filter_level[ 2 ]
      put(b, (unsigned)level, 6); // loop_filter_level[ 3 ]
    }
    put(b, 0, 3); // loop_filter_sharpness
    put(b, 0, 1); // loop_filter_delta_enabled
    if (filtered(f)) {
      // cdef_params( ): one set of strengths for the whole picture (cdef_bits 0), so no block says which.
      // Damping 4; on the colour planes CDEF gained nothing on 7 detailed photos, so it is off there.
      put(b, 1, 2); // cdef_damping_minus_3
      put(b, 0, 2); // cdef_bits
      put(b, (unsigned)clip3(0, 15, (int)((float)f->ac_q / 60.0f + 0.5f)), 4); // cdef_y_pri_strength
      put(b, 1, 2); // cdef_y_sec_strength
      put(b, 0, 4); // cdef_uv_pri_strength
      put(b, 0, 2); // cdef_uv_sec_strength
    }
  }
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

/** A plane of `rows` rows from row `first` on, addressed as if the rows above it were there too. */
static unsigned char *rows_from(size_t stride, int first, int rows) {
  unsigned char *at = grab(stride * (size_t)rows);
  return at ? at - stride * (size_t)first : 0;
}

/**
 * Start a picture at qindex 1..255, or one band of it: a row of tiles, which
 * is coded alone and needs only its own rows of pixels.
 * @param lambda1000 lambda as thousandths of the squared AC step in the picture's units; encode.ts has the usual value
 * @param band the row of tiles, from 0 (see bands( )), or -1 for the whole picture
 * @param grey 1 for a picture of grey levels: the alpha of an image, taken from the fourth byte of each pixel
 * @param tools SCREEN and INTRABC, or 0, and FULL_CHROMA: the same for every band of a picture
 * @param mean_log the mean log2 of the variance over the 16x16 cells of the whole picture (meanLog( ) in layout.ts), which
 *   the weights of the blocks are relative to; -1 for no weights. Counted on the page, so that every band has the same.
 * @returns where to put RGBA rows, at most STRIP of them at a time, for feed( ); 0 on failure
 */
__attribute__((export_name("begin"))) SMALL unsigned char *begin(int width, int height, int qindex, int lambda1000, int band, int grey, int tools, int mean_log) {
  if (width < 1 || height < 1 || width > 65536 || height > 65536 || qindex < 1 || qindex > 255) return 0;
  basis_start();
  prices_start();
  Frame *f = grab(sizeof(Frame));
  if (!f) return 0;
  memset(f, 0, sizeof(Frame));
  f->width = width;
  f->height = height;
  f->planes = grey ? 1 : 3;
  f->tools = tools & SCREEN ? tools & (SCREEN | INTRABC) : 0;
  f->ss = grey || !(tools & FULL_CHROMA);
  f->area.ss = f->ss;
  f->mi_cols = 2 * ((width + 7) >> 3);
  f->mi_rows = 2 * ((height + 7) >> 3);
  layout_tiles(f);
  frame = f;
  if (band >= f->tile_rows) return 0;
  f->band = band;
  f->stride[0] = (width + 63) & ~63;
  f->stride[1] = f->stride[2] = f->stride[0] >> f->ss;
  f->y0 = band < 0 ? 0 : f->row_starts[band] * 4;
  f->y1 = band < 0 || band == f->tile_rows - 1 ? (height + 63) & ~63 : f->row_starts[band + 1] * 4;
  for (int p = 0; p < f->planes; p++) {
    int sh = p ? f->ss : 0, first = f->y0 >> sh, rows = (f->y1 - f->y0) >> sh;
    f->rows[p] = rows;
    f->source[p] = rows_from((size_t)f->stride[p], first, rows);
    f->recon[p] = rows_from((size_t)f->stride[p], first, rows);
    f->above_level[p] = grab((size_t)f->stride[p] / 4);
    f->above_dc[p] = grab((size_t)f->stride[p] / 4);
    if (!f->source[p] || !f->recon[p] || !f->above_level[p] || !f->above_dc[p]) return 0;
  }
  f->cells = f->stride[0] >> 3;
  f->skips = rows_from((size_t)f->cells, f->y0 >> 3, (f->y1 - f->y0) >> 3);
  f->sizes = rows_from((size_t)f->cells, f->y0 >> 3, (f->y1 - f->y0) >> 3);
  f->ymodes = rows_from((size_t)f->cells, f->y0 >> 3, (f->y1 - f->y0) >> 3);
  f->strip = grab((size_t)width * 4 * STRIP);
  if (!f->skips || !f->sizes || !f->ymodes || !f->strip) return 0;
  if (f->tools) {
    f->palette_sizes = rows_from((size_t)f->cells, f->y0 >> 3, (f->y1 - f->y0) >> 3);
    f->palette_colors = rows_from((size_t)f->cells * 8, f->y0 >> 3, (f->y1 - f->y0) >> 3);
    if (!f->palette_sizes || !f->palette_colors) return 0;
  }
  if (f->tools & INTRABC) {
    f->ibc = rows_from((size_t)f->cells, f->y0 >> 3, (f->y1 - f->y0) >> 3);
    f->mvs = (int *)(void *)rows_from((size_t)f->cells * 4, f->y0 >> 3, (f->y1 - f->y0) >> 3);
    f->hash_head = grab(sizeof(int) << 16);
    f->hash_next = grab(sizeof(int) * (size_t)(f->y1 - f->y0) * (size_t)f->stride[0]);
    if (!f->ibc || !f->mvs || !f->hash_head || !f->hash_next) return 0;
  }
  f->qindex = qindex;
  f->dc_q = Dc_Qlookup[0][qindex];
  f->ac_q = Ac_Qlookup[0][qindex];
  float step = (float)f->ac_q / 8.0f;
  f->lambda = f->base_lambda = (float)lambda1000 / 1000.0f * step * step;
  f->lambda_sad = __builtin_sqrtf(f->lambda);
  f->mean_log = grey ? -1 : mean_log;
  if (f->mean_log >= 0) {
    f->cell_log = grab(sizeof(int) * (size_t)((f->mi_cols + 3) >> 2) * (size_t)(((f->y1 - f->y0) >> 4) + 1));
    if (!f->cell_log) return 0;
  }
  for (int i = 1; i < 16; i++) RATE[i] = 3.0f + 2.0f * log2_of((float)i);
  return f->strip;
}

/** How many bands (rows of tiles) the picture of the last begin( ) has, and the luma row where band i starts. */
__attribute__((export_name("bands"))) int bands(void) { return frame->tile_rows; }
__attribute__((export_name("bandStart"))) int band_start(int i) { return imin(frame->row_starts[i] * 4, frame->height); }

/**
 * Take `count` rows of the strip as rows y0.. of the picture: RGB to Y'CbCr
 * with the BT.601 matrix, full range, 16 fractional bits; chroma is the
 * mean of each 2x2 group; for grey levels the alpha alone. y0 counts from
 * the top of the picture, also in a band; it is even, and so is count except
 * at the bottom.
 * The planes are padded to the right by repeating the last column.
 */
__attribute__((export_name("feed"))) void feed(int y0, int count) {
  Frame *f = frame;
  int w = f->width;
  int ls = f->stride[0], cs = f->stride[1];
  for (int y = 0; y < count; y++) {
    const unsigned char *row = f->strip + (size_t)y * (size_t)w * 4;
    unsigned char *to = f->source[0] + (size_t)(y0 + y) * (size_t)ls;
    if (f->planes == 1)
      for (int x = 0; x < w; x++) to[x] = row[x * 4 + 3];
    else
      for (int x = 0; x < w; x++) {
        const unsigned char *p = row + x * 4;
        to[x] = (unsigned char)((19595 * p[0] + 38470 * p[1] + 7471 * p[2] + 32768) >> 16);
      }
    for (int x = w; x < ls; x++) to[x] = to[w - 1];
  }
  if (f->planes == 1) return;
  if (!f->ss) {
    // 4:4:4: the chroma of each pixel.
    for (int y = 0; y < count; y++) {
      unsigned char *cb_to = f->source[1] + (size_t)(y0 + y) * (size_t)cs, *cr_to = f->source[2] + (size_t)(y0 + y) * (size_t)cs;
      for (int x = 0; x < w; x++) {
        const unsigned char *p = f->strip + ((size_t)y * (size_t)w + (size_t)x) * 4;
        cb_to[x] = (unsigned char)clip3(0, 255, 128 + ((-11059 * p[0] - 21709 * p[1] + 32768 * p[2] + 32768) >> 16));
        cr_to[x] = (unsigned char)clip3(0, 255, 128 + ((32768 * p[0] - 27439 * p[1] - 5329 * p[2] + 32768) >> 16));
      }
      for (int x = w; x < cs; x++) cb_to[x] = cb_to[w - 1], cr_to[x] = cr_to[w - 1];
    }
    return;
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
 * The sequence header OBU, then the frame header: what comes before the
 * tiles of the bands, which encode.ts puts together. Needs begin( ) first,
 * for any band. See output( ).
 * @returns their size; the sequence header OBU is 2 + its second byte long
 */
__attribute__((export_name("head"))) SMALL int head(void) {
  Frame *f = frame;
  f->out = grab(128);
  if (!f->out) return 0;
  int size = write_sequence_header(f, f->out);
  Bits hb = {f->out + size, 0};
  write_frame_header(f, &hb);
  if (f->tile_cols * f->tile_rows > 1) {
    put(&hb, 0, 1); // tile_start_and_end_present_flag
    align(&hb);
  }
  f->out_start = 0;
  return size + (hb.bits >> 3);
}

/**
 * Encode what was fed in.
 * @returns for the whole picture the size of the OBUs (sequence header, then
 *   the frame); for a band the size of its tiles, each with its four-byte
 *   size except the last tile of the picture; 0 on failure; see output( )
 */
__attribute__((export_name("finish"))) SMALL int finish(void) {
  Frame *f = frame;
  if (!f) return 0;
  // Pad the planes downwards by repeating the last row.
  for (int p = 0; p < f->planes; p++) {
    int sh = p ? f->ss : 0, have = (f->height + sh) >> sh, end = f->y1 >> sh;
    const unsigned char *from = f->source[p] + (size_t)(have - 1) * (size_t)f->stride[p];
    for (int y = have; y < end; y++) memcpy(f->source[p] + (size_t)y * (size_t)f->stride[p], from, (size_t)f->stride[p]);
  }
  if (f->mean_log >= 0) weigh(f);
  f->out_size = GROW;
  f->out = grab(GROW);
  if (!f->out) return 0;
  unsigned char *out = f->out;
  int whole = f->band < 0;
  int size = whole ? write_sequence_header(f, out) : 0;

  // The frame OBU: its header, then the tiles; its size is known only at the end.
  unsigned char header[64];
  Bits hb = {header, 0};
  write_frame_header(f, &hb);
  int tiles = f->tile_cols * f->tile_rows;
  if (tiles > 1) {
    put(&hb, 0, 1); // tile_start_and_end_present_flag
    align(&hb);
  }
  int header_bytes = whole ? hb.bits >> 3 : 0;
  unsigned char *payload = out + size + 16; // room for the OBU header and its size
  for (int i = 0; i < header_bytes; i++) payload[i] = header[i];
  int at = header_bytes;
  int first = whole ? 0 : f->band * f->tile_cols, last = whole ? tiles : first + f->tile_cols;
  for (int tile = first; tile < last; tile++) {
    int row = tile / f->tile_cols, col = tile % f->tile_cols;
    f->mi_row_start = f->row_starts[row];
    f->mi_row_end = f->row_starts[row + 1];
    f->mi_col_start = f->col_starts[col];
    f->mi_col_end = f->col_starts[col + 1];
    cdfs_start(&f->cdfs, f->qindex);
    for (int p = 0; p < f->planes; p++) {
      memset(f->above_level[p], 0, (size_t)f->stride[p] / 4);
      memset(f->above_dc[p], 0, (size_t)f->stride[p] / 4);
    }
    int last_tile = tile == tiles - 1;
    int room = last_tile ? 0 : 4;
    int start = size + 16 + at + room;
    if (!reserve(f, start, 64)) return 0;
    Coder ec;
    coder_start(&ec, out + start, f->out_size - start);
    if (f->tools & INTRABC) memset(f->hash_head, 0xff, sizeof(int) << 16);
    for (int r = f->mi_row_start; r < f->mi_row_end; r += 16) {
      memset(f->left_level, 0, sizeof f->left_level);
      memset(f->left_dc, 0, sizeof f->left_dc);
      for (int c = f->mi_col_start; c < f->mi_col_end; c += 16) {
        write_superblock(f, &ec, r, c);
        if (!(f->tools & INTRABC)) continue;
        // A window may be copied once the superblock of its last sample is INTRABC_DELAY_SB64 behind.
        int first = f->mi_col_start >> 4, last = (f->mi_col_end - 1) >> 4, now = c >> 4;
        if (now - 4 >= first) add_windows(f, r >> 4, now - 4);
        for (int k = imax(first, now - 3); now == last && k <= now; k++) add_windows(f, r >> 4, k);
      }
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
  if (!whole) {
    f->out_start = 16;
    return at;
  }
  // OBU header and size, then move the payload next to it.
  Bits o = {out + size, 0};
  put(&o, (6 << 3) | 2, 8); // OBU_FRAME, obu_has_size_field
  leb128(&o, (unsigned)at);
  int head = o.bits >> 3;
  unsigned char *to = out + size + head;
  for (int i = 0; i < at; i++) to[i] = payload[i];
  f->out_start = 0;
  return size + head + at;
}

__attribute__((export_name("output"))) unsigned char *output(void) { return frame->out + frame->out_start; }

/** seq_level_idx of the picture, for the av1C box and the brands. */
__attribute__((export_name("level"))) int level(void) { return level_for(frame->width, frame->height); }

/** The reconstruction, as a decoder will show it (padded planes); for tests. */
__attribute__((export_name("plane"))) unsigned char *plane(int index) { return frame->recon[index]; }
__attribute__((export_name("planeStride"))) int plane_stride(int index) { return frame->stride[index]; }

/** How many 8x8 cells belong to blocks of 8, 16 and 32 samples (bsl 1, 2, 3); for tests and measurements. */
__attribute__((export_name("blocks"))) int blocks(int bsl) {
  int count = 0;
  for (int r = frame->y0 >> 3; r < imin(frame->mi_rows >> 1, frame->y1 >> 3); r++)
    for (int c = 0; c < frame->mi_cols >> 1; c++) count += frame->sizes[r * frame->cells + c] == bsl;
  return count;
}

/**
 * How many blocks were written of each kind, for tests and measurements: 0 DC, 1 directional, 2 smooth or
 * Paeth; 3 chroma from luma, 4 other chroma; 5 no choice of transform, 6 some ADST, 7 DCT both ways.
 */
__attribute__((export_name("count"))) int count(int kind) { return frame->counts[kind]; }
