/*
 * Step lemma for the SIMD-patched scanning loops: a fast-path step equals that many iterations of the extracted
 * loop. Together with prepare-sources.mjs, which checks that the patched function is the extracted function plus
 * one block of the fixed form
 *     if (GUARD) { const unsigned skipped = CALL; if (skipped != 0U) { at += skipped; fuel -= skipped; continue; } }
 * at the top of the loop body, this gives the equivalence for sources of any length: when the block skips k bytes,
 * the extracted loop would have run k iterations that neither return nor change anything but `at += 1` and
 * `fuel -= 1`; otherwise the patched iteration is the extracted one.
 *
 * GUARD and CALL are the generated text (fast-paths.h). One iteration of the extracted loop at offset i is observed
 * by calling the extracted function with fuel 1: the iteration is a plain advance exactly when that call returns
 *   line_comment   { i + 1, any ok, false }   (a line break returns { i, true, false })
 *   block_comment  { i + 1, false, newline }  (a terminator returns { i + 2, true, newline }; a line break start
 *                                              that is a line break turns newline on)
 *   string_end     { i + 1, false, false }    (the delimiter returns { i + 1, true }, a line break { i, false },
 *                                              and an escape at i returns i or an offset of at least i + 2)
 * For each loop the harness takes any state that passes GUARD, calls the kernel, and checks for an arbitrary
 * j < k that the iteration at at + j is a plain advance, that k <= fuel, and that at + k stays inside the source.
 *
 * The source has TMT_CBMC_WINDOW bytes and `at` is arbitrary, so every length of the rest from the guard minimum
 * up to the window is covered. A plain iteration reads only its own byte, and a byte that is not plain fails the
 * check whatever follows it, so longer rests behave like the window (which also holds the two bytes of line-break
 * lookahead after the 17-byte kernel window).
 */
#include "tmt_cbmc_prelude.h"
#include "Custard.h"

#if !(defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
#error "Select TMT_CBMC_ARCH_NEON or TMT_CBMC_ARCH_SSE2"
#endif

#include "tmt_simd_scan.h"
#include "Custard.c"
#include "fast-paths.h"

#ifndef TMT_CBMC_WINDOW
#define TMT_CBMC_WINDOW 24
#endif

static TmtPulseMemory_tape window(void) {
  uint8_t *source = malloc(TMT_CBMC_WINDOW);
  __CPROVER_assume(source != NULL);
  TmtPulseMemory_tape input = { .source = source, .size = TMT_CBMC_WINDOW };
  input.private_possible = nondet_bool();
  input.capture_jsx = nondet_bool();
  input.capture_types = nondet_bool();
  input.count_only = nondet_bool();
  return input;
}

/* The common conditions on k, and an arbitrary offset of the skipped run. */
static uint32_t skipped_offset(TmtPulseMemory_tape input, uint32_t at, uint32_t fuel, unsigned skipped) {
  __CPROVER_assert(skipped <= 16U, "the kernel skips at most 16 bytes");
  __CPROVER_assert(skipped <= fuel, "the skip does not exceed the fuel");
  __CPROVER_assert(skipped <= input.size - at, "the skip stays inside the source");
  const uint32_t j = nondet_u32();
  __CPROVER_assume(j < skipped);
  return at + j;
}

void proof_step_line_comment(void) {
  const TmtPulseMemory_tape input = window();
  const uint32_t at = nondet_u32(), fuel = nondet_u32();
  __CPROVER_assume(TMT_FAST_GUARD_line_comment);
  const unsigned skipped = TMT_FAST_CALL_line_comment;
  if (skipped != 0U) {
    const uint32_t i = skipped_offset(input, at, fuel, skipped);
    const TmtPulseParser_cursor step = TmtPulseParser_line_comment(input, i, 1U);
    __CPROVER_assert(step.at == i + 1U && !step.newline, "every skipped byte is a plain line_comment iteration");
  }
  free(input.source);
}

void proof_step_block_comment(void) {
  const TmtPulseMemory_tape input = window();
  const uint32_t at = nondet_u32(), fuel = nondet_u32();
  const bool newline = nondet_bool();
  __CPROVER_assume(TMT_FAST_GUARD_block_comment);
  const unsigned skipped = TMT_FAST_CALL_block_comment;
  if (skipped != 0U) {
    const uint32_t i = skipped_offset(input, at, fuel, skipped);
    const TmtPulseParser_cursor step = TmtPulseParser_block_comment(input, i, newline, 1U);
    __CPROVER_assert(step.at == i + 1U && !step.ok && step.newline == newline,
      "every skipped byte is a plain block_comment iteration");
  }
  free(input.source);
}

void proof_step_string_end(void) {
  const TmtPulseMemory_tape input = window();
  const uint32_t at = nondet_u32(), fuel = nondet_u32();
  const uint8_t delimiter = nondet_u8();
  const bool extended = nondet_bool();
  __CPROVER_assume(TMT_FAST_GUARD_string_end);
  const unsigned skipped = TMT_FAST_CALL_string_end;
  if (skipped != 0U) {
    const uint32_t i = skipped_offset(input, at, fuel, skipped);
    const TmtPulseParser_cursor step = TmtPulseParser_string_end(input, i, delimiter, 1U, extended);
    __CPROVER_assert(step.at == i + 1U && !step.ok && !step.newline,
      "every skipped byte is a plain string_end iteration");
  }
  free(input.source);
}
