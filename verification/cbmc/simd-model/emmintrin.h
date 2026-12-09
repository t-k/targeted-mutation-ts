/*
 * CBMC model of the SSE2 intrinsics that the production kernels use. It replaces the compiler's <emmintrin.h>.
 * Each modelled intrinsic follows the byte-wise definition in the Intel Intrinsics Guide. These definitions are
 * part of the trusted base of the CBMC harnesses; verification/smt/simd_equiv.smt2 checks the same kernels against
 * the instruction semantics independently.
 */
#ifndef TMT_CBMC_EMMINTRIN_MODEL_H
#define TMT_CBMC_EMMINTRIN_MODEL_H

#include <stdint.h>

typedef struct { uint8_t lane[16]; } __m128i;
typedef __m128i __m128i_u;

#define TMT_SSE_LANES(X) X(0) X(1) X(2) X(3) X(4) X(5) X(6) X(7) X(8) X(9) X(10) X(11) X(12) X(13) X(14) X(15)

/* MOVDQU: an unaligned 16-byte load. The callers cast a byte pointer, so the model reads bytes. */
static inline __m128i _mm_loadu_si128(const void *source) {
  const uint8_t *bytes = (const uint8_t *)source;
  __m128i result;
#define TMT_LANE(i) result.lane[i] = bytes[i];
  TMT_SSE_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

static inline __m128i _mm_set1_epi8(char value) {
  __m128i result;
#define TMT_LANE(i) result.lane[i] = (uint8_t)value;
  TMT_SSE_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

/* PCMPEQB: all ones where the bytes are equal. */
static inline __m128i _mm_cmpeq_epi8(__m128i a, __m128i b) {
  __m128i result;
#define TMT_LANE(i) result.lane[i] = a.lane[i] == b.lane[i] ? 0xffU : 0U;
  TMT_SSE_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

static inline __m128i _mm_or_si128(__m128i a, __m128i b) {
  __m128i result;
#define TMT_LANE(i) result.lane[i] = (uint8_t)(a.lane[i] | b.lane[i]);
  TMT_SSE_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

static inline __m128i _mm_and_si128(__m128i a, __m128i b) {
  __m128i result;
#define TMT_LANE(i) result.lane[i] = (uint8_t)(a.lane[i] & b.lane[i]);
  TMT_SSE_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

/* PMOVMSKB: bit i of the result is the most significant bit of byte i. */
static inline int _mm_movemask_epi8(__m128i a) {
  int result = 0;
#define TMT_LANE(i) result |= (int)((a.lane[i] >> 7) & 1U) << i;
  TMT_SSE_LANES(TMT_LANE)
#undef TMT_LANE
  return result;
}

/* Used only by kernels outside the verified scope. */
#define TMT_SSE_UNMODELLED(type, name, params) \
  static inline type name params { __CPROVER_assert(0, "unmodelled SSE intrinsic " #name); type unused; return unused; }
TMT_SSE_UNMODELLED(__m128i, _mm_subs_epu8, (__m128i a, __m128i b))
TMT_SSE_UNMODELLED(__m128i, _mm_setzero_si128, (void))
TMT_SSE_UNMODELLED(__m128i, _mm_andnot_si128, (__m128i a, __m128i b))
TMT_SSE_UNMODELLED(__m128i, _mm_sub_epi8, (__m128i a, __m128i b))
TMT_SSE_UNMODELLED(__m128i, _mm_srli_epi16, (__m128i a, int n))
static inline void _mm_storeu_si128(void *output, __m128i a) {
  (void)output; (void)a;
  __CPROVER_assert(0, "unmodelled SSE intrinsic _mm_storeu_si128");
}

#endif
