/*
 * native/addon.c, the Node-API entry, with every Node-API call and both parser entry points replaced by stubs.
 *
 * Each Node-API stub may fail with a non-ok status at any call. The parser stubs follow the contract of
 * native/parser.h instead of running the parser: tmt_parse returns any status with count <= capacity and requires
 * `capacity` writable candidates; tmt_locate_positions requires its buffers and returns either value.
 * ArrayBuffers belong to the JavaScript heap, so the harness releases them after the call; everything the add-on
 * allocates itself must be released by the add-on (--memory-leak-check, double free via --pointer-check).
 *
 * proof_parse checks, for every source size (all of size_t) and every stub outcome:
 *   - no parser call above TMT_SOURCE_MAX, otherwise a first call with 64 candidates below 16 KiB and 128 from
 *     16 KiB, on the stack reserve;
 *   - a second call exactly when the first reports TMT_CANDIDATE_LIMIT, with min(size / 3, TMT_CANDIDATES_MAX)
 *     candidates on a fresh heap block, and no third call;
 *   - a failed allocation or Node-API call throws and returns NULL, and a successful call does not throw;
 *   - the Uint32Array has 4 metric cells plus 8 per candidate (4 names on a duplicate lexical declaration), its
 *     cells hold the status, depth, 0, and the heap bytes, and the records are copied from the last output;
 *   - no unsigned or signed overflow in heap_bytes, length, or the byte counts, and every access in bounds.
 * proof_locations checks the argument validation of `locations` and the buffers it hands to the locator.
 */
#include "tmt_cbmc_prelude.h"
#include "node_api.h"
#include "parser.h"

/* ---- harness state -------------------------------------------------------------------------------------------- */

static uint8_t *source_data;
static size_t source_size;
static bool thrown;
static bool checking_parse;

static unsigned parse_calls;
static uint32_t parse_capacity[2];
static const TmtGrammar_candidate *parse_output[2];
static tmt_result parse_result[2];

static unsigned buffers_created;
static void *buffer_data;
static size_t buffer_bytes;
static napi_value buffer_value;
static bool typed_created;
static size_t typed_length;
static napi_value typed_value;

static size_t offsets_count;
static uint32_t *offsets_data;
static unsigned locate_calls;

/* JavaScript values are opaque handles; distinct static objects give distinct handles. */
static char buffer_handle, typed_handle, function_handle;

static napi_status maybe_fail(void) {
  return nondet_bool() ? napi_ok : napi_generic_failure;
}

/* ---- Node-API stubs ------------------------------------------------------------------------------------------- */

napi_status napi_get_cb_info(napi_env env, napi_callback_info cbinfo, size_t *argc, napi_value *argv,
                             napi_value *this_arg, void **data) {
  (void)env; (void)cbinfo; (void)argv; (void)this_arg; (void)data;
  __CPROVER_assert(__CPROVER_w_ok(argv, *argc * sizeof(napi_value)), "argv holds argc handles");
  if (maybe_fail() != napi_ok) return napi_generic_failure;
  *argc = nondet_size();
  return napi_ok;
}

napi_status napi_get_buffer_info(napi_env env, napi_value value, void **data, size_t *length) {
  (void)env; (void)value;
  if (maybe_fail() != napi_ok) return napi_invalid_arg;
  *data = source_data;
  *length = source_size;
  return napi_ok;
}

napi_status napi_get_value_bool(napi_env env, napi_value value, bool *result) {
  (void)env; (void)value;
  if (maybe_fail() != napi_ok) return napi_boolean_expected;
  *result = nondet_bool();
  return napi_ok;
}

napi_status napi_get_boolean(napi_env env, bool value, napi_value *result) {
  (void)env; (void)value; (void)result;
  return maybe_fail();
}

/* Node rejects ArrayBuffers above 2^53 - 1 bytes; a zero-length one may have no data pointer. */
#ifndef TMT_CBMC_MAX_ARRAYBUFFER
#define TMT_CBMC_MAX_ARRAYBUFFER ((size_t)1 << 53)
#endif

napi_status napi_create_arraybuffer(napi_env env, size_t byte_length, void **data, napi_value *result) {
  (void)env;
  __CPROVER_assert(buffers_created == 0U, "one ArrayBuffer per call");
  if (byte_length >= TMT_CBMC_MAX_ARRAYBUFFER || maybe_fail() != napi_ok) return napi_generic_failure;
  /*
   * With `malloc(byte_length)` CBMC 6.11 recorded an object 1/8 of the requested size when the size came from
   * `count * 2 * sizeof(uint32_t)`, and __CPROVER_w_ok failed on a correct buffer (reproduced in a 25-line
   * program). The equivalent conditional size avoids that; w_ok one byte past the end still fails, as it should.
   */
  uint8_t *made = NULL;
  if (byte_length != 0U || nondet_bool()) {
    made = malloc(byte_length == 0U ? 0U : byte_length);
    __CPROVER_assume(made != NULL);
  }
  buffers_created++;
  buffer_data = made;
  buffer_bytes = byte_length;
  buffer_value = (napi_value)&buffer_handle;
  *data = made;
  *result = buffer_value;
  return napi_ok;
}

static void check_packed_cells(size_t length);

napi_status napi_create_typedarray(napi_env env, napi_typedarray_type type, size_t length, napi_value arraybuffer,
                                   size_t byte_offset, napi_value *result) {
  (void)env;
  __CPROVER_assert(type == napi_uint32_array, "the result is a Uint32Array");
  __CPROVER_assert(arraybuffer == buffer_value && buffers_created == 1U, "it views the ArrayBuffer just created");
  __CPROVER_assert(byte_offset == 0U && length * sizeof(uint32_t) == buffer_bytes, "it covers the whole buffer");
  check_packed_cells(length);
  if (maybe_fail() != napi_ok) return napi_generic_failure;
  typed_created = true;
  typed_length = length;
  typed_value = (napi_value)&typed_handle;
  *result = typed_value;
  return napi_ok;
}

napi_status napi_get_typedarray_info(napi_env env, napi_value typedarray, napi_typedarray_type *type, size_t *length,
                                     void **data, napi_value *arraybuffer, size_t *byte_offset) {
  (void)env; (void)typedarray;
  __CPROVER_assert(arraybuffer == NULL && byte_offset == NULL, "only the type, length, and data are requested");
  if (maybe_fail() != napi_ok) return napi_invalid_arg;
  *type = (napi_typedarray_type)(nondet_bool() ? napi_uint32_array : napi_uint8_array);
  *length = offsets_count;
  *data = offsets_data;
  return napi_ok;
}

napi_status napi_create_function(napi_env env, const char *utf8name, size_t length, napi_callback cb, void *data,
                                 napi_value *result) {
  (void)env; (void)utf8name; (void)length; (void)cb; (void)data;
  if (maybe_fail() != napi_ok) return napi_generic_failure;
  *result = (napi_value)&function_handle;
  return napi_ok;
}

napi_status napi_set_named_property(napi_env env, napi_value object, const char *utf8name, napi_value value) {
  (void)env; (void)object; (void)utf8name; (void)value;
  return maybe_fail();
}

napi_status napi_throw_error(napi_env env, const char *code, const char *msg) {
  (void)env; (void)code; (void)msg;
  thrown = true;
  return napi_ok;
}

napi_status napi_throw_type_error(napi_env env, const char *code, const char *msg) {
  (void)env; (void)code; (void)msg;
  thrown = true;
  return napi_ok;
}

/* ---- parser stubs (contract of native/parser.h) --------------------------------------------------------------- */

tmt_result tmt_parse(const uint8_t *source, uint32_t size, int tsx, int module,
                     TmtGrammar_candidate *output, uint32_t capacity) {
  (void)tsx; (void)module;
  __CPROVER_assert(parse_calls < 2U, "at most two parser calls");
  __CPROVER_assert(size == source_size && source == source_data, "the parser sees the whole buffer");
  __CPROVER_assert(size <= TMT_SOURCE_MAX, "the parser is called within the source limit");
  __CPROVER_assert(capacity <= TMT_CANDIDATES_MAX, "the capacity is within the candidate limit");
  __CPROVER_assert(__CPROVER_w_ok(output, (size_t)capacity * sizeof(TmtGrammar_candidate)),
    "the output holds capacity candidates");
  tmt_result result;
  result.status = (tmt_status)nondet_int();
  __CPROVER_assume(result.status >= TMT_DONE && result.status <= TMT_DUPLICATE_LEXICAL);
  result.count = nondet_u32();
  __CPROVER_assume(result.count <= capacity);
  result.max_depth = nondet_u32();
  result.first_name.first = nondet_u32();
  result.first_name.last = nondet_u32();
  result.repeated_name.first = nondet_u32();
  result.repeated_name.last = nondet_u32();
  parse_capacity[parse_calls] = capacity;
  parse_output[parse_calls] = output;
  parse_result[parse_calls] = result;
  parse_calls++;
  return result;
}

bool tmt_locate_positions(const uint8_t *source, uint32_t size, const uint32_t *offsets, size_t count,
                          uint32_t *locations) {
  locate_calls++;
  __CPROVER_assert(size == source_size && source == source_data, "the locator sees the whole buffer");
  __CPROVER_assert(offsets == offsets_data && count == offsets_count, "the locator sees every offset");
  __CPROVER_assert(count == 0U || __CPROVER_w_ok(locations, count * 2 * sizeof(uint32_t)),
    "the locator can write two cells per offset");
  return nondet_bool();
}

/* ---- the add-on itself ---------------------------------------------------------------------------------------- */

/*
 * CBMC 6.11's built-in memcpy mis-models a copy of symbolic length to a nonzero destination offset (it reported a
 * spurious mismatch for `memcpy(cells + METRICS, records, count * 32)`). The harness checks the arguments of the
 * copy instead and trusts the C library for the copy itself.
 */
static unsigned memcpy_calls;
static void *memcpy_destination;
static const void *memcpy_source;
static size_t memcpy_bytes;
static void *tmt_cbmc_memcpy(void *destination, const void *source, size_t bytes) {
  __CPROVER_assert(__CPROVER_w_ok(destination, bytes), "the copy fits in its destination");
  __CPROVER_assert(__CPROVER_r_ok(source, bytes), "the copy reads inside its source");
  __CPROVER_assert(!__CPROVER_same_object(destination, source), "the copy does not overlap");
  memcpy_calls++;
  memcpy_destination = destination;
  memcpy_source = source;
  memcpy_bytes = bytes;
  return destination;
}
#define memcpy tmt_cbmc_memcpy
#include "addon.c"
#undef memcpy

/* Called by napi_create_typedarray, while the parser output is still alive. */
static void check_packed_cells(size_t length) {
  if (!checking_parse) return;
  const uint32_t *cells = buffer_data;
  const tmt_result *last = parse_calls ? &parse_result[parse_calls - 1U] : NULL;
  const tmt_status status = last ? last->status : TMT_SOURCE_LIMIT;
  const uint32_t count = last ? last->count : 0U;
  const bool duplicate = status == TMT_DUPLICATE_LEXICAL;
  __CPROVER_assert(length == 4U + (duplicate ? 4U : (size_t)count * 8U), "4 metric cells and 8 per candidate");
  __CPROVER_assert(cells[0] == (uint32_t)status, "cell 0 is the final status");
  __CPROVER_assert(cells[1] == (last ? last->max_depth : 0U), "cell 1 is the depth");
  __CPROVER_assert(cells[2] == 0U, "cell 2 is zero");
  __CPROVER_assert(cells[3] == (parse_calls == 2U ? parse_capacity[1] * (uint32_t)sizeof(TmtGrammar_candidate) : 0U),
    "cell 3 is the heap reserve in bytes");
  if (duplicate) {
    __CPROVER_assert(cells[4] == last->first_name.first && cells[5] == last->first_name.last &&
      cells[6] == last->repeated_name.first && cells[7] == last->repeated_name.last, "cells 4-7 are the names");
  }
  if (!duplicate && count != 0U) {
    __CPROVER_assert(memcpy_calls == 1U && memcpy_destination == cells + 4 &&
      memcpy_source == parse_output[parse_calls - 1U] && memcpy_bytes == (size_t)count * sizeof(TmtGrammar_candidate),
      "the candidate cells copy every record of the last parser output");
  } else {
    __CPROVER_assert(memcpy_calls == 0U, "nothing else is copied");
  }
}

static void release_javascript_heap(void) {
  if (buffers_created) free(buffer_data);
}

void proof_parse(void) {
  checking_parse = true;
  source_size = nondet_size();
  source_data = (uint8_t *)&buffer_handle; /* tmt_parse is a stub, so the bytes are never read */
  napi_value result = parse((napi_env)&function_handle, (napi_callback_info)&function_handle);

  __CPROVER_assert((result == NULL) == thrown, "the call either returns the array or throws");
  if (result != NULL) __CPROVER_assert(result == typed_value && typed_created, "it returns the Uint32Array");
  if (source_size > TMT_SOURCE_MAX) __CPROVER_assert(parse_calls == 0U, "no parser call above the source limit");
  if (parse_calls >= 1U) {
    __CPROVER_assert(parse_capacity[0] == (source_size < 16U * 1024U ? 64U : 128U),
      "the stack reserve is 64 below 16 KiB and 128 from 16 KiB");
  }
  if (parse_calls == 2U) {
    __CPROVER_assert(parse_result[0].status == TMT_CANDIDATE_LIMIT, "the retry follows a candidate limit");
    const size_t third = source_size / 3U;
    __CPROVER_assert(parse_capacity[1] == (third > TMT_CANDIDATES_MAX ? TMT_CANDIDATES_MAX : third),
      "the heap reserve is min(size / 3, TMT_CANDIDATES_MAX)");
    __CPROVER_assert(parse_output[1] != parse_output[0], "the retry writes to a fresh block");
  }
  if (parse_calls == 1U && result != NULL) {
    __CPROVER_assert(parse_result[0].status != TMT_CANDIDATE_LIMIT, "a candidate limit is retried");
  }
  release_javascript_heap();
}

void proof_locations(void) {
  source_size = nondet_size();
  __CPROVER_assume(source_size < TMT_CBMC_MAX_ARRAYBUFFER);
  source_data = malloc(source_size);
  offsets_count = nondet_size();
  /* A typed array's bytes fit in size_t; within that, any element count reaches the add-on. */
  __CPROVER_assume(offsets_count <= SIZE_MAX / sizeof(uint32_t));
  offsets_data = (uint32_t *)&typed_handle; /* the locator is a stub, so the offsets are never read */
  __CPROVER_assume(source_data != NULL);
  napi_value result = locations((napi_env)&function_handle, (napi_callback_info)&function_handle);

  __CPROVER_assert((result == NULL) == thrown, "the call either returns the array or throws");
  if (locate_calls) {
    __CPROVER_assert(source_size < UINT32_MAX, "the locator gets a size that fits in 32 bits");
    __CPROVER_assert(offsets_count <= SIZE_MAX / (2 * sizeof(uint32_t)), "the location bytes fit in size_t");
  }
  if (result != NULL) {
    __CPROVER_assert(locate_calls == 1U && typed_length == offsets_count * 2U, "two cells per offset");
  }
  release_javascript_heap();
  free(source_data);
}
