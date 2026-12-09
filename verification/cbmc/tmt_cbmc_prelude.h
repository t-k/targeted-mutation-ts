/*
 * Common prelude of the CBMC harnesses. It includes every system header the production sources need, and only then
 * selects the SIMD target, so both the NEON and the SSE2 forms are checked on any host:
 *   -DTMT_CBMC_ARCH_NEON   take the __aarch64__ branches (arm_neon.h comes from simd-model/)
 *   -DTMT_CBMC_ARCH_SSE2   take the __x86_64__ && __SSE2__ branches (emmintrin.h / immintrin.h from simd-model/)
 *   neither               leave the host macros alone (for harnesses that use TMT_DISABLE_SIMD only)
 * The system headers are complete before the target macros change, so their contents do not depend on the choice.
 */
#ifndef TMT_CBMC_PRELUDE_H
#define TMT_CBMC_PRELUDE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#undef memcpy
#undef memmove
#undef memset
#undef memchr

#if defined(TMT_CBMC_ARCH_NEON) && defined(TMT_CBMC_ARCH_SSE2)
#error "Select one SIMD target"
#elif defined(TMT_CBMC_ARCH_NEON)
#undef __x86_64__
#undef __SSE2__
#ifndef __aarch64__
#define __aarch64__ 1
#endif
#define TMT_CBMC_ARCH_NAME "neon"
#elif defined(TMT_CBMC_ARCH_SSE2)
#undef __aarch64__
#ifndef __x86_64__
#define __x86_64__ 1
#endif
#ifndef __SSE2__
#define __SSE2__ 1
#endif
#define TMT_CBMC_ARCH_NAME "sse2"
#endif

uint8_t nondet_u8(void);
uint32_t nondet_u32(void);
size_t nondet_size(void);
bool nondet_bool(void);
int nondet_int(void);

#endif
