/*
 * native/positions.c: tmt_locate_positions maps sorted UTF-8 byte offsets to (line, UTF-16 column).
 *
 * The file is compiled twice into this unit: once with TMT_DISABLE_SIMD (the scalar path) and once for the target
 * selected by TMT_CBMC_ARCH_NEON / _SSE2 (the 16-byte plain_ascii_block fast path, with the intrinsics from
 * simd-model/; verify_simd_kernels.c and verification/smt/simd_equiv.smt2 cover plain_ascii_block itself).
 *
 * proof_positions_block_step: the step lemma. The two builds differ only in the SIMD build's
 * `if (target - at >= 16 && plain_ascii_block(source + at)) { at += 16; column += 16; continue; }`; in the scalar
 * build plain_ascii_block returns false. For every prefix of up to TMT_CBMC_PREFIX arbitrary bytes (which puts the
 * loop in any line/column state those bytes reach) followed by any 16 bytes the kernel accepts, both builds report
 * the location after the block as the location before it plus 16 columns on the same line. So one block step has
 * the effect of 16 scalar iterations, and the loop body reads line and column only to add to them or reset them, so
 * by induction over the blocks the builds agree on sources of any length. The kernel's acceptance is checked
 * against its scalar specification for every 16-byte input (verify_simd_kernels.c, simd_equiv.smt2).
 * With -DTMT_CBMC_REACH the lemma instead asserts that the kernel rejects every block; that run must fail.
 * proof_positions_equivalence (by hand only; 17 bytes already build 4.1M clauses): for every source of at most
 * TMT_CBMC_SOURCE_MAX bytes from the classes of byte_classes.h (every byte with -DTMT_CBMC_ALL_BYTES) and every
 * list of at most TMT_CBMC_OFFSETS offsets, both builds return the same value and, on success, write the same
 * locations. CBMC also checks every access against exactly sized buffers, and signed and unsigned overflow.
 * proof_positions_examples: fixed inputs with the expected (line, column) values written out by hand, on both
 * paths: CR, LF, CRLF split by an offset, U+2028, U+2029, 2/3/4-byte UTF-8, rejected continuation offsets,
 * unsorted offsets, offsets past the end, an offset equal to the size, and runs longer than 16 bytes.
 */
#include "tmt_cbmc_prelude.h"
#include "byte_classes.h"
#include "parser.h"

#ifndef TMT_CBMC_SOURCE_MAX
#define TMT_CBMC_SOURCE_MAX 17
#endif
#ifndef TMT_CBMC_OFFSETS
#define TMT_CBMC_OFFSETS 1
#endif
#ifndef TMT_CBMC_PREFIX
#define TMT_CBMC_PREFIX 3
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
void proof_positions_block_step(void) {
  enum { BLOCK = 16, MAX = TMT_CBMC_PREFIX + BLOCK };
  uint8_t *buffer = malloc(MAX);
  __CPROVER_assume(buffer != NULL);
  const uint32_t prefix = nondet_u32();
  __CPROVER_assume(prefix <= TMT_CBMC_PREFIX);
  /* The source ends at the end of the allocation, so a read past it is reported. */
  const uint8_t *source = buffer + (TMT_CBMC_PREFIX - prefix);
  const uint32_t size = prefix + BLOCK;
  const bool plain = plain_ascii_block_simd(source + prefix);
#if defined(TMT_CBMC_REACH)
  __CPROVER_assert(!plain, "REACH: the kernel accepts a 16-byte block");
#else
  if (plain) {
    /* One offset per call keeps each call's two loops small (outer 2 x inner <= size + 1 iterations). */
    const uint32_t before[1] = { prefix }, after[1] = { size };
    uint32_t scalar_before[2], scalar_after[2], simd_before[2], simd_after[2];
    __CPROVER_assert(locate_scalar(source, size, before, 1, scalar_before) &&
                     locate_scalar(source, size, after, 1, scalar_after) &&
                     locate_simd(source, size, before, 1, simd_before) &&
                     locate_simd(source, size, after, 1, simd_after),
                     "both builds accept the offsets around the block");
    __CPROVER_assert(scalar_after[0] == scalar_before[0] && scalar_after[1] == scalar_before[1] + BLOCK,
                     "16 scalar iterations over the block add 16 columns on the same line");
    __CPROVER_assert(simd_before[0] == scalar_before[0] && simd_before[1] == scalar_before[1] &&
                     simd_after[0] == scalar_after[0] && simd_after[1] == scalar_after[1],
                     "the SIMD build reports the same locations");
  }
#endif
  free(buffer);
}

void proof_positions_equivalence(void) {
  uint8_t *source_block = malloc(TMT_CBMC_SOURCE_MAX);
  uint32_t *offset_block = malloc(TMT_CBMC_OFFSETS * sizeof(uint32_t));
  uint32_t *scalar_block = malloc(2 * TMT_CBMC_OFFSETS * sizeof(uint32_t));
  uint32_t *simd_block = malloc(2 * TMT_CBMC_OFFSETS * sizeof(uint32_t));
  __CPROVER_assume(source_block && offset_block && scalar_block && simd_block);
#ifndef TMT_CBMC_ALL_BYTES
  for (uint32_t index = 0; index < TMT_CBMC_SOURCE_MAX; index++) {
    __CPROVER_assume(tmt_cbmc_position_class(source_block[index]));
  }
#endif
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
  /* Exactly 16 and 15 plain bytes before the offset: a block only when 16 remain. */
  expect(locate, "abcdefghijklmnop", 16, (const uint32_t[]){ 16 }, 1, (const uint32_t[]){ 1, 17 });
  expect(locate, "abcdefghijklmno", 15, (const uint32_t[]){ 15 }, 1, (const uint32_t[]){ 1, 16 });
  /* No offsets: nothing is written and the call succeeds. */
  expect(locate, "abc", 3, (const uint32_t[]){ 0 }, 0, (const uint32_t[]){ 0 });
}

void proof_positions_examples(void) {
  examples(locate_scalar);
  examples(locate_simd);
}
