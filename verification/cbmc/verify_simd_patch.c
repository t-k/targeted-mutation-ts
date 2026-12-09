/*
 * Equivalence of the SIMD-patched scanning loops with the extracted loops they replace.
 *
 * scripts/native-simd-source.mjs inserts a 16-byte fast path into TmtPulseParser_line_comment,
 * TmtPulseParser_block_comment, and TmtPulseParser_string_end of native/generated/Custard.c. Those patched
 * functions are outside the F* proof. verification/cbmc/prepare-sources.mjs runs the real transformation, checks
 * that it changed nothing else, and writes the patched functions renamed with a _simd suffix into patched-scans.c.
 * This harness compiles the extracted Custard.c and the patched functions in one unit and checks, for every input
 * up to TMT_CBMC_SOURCE_MAX bytes and every start, fuel, delimiter, and line state, that
 *   - both functions return the same cursor (at, ok, newline),
 *   - neither writes to the source (a nondeterministic byte is compared before and after), and
 *   - every read stays inside the source allocation (CBMC bounds and pointer checks, exact-size buffer).
 * The kernels come from the real native/runtime/tmt_simd_scan.h. CBMC cannot interpret NEON or SSE2 builtins, so
 * the intrinsics come from simd-model/, and the harness runs once per target (TMT_CBMC_ARCH_NEON / _SSE2).
 * verification/smt/simd_equiv.smt2 proves the same kernels equal to their scalar specification for all inputs.
 *
 * With -DTMT_CBMC_REACH=<n> the harness instead asserts that a fast-path situation never happens. The verify script
 * expects those runs to fail, which shows the bound reaches both outcomes of the fast path: a full 16-byte step and a
 * partial step. Beyond the bound, verify_simd_step.c shows each fast-path call equal to as many extracted iterations,
 * for any source length, so consecutive steps need no larger bound.
 */
#include "tmt_cbmc_prelude.h"
#include "byte_classes.h"
#include "Custard.h"

#if !(defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
#error "Select TMT_CBMC_ARCH_NEON or TMT_CBMC_ARCH_SSE2"
#endif

#include "tmt_simd_scan.h"
#include "Custard.c"

/* Count the fast-path kernel calls of the patched functions without changing their results. */
static unsigned scan_calls, full_skips, partial_skips;
static unsigned counted(unsigned skipped) {
  scan_calls++;
  if (skipped == 16U) full_skips++;
  else if (skipped != 0U) partial_skips++;
  return skipped;
}
#define tmt_simd_scan(source, delimiter, extra) counted(tmt_simd_scan(source, delimiter, extra))
#define tmt_comment_run(source, newline) counted(tmt_comment_run(source, newline))
#include "patched-scans.c"
#undef tmt_simd_scan
#undef tmt_comment_run

#ifndef TMT_CBMC_SOURCE_MAX
#define TMT_CBMC_SOURCE_MAX 18
#endif

typedef struct {
  TmtPulseMemory_tape tape;
  uint32_t probe;
  uint8_t before;
} symbolic_source;

/*
 * An exactly sized source of TMT_CBMC_SOURCE_MAX arbitrary bytes. The loops read only at and after their start
 * offset and compare the start with the size only through `at < size` and `size - at`, so a start of
 * size - r behaves like a start of 0 in an r-byte source. (escape_end passes the size as the fuel of
 * unicode_escape, but that loop meets the end of the source, where peek yields a non-digit 0, before the fuel.)
 * The arbitrary start therefore covers every source length up to the bound, and every such source still ends at
 * the end of its allocation, so an overrun is reported. A
 * symbolic allocation size would make CBMC use unbounded arrays, which grew the formula to 112M clauses.
 */
static symbolic_source make_source(enum tmt_cbmc_scanner scanner) {
  symbolic_source made;
  const uint32_t size = TMT_CBMC_SOURCE_MAX;
  uint8_t *source = malloc(size);
  __CPROVER_assume(source != NULL);
#ifndef TMT_CBMC_ALL_BYTES
  for (uint32_t index = 0; index < size; index++) __CPROVER_assume(tmt_cbmc_scan_class(scanner, source[index]));
#endif
  made.tape = (TmtPulseMemory_tape){ .source = source, .size = size };
  made.tape.private_possible = nondet_bool();
  made.tape.capture_jsx = nondet_bool();
  made.tape.capture_types = nondet_bool();
  made.tape.count_only = nondet_bool();
  made.probe = nondet_u32();
  made.before = made.probe < size ? source[made.probe] : 0U;
  scan_calls = full_skips = partial_skips = 0U;
  return made;
}

static void same_cursor(TmtPulseParser_cursor expected, TmtPulseParser_cursor actual) {
  __CPROVER_assert(expected.at == actual.at, "the patched loop stops at the same offset");
  __CPROVER_assert(expected.ok == actual.ok, "the patched loop reports the same success");
  __CPROVER_assert(expected.newline == actual.newline, "the patched loop reports the same line state");
}

/* A reachability run needs only the patched function, which halves its formula. */
#if defined(TMT_CBMC_REACH)
#define compare(expected_call, actual) ((void)(actual))
#else
#define compare(expected_call, actual) same_cursor((expected_call), (actual))
#endif

static void finish(symbolic_source *made) {
  if (made->probe < made->tape.size) {
    __CPROVER_assert(made->tape.source[made->probe] == made->before, "the source is not modified");
  }
#if defined(TMT_CBMC_REACH)
#if TMT_CBMC_REACH == 1
  __CPROVER_assert(full_skips == 0U, "REACH: a full 16-byte step");
#elif TMT_CBMC_REACH == 2
  __CPROVER_assert(partial_skips == 0U, "REACH: a partial step that stops inside the 16-byte window");
#endif
#endif
  free(made->tape.source);
}

void proof_line_comment(void) {
  symbolic_source made = make_source(TMT_CBMC_LINE_COMMENT);
  const uint32_t at = nondet_u32(), fuel = nondet_u32();
  const TmtPulseParser_cursor actual = TmtPulseParser_line_comment_simd(made.tape, at, fuel);
  compare(TmtPulseParser_line_comment(made.tape, at, fuel), actual);
  finish(&made);
}

void proof_block_comment(void) {
  symbolic_source made = make_source(TMT_CBMC_BLOCK_COMMENT);
  const uint32_t at = nondet_u32(), fuel = nondet_u32();
  const bool newline = nondet_bool();
  const TmtPulseParser_cursor actual = TmtPulseParser_block_comment_simd(made.tape, at, newline, fuel);
  compare(TmtPulseParser_block_comment(made.tape, at, newline, fuel), actual);
  finish(&made);
}

/* The string scanner calls escape_end at a backslash. Both settings of `extended` are checked. */
void proof_string_end(void) {
  symbolic_source made = make_source(TMT_CBMC_STRING_END);
  const uint32_t at = nondet_u32(), fuel = nondet_u32();
  const uint8_t delimiter = nondet_u8();
#ifndef TMT_CBMC_ALL_BYTES
  __CPROVER_assume(tmt_cbmc_scan_class(TMT_CBMC_STRING_END, delimiter));
#endif
#ifdef TMT_CBMC_EXTENDED
  const bool extended = true;
#else
  const bool extended = false;
#endif
  const TmtPulseParser_cursor actual = TmtPulseParser_string_end_simd(made.tape, at, delimiter, fuel, extended);
  compare(TmtPulseParser_string_end(made.tape, at, delimiter, fuel, extended), actual);
  finish(&made);
}
