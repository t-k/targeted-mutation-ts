/*
 * Byte-class abstraction for the bounded end-to-end harnesses.
 *
 * The code under check compares source bytes only with the constants below (or with ranges that one member of each
 * class represents), so restricting every byte to one representative per class keeps every branch reachable while
 * the solver sees about 4 free bits per byte instead of 8. The kernels themselves are checked for every byte value
 * (verify_simd_kernels.c and verification/smt/simd_equiv.smt2), and the step lemma (verify_simd_step.c) takes every
 * byte free, so the abstraction applies only to these bounded end-to-end runs.
 */
#ifndef TMT_CBMC_BYTE_CLASSES_H
#define TMT_CBMC_BYTE_CLASSES_H

#include <stdbool.h>
#include <stdint.h>

/*
 * The scanners, one class set each. Every set has the line terminators CR, LF, and U+2028/U+2029 (E2 80 A8/A9,
 * where E2 is also a non-terminator lead byte when the rest differs) and one other byte (`a`). block_comment adds
 * the terminator bytes `*` and `/`. string_end (extended = false) adds the escape `\`, the two quotes (one of them
 * is the delimiter), `0` and a decimal digit (`\0` is an escape only before a non-digit), and one simple escape
 * letter (`n`).
 */
enum tmt_cbmc_scanner { TMT_CBMC_LINE_COMMENT, TMT_CBMC_BLOCK_COMMENT, TMT_CBMC_STRING_END };

static bool tmt_cbmc_scan_class(enum tmt_cbmc_scanner scanner, uint8_t b) {
  const bool common = b == 'a' || b == 13 || b == 10 || b == 0xE2 || b == 0x80 || b == 0xA8 || b == 0xA9;
  switch (scanner) {
    case TMT_CBMC_LINE_COMMENT: return common;
    case TMT_CBMC_BLOCK_COMMENT: return common || b == '*' || b == '/';
    default: return common || b == '\\' || b == '"' || b == '\'' || b == '0' || b == '1' || b == 'n';
  }
}

/*
 * positions.c: plain ASCII (`a`, which also stands for every byte below 128 other than CR and LF), CR, LF, the
 * U+2028/U+2029 bytes, a continuation byte (80, A8, A9), a 2-byte lead (C3), a 3-byte lead (E2), and a 4-byte lead
 * (F0, the class of every byte >= 240).
 */
static bool tmt_cbmc_position_class(uint8_t b) {
  return b == 'a' || b == 13 || b == 10 || b == 0xE2 || b == 0x80 || b == 0xA8 || b == 0xA9 || b == 0xC3 ||
         b == 0xF0;
}

#endif
