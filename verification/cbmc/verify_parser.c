/*
 * native/parser.c, the glue between the add-on and the extracted parser. The F* proofs of TmtPulseParser_parse
 * and TmtPulseParser_lexical_duplicate assume `heap input` (proof/fstar/TmtPulseMemory.fst); this harness replaces
 * both with stubs that check that precondition on the tape parser.c builds and then return anything their
 * postconditions allow (`parse_result`, `checked_conflict` in proof/fstar/TmtPulseParser.fst).
 *
 * heap input = input_ready input ** workspace_ready input, which for C means:
 *   - source: `size` readable bytes. tmt_parse requires that of its caller, so the stub checks that the tape
 *     carries the caller's pointer and size unchanged.
 *   - bindings: exactly binding_capacity cells. TMT_PROOF_BINDING_CAPACITY is read from the F* source by
 *     scripts/verify-cbmc.sh, so a change on either side that is not made on the other fails here.
 *   - output: `capacity` writable candidates. The tape must carry the caller's buffer with a capacity no larger
 *     than the caller's (tmt_parse clamps it to TMT_CANDIDATES_MAX).
 *   - marks: `capacity` cells that satisfy marks_sound before any candidate exists, that is, none equals 1. The
 *     harness requires all of them to be 0, which is what parser.c does.
 * The tape's private_possible must be true exactly when the source holds '#': the parser records private names
 * only when it is set (TmtPulseParser.fst, record_private). That is a correctness condition, not a safety one.
 *
 * proof_parser_glue: any source of up to TMT_CBMC_SOURCE bytes, any capacity (all of uint32_t), every stub outcome.
 * proof_parser_source_limit: any size above TMT_SOURCE_MAX returns TMT_SOURCE_LIMIT without calling the parser.
 */
#include "tmt_cbmc_prelude.h"
#include <string.h>
#include "parser.h"

/* CBMC has no body for memchr on macOS; this is the C standard's definition. Reads are bounds-checked. */
void *memchr(const void *s, int c, size_t n) {
  const unsigned char *bytes = s;
  for (size_t i = 0; i < n; i++) {
    if (bytes[i] == (unsigned char)c) return (void *)(bytes + i);
  }
  return NULL;
}

#ifndef TMT_PROOF_BINDING_CAPACITY
#error "scripts/verify-cbmc.sh passes binding_capacity from proof/fstar/TmtPulseMemory.fst"
#endif
#ifndef TMT_CBMC_SOURCE
#define TMT_CBMC_SOURCE 4
#endif

static const uint8_t *caller_source;
static uint32_t caller_size;
static TmtGrammar_candidate *caller_output;
static uint32_t caller_capacity;
static bool source_has_hash;
static unsigned parse_calls, duplicate_calls;
static uint32_t parsed_count;

static void check_heap(TmtPulseMemory_tape input) {
  __CPROVER_assert(input.source == caller_source && input.size == caller_size, "the tape carries the caller's source");
  __CPROVER_assert(input.output == caller_output, "the tape carries the caller's output");
  __CPROVER_assert(input.capacity == (caller_capacity > TMT_CANDIDATES_MAX ? TMT_CANDIDATES_MAX : caller_capacity),
                   "the capacity is the caller's, clamped to TMT_CANDIDATES_MAX");
  __CPROVER_assert(__CPROVER_POINTER_OFFSET(input.bindings) == 0 &&
                   __CPROVER_OBJECT_SIZE(input.bindings) ==
                     TMT_PROOF_BINDING_CAPACITY * sizeof(TmtPulseMemory_binding_name),
                   "bindings has exactly binding_capacity cells");
  __CPROVER_assert(__CPROVER_w_ok(input.marks, input.capacity), "marks has capacity writable cells");
  const uint32_t mark = nondet_u32();
  if (mark < input.capacity) __CPROVER_assert(input.marks[mark] == 0, "marks start at 0 (marks_sound)");
  __CPROVER_assert(input.private_possible == source_has_hash, "private_possible is set exactly when '#' occurs");
}

TmtPulseParser_parser_state TmtPulseParser_parse(TmtPulseMemory_tape input, bool jsx, bool module_mode) {
  (void)jsx;
  (void)module_mode;
  parse_calls++;
  check_heap(input);
  /* parse_result: status 0 => offset = size and count <= capacity; otherwise count = 0. */
  TmtPulseParser_parser_state result;
  result.status = nondet_u32();
  result.depth = nondet_u32();
  if (result.status == 0) {
    result.offset = input.size;
    result.count = nondet_u32();
    __CPROVER_assume(result.count <= input.capacity);
  } else {
    result.offset = nondet_u32();
    result.count = 0;
  }
  parsed_count = result.count;
  return result;
}

TmtPulseParser_lexical_conflict TmtPulseParser_lexical_duplicate(TmtPulseMemory_tape input) {
  duplicate_calls++;
  check_heap(input);
  /* checked_conflict: a repeated name with a non-empty span comes with two ordered names inside the source. */
  TmtPulseParser_lexical_conflict conflict;
  conflict.first_name.first = nondet_u32();
  conflict.first_name.last = nondet_u32();
  conflict.repeated_name.first = nondet_u32();
  conflict.repeated_name.last = nondet_u32();
  conflict.checked = nondet_u32();
  if (conflict.repeated_name.first != conflict.repeated_name.last) {
    __CPROVER_assume(conflict.checked == input.size && conflict.first_name.first < conflict.first_name.last &&
                     conflict.first_name.last <= conflict.repeated_name.first &&
                     conflict.repeated_name.first < conflict.repeated_name.last &&
                     conflict.repeated_name.last <= input.size);
  }
  return conflict;
}

static bool span_inside(TmtGrammar_span span, uint32_t size) { return span.first < span.last && span.last <= size; }

void proof_parser_glue(void) {
  uint8_t source[TMT_CBMC_SOURCE] = { nondet_u8(), nondet_u8(), nondet_u8(), nondet_u8() };
  _Static_assert(TMT_CBMC_SOURCE == 4, "the initializer above lists TMT_CBMC_SOURCE bytes");
  const uint32_t size = nondet_u32();
  __CPROVER_assume(size <= TMT_CBMC_SOURCE);
  source_has_hash = (size > 0 && source[0] == '#') || (size > 1 && source[1] == '#') ||
                    (size > 2 && source[2] == '#') || (size > 3 && source[3] == '#');
  /* The caller owns `capacity` candidates; the stubs only compare pointers, so no buffer of that size is needed. */
  TmtGrammar_candidate cell;
  caller_source = source;
  caller_size = size;
  caller_output = &cell;
  caller_capacity = nondet_u32();
  const int tsx = nondet_int(), module = nondet_int();

  const tmt_result result = tmt_parse(source, size, tsx, module, caller_output, caller_capacity);

  __CPROVER_assert(parse_calls == 1, "one parser call");
  __CPROVER_assert(result.count == parsed_count, "the count is the parser's");
  if (result.status == TMT_DUPLICATE_LEXICAL) {
    __CPROVER_assert(duplicate_calls == 1, "a duplicate lexical status reads the conflict once");
    __CPROVER_assert(span_inside(result.first_name, size) && span_inside(result.repeated_name, size) &&
                     result.first_name.last <= result.repeated_name.first,
                     "a reported duplicate names two ordered spans inside the source");
  } else {
    __CPROVER_assert(duplicate_calls <= 1, "the conflict is read at most once");
  }
}

void proof_parser_source_limit(void) {
  const uint32_t size = nondet_u32();
  __CPROVER_assume(size > TMT_SOURCE_MAX);
  TmtGrammar_candidate cell;
  const tmt_result result = tmt_parse(NULL, size, 0, 1, &cell, 1);
  __CPROVER_assert(result.status == TMT_SOURCE_LIMIT && result.count == 0, "an oversized source is refused");
  __CPROVER_assert(parse_calls == 0 && duplicate_calls == 0, "an oversized source never reaches the parser");
}

#include "parser.c"
