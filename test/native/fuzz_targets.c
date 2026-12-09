/*
 * Fuzz targets for the native extractor, built by scripts/fuzz-native.sh under AddressSanitizer and
 * UndefinedBehaviorSanitizer. Select one target with -DTMT_FUZZ_TARGET_PARSE or -DTMT_FUZZ_TARGET_POSITIONS.
 * With -DTMT_FUZZ_STANDALONE the file also gets a main() that replays the files named on the command line, each
 * read into a buffer of exactly its size, so the committed corpus runs without libFuzzer.
 *
 * Both targets link two builds of the code under test into one binary: the build that ships (the generated parser
 * with the SIMD fast paths patched in, positions.c with its SIMD block) and the scalar build (the generated parser
 * as extracted, positions.c with TMT_DISABLE_SIMD), whose global symbols carry the prefix `scalar_`. Any difference
 * between the two is reported, as is any result that breaks the properties below.
 */
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "parser.h"

#define REQUIRE(condition, message)                                                         \
  do {                                                                                      \
    if (!(condition)) {                                                                     \
      fprintf(stderr, "fuzz_targets: %s (%s:%d)\n", (message), __FILE__, __LINE__);         \
      abort();                                                                              \
    }                                                                                       \
  } while (0)

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size);

#if defined(TMT_FUZZ_TARGET_PARSE)

/*
 * Input: one flag byte (bit 0: TSX, bit 1: module), then the source. The source may be any bytes: the extractor
 * is called only on valid UTF-8, but nothing in it may read or write out of bounds on other input either.
 */

tmt_result scalar_tmt_parse(const uint8_t *source, uint32_t size, int tsx, int module,
                            TmtGrammar_candidate *output, uint32_t capacity);

typedef tmt_result (*parse_fn)(const uint8_t *, uint32_t, int, int, TmtGrammar_candidate *, uint32_t);

typedef struct {
  tmt_result result;
  TmtGrammar_candidate *candidates; /* exactly `capacity` cells, so a write past them is caught */
  uint32_t capacity;
} parsed;

static const char *const operator_text[] = { "", "<", "<=", ">", ">=" };
static const uint32_t flipped[] = { 0, 2, 1, 4, 3 };

static parsed run(parse_fn parse, const uint8_t *source, uint32_t size, int tsx, int module, uint32_t capacity) {
  parsed out = { .capacity = capacity };
  out.candidates = malloc(capacity == 0 ? 1 : capacity * sizeof(TmtGrammar_candidate));
  REQUIRE(out.candidates != NULL, "out of memory");
  out.result = parse(source, size, tsx, module, out.candidates, capacity);
  return out;
}

static void check_span(TmtGrammar_span span, uint32_t size, const char *message) {
  REQUIRE(span.first <= span.last && span.last <= size, message);
}

static void check(const uint8_t *source, uint32_t size, const parsed *run) {
  const tmt_result r = run->result;
  REQUIRE(r.status <= TMT_DUPLICATE_LEXICAL, "unknown status");
  REQUIRE(r.count <= run->capacity, "more candidates than capacity");
  if (r.status == TMT_DUPLICATE_LEXICAL) {
    check_span(r.first_name, size, "first lexical name outside the source");
    check_span(r.repeated_name, size, "repeated lexical name outside the source");
  }
  if (r.status != TMT_DONE) return;
  for (uint32_t i = 0; i < r.count; i++) {
    const TmtGrammar_candidate c = run->candidates[i];
    REQUIRE(c.original >= 1 && c.original <= 4, "unknown operator");
    REQUIRE(c.replacement == flipped[c.original], "replacement is not the flipped operator");
    check_span(c.left, size, "left operand outside the source");
    check_span(c.edit, size, "edit outside the source");
    check_span(c.right, size, "right operand outside the source");
    REQUIRE(c.left.last <= c.edit.first && c.edit.last <= c.right.first, "operands overlap the operator");
    const size_t length = strlen(operator_text[c.original]);
    REQUIRE(c.edit.last - c.edit.first == length && memcmp(source + c.edit.first, operator_text[c.original], length) == 0,
            "edit span does not hold the operator");
  }
}

static bool same(const parsed *a, const parsed *b) {
  const tmt_result x = a->result, y = b->result;
  if (x.status != y.status || x.count != y.count || x.max_depth != y.max_depth) return false;
  if (memcmp(&x.first_name, &y.first_name, sizeof(x.first_name)) != 0) return false;
  if (memcmp(&x.repeated_name, &y.repeated_name, sizeof(x.repeated_name)) != 0) return false;
  return x.count == 0 || memcmp(a->candidates, b->candidates, x.count * sizeof(TmtGrammar_candidate)) == 0;
}

/*
 * The parser makes one pass and stops at the first reason to decline. A run that does not reach the candidate limit
 * therefore gives the result of the largest capacity. A run that reaches it may hide a later reason to decline (an
 * unsupported construct after the first `capacity` candidates): both statuses send the source to the TypeScript
 * fallback, so only the recorded reason differs. When the largest capacity parses the whole source, the limit is
 * reported exactly when the candidates do not fit.
 */
static void check_capacity(const parsed *limited, const parsed *full) {
  if (limited->result.status != TMT_CANDIDATE_LIMIT) {
    REQUIRE(same(limited, full), "a run below the candidate limit differs from the largest capacity");
  } else {
    REQUIRE(limited->result.count <= limited->capacity, "more candidates than capacity at the limit");
    if (full->result.status == TMT_DONE) {
      REQUIRE(full->result.count > limited->capacity, "the limit was reported although every candidate fits");
    }
  }
}

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
  if (size == 0 || size - 1 > TMT_SOURCE_MAX) return 0;
  const int tsx = data[0] & 1, module = (data[0] >> 1) & 1;
  const uint8_t *source = data + 1;
  const uint32_t length = (uint32_t)(size - 1);

  /* The largest capacity, in the shipped and the scalar build. */
  parsed full = run(tmt_parse, source, length, tsx, module, TMT_CANDIDATES_MAX);
  check(source, length, &full);
  parsed scalar = run(scalar_tmt_parse, source, length, tsx, module, TMT_CANDIDATES_MAX);
  REQUIRE(same(&full, &scalar), "the SIMD and scalar builds disagree");

  /* The sequence of native/addon.c: a reserve of 64 (128 from 16 KiB), then one retry with min(size / 3, 4096). */
  parsed reserve = run(tmt_parse, source, length, tsx, module, length < 16 * 1024 ? 64 : 128);
  check(source, length, &reserve);
  parsed final = reserve;
  bool retried = false;
  if (reserve.result.status == TMT_CANDIDATE_LIMIT) {
    uint32_t capacity = length / 3;
    if (capacity > TMT_CANDIDATES_MAX) capacity = TMT_CANDIDATES_MAX;
    final = run(tmt_parse, source, length, tsx, module, capacity);
    check(source, length, &final);
    retried = true;
  }
  check_capacity(&reserve, &full);
  if (retried) check_capacity(&final, &full);

  if (retried) free(final.candidates);
  free(reserve.candidates);
  free(scalar.candidates);
  free(full.candidates);
  return 0;
}

#elif defined(TMT_FUZZ_TARGET_POSITIONS)

/*
 * Input: one byte with the number of offsets n (low 4 bits) and whether to sort them (bit 7 clear), then 2n bytes
 * of little-endian offsets taken modulo size + 1, then the source. tmt_locate_positions requires valid UTF-8, so
 * other sources are skipped. Unsorted offsets and offsets inside a character must be rejected by every build.
 */

bool scalar_tmt_locate_positions(const uint8_t *source, uint32_t size, const uint32_t *offsets, size_t count,
                                 uint32_t *locations);

/* Strict UTF-8 (no overlong forms, no surrogates, nothing above U+10FFFF). Returns the length or 0. */
static uint32_t decode(const uint8_t *s, uint32_t size, uint32_t at, uint32_t *code_point) {
  const uint8_t b = s[at];
  if (b < 0x80) { *code_point = b; return 1; }
  uint32_t length, cp, min;
  if (b >= 0xc2 && b <= 0xdf) { length = 2; cp = b & 0x1f; min = 0x80; }
  else if (b >= 0xe0 && b <= 0xef) { length = 3; cp = b & 0x0f; min = 0x800; }
  else if (b >= 0xf0 && b <= 0xf4) { length = 4; cp = b & 0x07; min = 0x10000; }
  else return 0;
  if (size - at < length) return 0;
  for (uint32_t i = 1; i < length; i++) {
    if ((s[at + i] & 0xc0) != 0x80) return 0;
    cp = (cp << 6) | (s[at + i] & 0x3f);
  }
  if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return 0;
  *code_point = cp;
  return length;
}

/*
 * The reference: lines end at CR, LF, CR LF, U+2028 and U+2029; columns count UTF-16 code units from 1. Written
 * from that description, not from positions.c.
 */
static bool reference(const uint8_t *s, uint32_t size, const uint32_t *offsets, size_t count, uint32_t *locations) {
  uint32_t at = 0, line = 1, column = 1, previous = 0;
  for (size_t i = 0; i < count; i++) {
    const uint32_t target = offsets[i];
    if (target < previous || target > size || (target < size && (s[target] & 0xc0) == 0x80)) return false;
    previous = target;
    while (at < target) {
      uint32_t cp = 0;
      const uint32_t length = decode(s, size, at, &cp);
      REQUIRE(length != 0, "the reference met invalid UTF-8 after validation");
      if (cp == '\r' || cp == 0x2028 || cp == 0x2029 || (cp == '\n' && (at == 0 || s[at - 1] != '\r'))) {
        line++;
        column = 1;
      } else if (cp == '\n') {
        column = 1;
      } else {
        column += cp >= 0x10000 ? 2 : 1;
      }
      at += length;
    }
    locations[2 * i] = line;
    locations[2 * i + 1] = column;
  }
  return true;
}

static int compare_offsets(const void *a, const void *b) {
  const uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
  return (x > y) - (x < y);
}

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
  if (size == 0) return 0;
  const size_t count = data[0] & 0x0f;
  const bool sorted = (data[0] & 0x80) == 0;
  if (size < 1 + 2 * count || size - 1 - 2 * count > TMT_SOURCE_MAX) return 0;
  const uint8_t *source = data + 1 + 2 * count;
  const uint32_t length = (uint32_t)(size - 1 - 2 * count);
  for (uint32_t at = 0; at < length;) {
    uint32_t cp;
    const uint32_t step = decode(source, length, at, &cp);
    if (step == 0) return 0;
    at += step;
  }

  uint32_t offsets[16];
  for (size_t i = 0; i < count; i++) {
    offsets[i] = (uint32_t)(data[1 + 2 * i] | (data[2 + 2 * i] << 8)) % (length + 1);
  }
  if (sorted) qsort(offsets, count, sizeof(offsets[0]), compare_offsets);

  /* Exactly 2 * count cells each (one when count is 0), so a write past the end is caught. */
  const size_t cells = count == 0 ? 1 : 2 * count;
  uint32_t *expected = malloc(cells * sizeof(uint32_t));
  uint32_t *simd = malloc(cells * sizeof(uint32_t));
  uint32_t *scalar = malloc(cells * sizeof(uint32_t));
  REQUIRE(expected != NULL && simd != NULL && scalar != NULL, "out of memory");
  const bool accepted = reference(source, length, offsets, count, expected);
  REQUIRE(tmt_locate_positions(source, length, offsets, count, simd) == accepted,
          "the SIMD build and the reference disagree on accepting the offsets");
  REQUIRE(scalar_tmt_locate_positions(source, length, offsets, count, scalar) == accepted,
          "the scalar build and the reference disagree on accepting the offsets");
  if (accepted) {
    REQUIRE(memcmp(simd, expected, 2 * count * sizeof(uint32_t)) == 0, "the SIMD build and the reference disagree");
    REQUIRE(memcmp(scalar, expected, 2 * count * sizeof(uint32_t)) == 0, "the scalar build and the reference disagree");
  }
  free(scalar);
  free(simd);
  free(expected);
  return 0;
}

#else
#error "Select TMT_FUZZ_TARGET_PARSE or TMT_FUZZ_TARGET_POSITIONS"
#endif

#if defined(TMT_FUZZ_STANDALONE)
int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    FILE *file = fopen(argv[i], "rb");
    REQUIRE(file != NULL, "cannot open an input");
    REQUIRE(fseek(file, 0, SEEK_END) == 0, "cannot size an input");
    const long size = ftell(file);
    REQUIRE(size >= 0 && fseek(file, 0, SEEK_SET) == 0, "cannot size an input");
    uint8_t *bytes = malloc(size == 0 ? 1 : (size_t)size);
    REQUIRE(bytes != NULL, "out of memory");
    REQUIRE(fread(bytes, 1, (size_t)size, file) == (size_t)size, "cannot read an input");
    fclose(file);
    LLVMFuzzerTestOneInput(bytes, (size_t)size);
    free(bytes);
  }
  printf("fuzz_targets: replayed %d inputs\n", argc - 1);
  return 0;
}
#endif
