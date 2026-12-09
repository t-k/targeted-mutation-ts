/*
 * native/positions.c: tmt_locate_positions maps sorted UTF-8 byte offsets to (line, UTF-16 column).
 *
 * The file is compiled twice into this unit: once with TMT_DISABLE_SIMD (the scalar path) and once for the target
 * selected by TMT_CBMC_ARCH_NEON / _SSE2 (the 16-byte plain_ascii_block fast path, with the intrinsics from
 * simd-model/; verify_simd_kernels.c and verification/smt/simd_equiv.smt2 cover plain_ascii_block itself).
 *
 * proof_positions_equivalence: for every source of at most TMT_CBMC_SOURCE_MAX arbitrary bytes (valid UTF-8 or
 * not) and every list of at most TMT_CBMC_OFFSETS arbitrary offsets, both paths return the same value and, on
 * success, write the same locations. CBMC also checks every access against exactly sized buffers, and signed and
 * unsigned overflow.
 * proof_positions_examples: fixed inputs with the expected (line, column) values written out by hand, on both
 * paths: CR, LF, CRLF split by an offset, U+2028, U+2029, 2/3/4-byte UTF-8, rejected continuation offsets,
 * unsorted offsets, offsets past the end, an offset equal to the size, and runs longer than 16 bytes.
 */
#include "tmt_cbmc_prelude.h"
#include "parser.h"

#ifndef TMT_CBMC_SOURCE_MAX
#define TMT_CBMC_SOURCE_MAX 20
#endif
#ifndef TMT_CBMC_OFFSETS
#define TMT_CBMC_OFFSETS 3
#endif

#define TMT_DISABLE_SIMD
#define tmt_locate_positions locate_scalar
#define plain_ascii_block plain_ascii_block_scalar
#define unicode_line_separator unicode_line_separator_scalar
#include "positions.c"
#undef tmt_locate_positions
#undef plain_ascii_block
#undef unicode_line_separator
#undef TMT_DISABLE_SIMD

#if !(defined(__aarch64__) || (defined(__x86_64__) && defined(__SSE2__)))
#error "Select TMT_CBMC_ARCH_NEON or TMT_CBMC_ARCH_SSE2"
#endif
#define tmt_locate_positions locate_simd
#define plain_ascii_block plain_ascii_block_simd
#define unicode_line_separator unicode_line_separator_simd
#include "positions.c"
#undef tmt_locate_positions
#undef plain_ascii_block
#undef unicode_line_separator

/* The one function of the extracted parser that positions.c calls. */
#include "Custard.c"

/*
 * The buffers are allocated at the bound and each array is placed at the end of its allocation, so an array of
 * any length up to the bound has an exact end and an overrun is reported. (A symbolic allocation size would make
 * CBMC use unbounded arrays.)
 */
void proof_positions_equivalence(void) {
  uint8_t *source_block = malloc(TMT_CBMC_SOURCE_MAX);
  uint32_t *offset_block = malloc(TMT_CBMC_OFFSETS * sizeof(uint32_t));
  uint32_t *scalar_block = malloc(2 * TMT_CBMC_OFFSETS * sizeof(uint32_t));
  uint32_t *simd_block = malloc(2 * TMT_CBMC_OFFSETS * sizeof(uint32_t));
  __CPROVER_assume(source_block && offset_block && scalar_block && simd_block);
  const uint32_t size = nondet_u32();
  const size_t count = nondet_size();
  __CPROVER_assume(size <= TMT_CBMC_SOURCE_MAX && count <= TMT_CBMC_OFFSETS);
  const uint8_t *source = source_block + (TMT_CBMC_SOURCE_MAX - size);
  const uint32_t *offsets = offset_block + (TMT_CBMC_OFFSETS - count);
  uint32_t *scalar = scalar_block + 2 * (TMT_CBMC_OFFSETS - count);
  uint32_t *simd = simd_block + 2 * (TMT_CBMC_OFFSETS - count);

  const bool scalar_ok = locate_scalar(source, size, offsets, count, scalar);
  const bool simd_ok = locate_simd(source, size, offsets, count, simd);
  __CPROVER_assert(scalar_ok == simd_ok, "both paths accept the same offsets");
  if (scalar_ok) {
    const size_t probe = nondet_size();
    __CPROVER_assume(probe < 2 * count);
    __CPROVER_assert(scalar[probe] == simd[probe], "both paths write the same locations");
  }
  free(source_block);
  free(offset_block);
  free(scalar_block);
  free(simd_block);
}

typedef bool (*locator)(const uint8_t *, uint32_t, const uint32_t *, size_t, uint32_t *);

/* Expected locations as (line, column) pairs; a NULL expectation means the call must return false. */
static void expect(locator locate, const char *text, uint32_t size, const uint32_t *offsets, size_t count,
                   const uint32_t *expected) {
  uint32_t locations[16];
  const bool ok = locate((const uint8_t *)text, size, offsets, count, locations);
  if (!expected) {
    __CPROVER_assert(!ok, "the offsets are rejected");
    return;
  }
  __CPROVER_assert(ok, "the offsets are accepted");
  for (size_t index = 0; index < 2 * count; index++) {
    __CPROVER_assert(locations[index] == expected[index], "the location matches the hand-written value");
  }
}

static void examples(locator locate) {
  /* CRLF split by an offset: the CR ends the line, and the LF after it does not end another one. */
  expect(locate, "ab\r\ncd", 6, (const uint32_t[]){ 0, 2, 3, 4, 6 }, 5,
    (const uint32_t[]){ 1, 1, 1, 3, 2, 1, 2, 1, 2, 3 });
  /* Lone LF and lone CR. */
  expect(locate, "a\nb", 3, (const uint32_t[]){ 2, 3 }, 2, (const uint32_t[]){ 2, 1, 2, 2 });
  expect(locate, "a\rb", 3, (const uint32_t[]){ 3 }, 1, (const uint32_t[]){ 2, 2 });
  /* LF CR LF: two line breaks. */
  expect(locate, "\n\r\nx", 4, (const uint32_t[]){ 4 }, 1, (const uint32_t[]){ 3, 2 });
  /* U+2028 and U+2029 end a line; U+20AC (also led by 0xE2) is one UTF-16 unit. */
  expect(locate, "a\xE2\x80\xA8" "b", 5, (const uint32_t[]){ 1, 4, 5 }, 3, (const uint32_t[]){ 1, 2, 2, 1, 2, 2 });
  expect(locate, "\xE2\x80\xA9", 3, (const uint32_t[]){ 3 }, 1, (const uint32_t[]){ 2, 1 });
  expect(locate, "\xE2\x82\xAC" "x", 4, (const uint32_t[]){ 3, 4 }, 2, (const uint32_t[]){ 1, 2, 1, 3 });
  /* 2-byte (U+00E9) is one unit, 4-byte (U+1F600) is two. */
  expect(locate, "\xC3\xA9" "x", 3, (const uint32_t[]){ 2, 3 }, 2, (const uint32_t[]){ 1, 2, 1, 3 });
  expect(locate, "\xF0\x9F\x98\x80" "x", 5, (const uint32_t[]){ 4, 5 }, 2, (const uint32_t[]){ 1, 3, 1, 4 });
  /* Offsets inside a code point, unsorted, or past the end are rejected; an offset equal to the size is not. */
  expect(locate, "a\xE2\x80\xA8" "b", 5, (const uint32_t[]){ 2 }, 1, NULL);
  expect(locate, "a\xE2\x80\xA8" "b", 5, (const uint32_t[]){ 3 }, 1, NULL);
  expect(locate, "\xF0\x9F\x98\x80", 4, (const uint32_t[]){ 1 }, 1, NULL);
  expect(locate, "abc", 3, (const uint32_t[]){ 2, 1 }, 2, NULL);
  expect(locate, "abc", 3, (const uint32_t[]){ 4 }, 1, NULL);
  expect(locate, "abc", 3, (const uint32_t[]){ 3 }, 1, (const uint32_t[]){ 1, 4 });
  expect(locate, "", 0, (const uint32_t[]){ 0 }, 1, (const uint32_t[]){ 1, 1 });
  /* Runs longer than 16 bytes: a plain block, a block holding a LF, and a block holding a non-ASCII byte. */
  expect(locate, "abcdefghijklmnopqrst\nb", 22, (const uint32_t[]){ 17, 20, 22 }, 3,
    (const uint32_t[]){ 1, 18, 1, 21, 2, 2 });
  expect(locate, "abcdefgh\nijklmnopqrstu", 22, (const uint32_t[]){ 20 }, 1, (const uint32_t[]){ 2, 12 });
  expect(locate, "abcdefgh\xC3\xA9ijklmnopqr", 20, (const uint32_t[]){ 18, 20 }, 2,
    (const uint32_t[]){ 1, 18, 1, 20 });
  /* No offsets: nothing is written and the call succeeds. */
  expect(locate, "abc", 3, (const uint32_t[]){ 0 }, 0, (const uint32_t[]){ 0 });
}

void proof_positions_examples(void) {
  examples(locate_scalar);
  examples(locate_simd);
}
