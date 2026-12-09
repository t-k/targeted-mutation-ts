/*
 * CBMC model of the Arm NEON intrinsics that the production kernels use. It replaces the compiler's <arm_neon.h>
 * because CBMC cannot interpret the __builtin_neon_* calls behind the real header. Each modelled intrinsic follows
 * the lane-wise definition in the Arm Neon Intrinsics Reference (ARM IHI 0073). These definitions are part of the
 * trusted base of the CBMC harnesses; verification/smt/simd_equiv.smt2 checks the same kernels against the
 * instruction semantics independently.
 *
 * Intrinsics that only unused kernels of tmt_simd_scan.h call are declared with a failing assertion, so a harness
 * that reaches one of them fails instead of silently using an unconstrained value.
 */
#ifndef TMT_CBMC_ARM_NEON_MODEL_H
#define TMT_CBMC_ARM_NEON_MODEL_H

#include <stdint.h>

typedef struct { uint8_t lane[16]; } uint8x16_t;
typedef struct { uint8x16_t val[2]; } uint8x16x2_t;
typedef struct { int8_t lane[16]; } int8x16_t;
typedef struct { uint16_t lane[8]; } uint16x8_t;
typedef struct { uint8_t lane[8]; } uint8x8_t;
typedef struct { uint64_t lane[1]; } uint64x1_t;

/* Straight-line lane expansion keeps the models free of loops, so they need no unwinding bound. */
#define TMT_NEON_LANES(X) X(0) X(1) X(2) X(3) X(4) X(5) X(6) X(7) X(8) X(9) X(10) X(11) X(12) X(13) X(14) X(15)

static inline uint8x16_t vld1q_u8(const uint8_t *source) {
  uint8x16_t result;
#define TMT_LANE(i) result.lane[i] = source[i];
  TMT_NEON_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

static inline uint8x16_t vdupq_n_u8(uint8_t value) {
  uint8x16_t result;
#define TMT_LANE(i) result.lane[i] = value;
  TMT_NEON_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

/* CMEQ: all ones where the lanes are equal. */
static inline uint8x16_t vceqq_u8(uint8x16_t a, uint8x16_t b) {
  uint8x16_t result;
#define TMT_LANE(i) result.lane[i] = a.lane[i] == b.lane[i] ? 0xffU : 0U;
  TMT_NEON_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

static inline uint8x16_t vorrq_u8(uint8x16_t a, uint8x16_t b) {
  uint8x16_t result;
#define TMT_LANE(i) result.lane[i] = (uint8_t)(a.lane[i] | b.lane[i]);
  TMT_NEON_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

static inline uint8x16_t vandq_u8(uint8x16_t a, uint8x16_t b) {
  uint8x16_t result;
#define TMT_LANE(i) result.lane[i] = (uint8_t)(a.lane[i] & b.lane[i]);
  TMT_NEON_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

/* BSL: each result bit comes from a where the mask bit is set, otherwise from b. */
static inline uint8x16_t vbslq_u8(uint8x16_t mask, uint8x16_t a, uint8x16_t b) {
  uint8x16_t result;
#define TMT_LANE(i) result.lane[i] = (uint8_t)((mask.lane[i] & a.lane[i]) | (~mask.lane[i] & b.lane[i]));
  TMT_NEON_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

/* UMINV / UMAXV: unsigned minimum / maximum across all lanes. */
static inline uint8_t vminvq_u8(uint8x16_t a) {
  uint8_t result = a.lane[0];
#define TMT_LANE(i) if (a.lane[i] < result) result = a.lane[i];
  TMT_NEON_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

static inline uint8_t vmaxvq_u8(uint8x16_t a) {
  uint8_t result = a.lane[0];
#define TMT_LANE(i) if (a.lane[i] > result) result = a.lane[i];
  TMT_NEON_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

/* Used only by kernels outside the verified scope. */
#define TMT_NEON_UNMODELLED(type, name, params) \
  static inline type name params { __CPROVER_assert(0, "unmodelled NEON intrinsic " #name); type unused; return unused; }
TMT_NEON_UNMODELLED(uint8x16_t, vcltq_u8, (uint8x16_t a, uint8x16_t b))
TMT_NEON_UNMODELLED(uint8x16_t, vcleq_u8, (uint8x16_t a, uint8x16_t b))
TMT_NEON_UNMODELLED(uint8x16_t, vcgeq_u8, (uint8x16_t a, uint8x16_t b))
TMT_NEON_UNMODELLED(uint8x16_t, vcgtq_u8, (uint8x16_t a, uint8x16_t b))
TMT_NEON_UNMODELLED(uint8x16_t, vsubq_u8, (uint8x16_t a, uint8x16_t b))
TMT_NEON_UNMODELLED(uint8x16_t, vshlq_u8, (uint8x16_t a, int8x16_t b))
TMT_NEON_UNMODELLED(uint8x16_t, vshrq_n_u8, (uint8x16_t a, int n))
TMT_NEON_UNMODELLED(uint8x16_t, vqtbl1q_u8, (uint8x16_t table, uint8x16_t index))
TMT_NEON_UNMODELLED(uint8x16_t, vqtbl2q_u8, (uint8x16x2_t table, uint8x16_t index))
TMT_NEON_UNMODELLED(uint8x16x2_t, vld1q_u8_x2, (const uint8_t *source))
TMT_NEON_UNMODELLED(int8x16_t, vreinterpretq_s8_u8, (uint8x16_t a))
TMT_NEON_UNMODELLED(uint16x8_t, vreinterpretq_u16_u8, (uint8x16_t a))
TMT_NEON_UNMODELLED(uint8x8_t, vshrn_n_u16, (uint16x8_t a, int n))
TMT_NEON_UNMODELLED(uint64x1_t, vreinterpret_u64_u8, (uint8x8_t a))
TMT_NEON_UNMODELLED(uint64_t, vget_lane_u64, (uint64x1_t a, int lane))
static inline void vst1q_u8(uint8_t *output, uint8x16_t a) {
  (void)output; (void)a;
  __CPROVER_assert(0, "unmodelled NEON intrinsic vst1q_u8");
}
#undef TMT_NEON_UNMODELLED

#endif
