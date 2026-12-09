/*
 * Stand-in for native/parser.h when scripts/verify-pal.sh translates native/positions.c with PAL. It declares only
 * what positions.c uses, with PAL contracts. The include guard is the production header's, so the two are never
 * both read.
 */
#ifndef TMT_PARSER_H
#define TMT_PARSER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "pal.h"

/*
 * Extracted from proof/fstar/TmtPulseScan.fst, where Pulse proves that it reads source[at], source[at + 1], and
 * source[at + 2] only when at < size and size - at > 2, with size no larger than the array, that it writes
 * nothing, and that it returns true only for a separator at at, which needs at + 2 < size. This contract restates that proof and is assumed here.
 */
bool TmtPulseScan_unicode_line_separator(_array const uint8_t *source, uint32_t size, uint32_t at)
  _requires(size <= source._length)
  _ensures(!return || (at < size && size - at > 2));

bool tmt_locate_positions(_array const uint8_t *source, uint32_t size, _array const uint32_t *offsets, size_t count,
                          _array uint32_t *locations)
  _requires(source._length == size && offsets._length == count && locations._length == 2 * count)
  _requires(size < 4294967295U);

#endif
