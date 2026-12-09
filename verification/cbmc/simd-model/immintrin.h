/*
 * CBMC model of <immintrin.h> for tmt_simd_scan.h. The kernels in the verified scope use SSE2 only (see
 * emmintrin.h). The SSSE3 and AVX2 projection kernels are outside it, and their intrinsics fail when reached.
 */
#ifndef TMT_CBMC_IMMINTRIN_MODEL_H
#define TMT_CBMC_IMMINTRIN_MODEL_H

#include "emmintrin.h"

typedef struct { uint8_t lane[32]; } __m256i;

TMT_SSE_UNMODELLED(__m128i, _mm_shuffle_epi8, (__m128i table, __m128i index))
TMT_SSE_UNMODELLED(__m256i, _mm256_loadu_si256, (const void *source))
TMT_SSE_UNMODELLED(__m256i, _mm256_set1_epi8, (char value))
TMT_SSE_UNMODELLED(__m256i, _mm256_setzero_si256, (void))
TMT_SSE_UNMODELLED(__m256i, _mm256_sub_epi8, (__m256i a, __m256i b))
TMT_SSE_UNMODELLED(__m256i, _mm256_and_si256, (__m256i a, __m256i b))
TMT_SSE_UNMODELLED(__m256i, _mm256_or_si256, (__m256i a, __m256i b))
TMT_SSE_UNMODELLED(__m256i, _mm256_cmpeq_epi8, (__m256i a, __m256i b))
TMT_SSE_UNMODELLED(__m256i, _mm256_shuffle_epi8, (__m256i table, __m256i index))
TMT_SSE_UNMODELLED(__m256i, _mm256_srli_epi16, (__m256i a, int n))
TMT_SSE_UNMODELLED(__m256i, _mm256_broadcastsi128_si256, (__m128i a))
TMT_SSE_UNMODELLED(int, _mm256_movemask_epi8, (__m256i a))
TMT_SSE_UNMODELLED(int, tmt_cbmc_cpu_supports, (const char *feature))
#define __builtin_cpu_supports(feature) tmt_cbmc_cpu_supports(feature)

#endif
