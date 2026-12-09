/*
 * The SIMD kernels that the shipped C calls, compiled from their real sources, against the scalar specification
 * that verification/smt/simd_equiv.smt2 uses:
 *   tmt_simd_scan and tmt_comment_run from native/runtime/tmt_simd_scan.h, plain_ascii_block from
 *   native/positions.c.
 * The intrinsics come from simd-model/, and the harness runs once per target (TMT_CBMC_ARCH_NEON / _SSE2). The
 * SMT proof covers the instruction semantics with a hand-transcribed model of each kernel; this harness covers the
 * transcription, because it reads the C itself. Every byte of the window is arbitrary, so the check is exhaustive.
 */
#include "tmt_cbmc_prelude.h"
#include "parser.h"

#if !(defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
#error "Select TMT_CBMC_ARCH_NEON or TMT_CBMC_ARCH_SSE2"
#endif

#include "tmt_simd_scan.h"
#include "positions.c"

static unsigned scan_spec(const uint8_t *source, uint8_t delimiter, uint8_t extra) {
  for (unsigned lane = 0; lane < 16; lane++) {
    const uint8_t byte = source[lane];
    if (byte == 13 || byte == 10 || byte == 226 || byte == delimiter || byte == extra) return lane;
  }
  return 16;
}

static unsigned comment_run_spec(const uint8_t *source, bool newline) {
  for (unsigned lane = 0; lane < 16; lane++) {
    if (source[lane] == '*' && source[lane + 1] == '/') return lane;
    if (!newline && (source[lane] == 13 || source[lane] == 10 || source[lane] == 226)) return lane;
  }
  return 16;
}

static bool plain_ascii_spec(const uint8_t *source) {
  for (unsigned lane = 0; lane < 16; lane++) {
    if (source[lane] >= 128 || source[lane] == 13 || source[lane] == 10) return false;
  }
  return true;
}

/* Exactly sized windows: a kernel that reads past the bytes its caller guarantees fails the bounds check. */
void proof_simd_scan(void) {
  uint8_t *source = malloc(16);
  __CPROVER_assume(source != NULL);
  const uint8_t delimiter = nondet_u8(), extra = nondet_u8();
  __CPROVER_assert(tmt_simd_scan(source, delimiter, extra) == scan_spec(source, delimiter, extra),
    "tmt_simd_scan returns the first sentinel lane or 16");
  free(source);
}

void proof_comment_run(void) {
  uint8_t *source = malloc(17);
  __CPROVER_assume(source != NULL);
  const bool newline = nondet_bool();
  __CPROVER_assert(tmt_comment_run(source, newline) == comment_run_spec(source, newline),
    "tmt_comment_run returns the first terminator or line break start, or 16");
  free(source);
}

void proof_plain_ascii_block(void) {
  uint8_t *source = malloc(16);
  __CPROVER_assume(source != NULL);
  __CPROVER_assert(plain_ascii_block(source) == plain_ascii_spec(source),
    "plain_ascii_block accepts exactly 16 ASCII bytes without CR or LF");
  free(source);
}
