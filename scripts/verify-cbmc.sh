#!/usr/bin/env bash
# CBMC checks of the handwritten C around the extracted parser. See docs/development.md ("Verify the handwritten C")
# for what each check proves and its bounds.
#
#   scripts/verify-cbmc.sh [--no-cache] [--only <key-substring>] [--sanity]
#
# Every run is gated: CBMC first writes the formula (--dimacs) and the run stops if it has more than
# TMT_CBMC_MAX_CLAUSES clauses (default 3,000,000) or took more than TMT_CBMC_MAX_DIMACS_SECONDS (default 30) to
# build. (The largest formulas here build in 5-9 s alone and in up to 19 s with 8 jobs sharing the machine.) The output reports, per check, the bounds, the formula size, the time, and CBMC's peak memory.
# --sanity runs the checks against scratch copies of the code with small bugs put in (see `mutant` below) and
# requires every one of those runs to fail.
# Environment: CBMC_EXE, TMT_VERIFY_NOCACHE=1 (same as --no-cache), TMT_VERIFY_JOBS (default: CPU count, at most
# 8), TMT_CBMC_SOLVER (auto | builtin | kissat | cadical; auto sends the checks marked `external`, which were
# measured faster with an external solver, to kissat or cadical when one is installed).
# Logs go to build/verify-logs/cbmc/, successful results are cached in build/verify-cache/cbmc/.
set -euo pipefail
cd "$(dirname "$0")/.."

# macOS: CBMC preprocesses with the first clang on PATH; the system one finds the SDK headers.
if [[ -x /usr/bin/clang ]]; then export PATH="/usr/bin:$PATH"; fi

no_cache=${TMT_VERIFY_NOCACHE:-0}
only=''
sanity=0
while (($#)); do
  case "$1" in
    --no-cache) no_cache=1 ;;
    --only) only=${2:?--only needs a key substring}; shift ;;
    --sanity) sanity=1 ;;
    *) echo "Unknown option: $1 (supported: --no-cache, --only <key>, --sanity)" >&2; exit 2 ;;
  esac
  shift
done

cbmc=${CBMC_EXE:-$(command -v cbmc || true)}
[[ -n "$cbmc" && -x "$cbmc" ]] || { echo 'cbmc not found (brew install cbmc, or set CBMC_EXE)' >&2; exit 1; }
cpp=${CC_PRE:-$(command -v clang || command -v cc)}
cbmc_version=$("$cbmc" --version | head -n 1)
max_clauses=${TMT_CBMC_MAX_CLAUSES:-3000000}
max_dimacs_seconds=${TMT_CBMC_MAX_DIMACS_SECONDS:-30}

find_solver() {
  local name
  for name in "$@"; do
    if command -v "$name" >/dev/null 2>&1; then command -v "$name"; return 0; fi
  done
  return 1
}
external_solver=''
case "${TMT_CBMC_SOLVER:-auto}" in
  auto) external_solver=$(find_solver kissat cadical || true) ;;
  builtin) ;;
  kissat|cadical) external_solver=$(find_solver "$TMT_CBMC_SOLVER") || { echo "$TMT_CBMC_SOLVER not found" >&2; exit 1; } ;;
  *) echo "TMT_CBMC_SOLVER must be auto, builtin, kissat, or cadical" >&2; exit 2 ;;
esac

if [[ -n "${TMT_VERIFY_JOBS:-}" ]]; then
  jobs=$TMT_VERIFY_JOBS
else
  jobs=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)
  if ((jobs > 8)); then jobs=8; fi
fi

# Peak memory comes from /usr/bin/time: -l on BSD/macOS (bytes), -v on GNU (kbytes); without it none is reported.
time_mode=none
if /usr/bin/time -l true >/dev/null 2>&1; then time_mode=bsd; elif /usr/bin/time -v true >/dev/null 2>&1; then time_mode=gnu; fi

gen=build/verify-c/gen
logs=build/verify-logs/cbmc
cache=build/verify-cache/cbmc
mkdir -p "$gen" "$logs" "$cache"

# The patched functions come from the real build-time transformation, never from a hand-written copy. It takes
# about 0.1 s, so it runs every time; the result cache below is keyed on its output.
node verification/cbmc/prepare-sources.mjs "$gen"

common=(--bounds-check --pointer-check --signed-overflow-check --unwinding-assertions)
includes=(-Iverification/cbmc/simd-model -Iverification/cbmc/napi-model -Iverification/cbmc -I"$gen"
  -Inative -Inative/generated -Inative/runtime)

# key | description and bounds | harness | defines | function | CBMC flags (unwinding per loop) | solver | expect
# solver: builtin (MiniSAT) or external (kissat/cadical; only where measured faster). expect: pass or fail.
checks=()
add() { checks+=("$1|$2|$3|$4|$5|$6|$7|$8"); }

window=24     # step lemma: bytes of source around the 16/17-byte kernel window (start, fuel, and length free)
patch=18      # end-to-end patched == extracted: every source up to this many bytes (one full step, then 1-2 bytes)
prefix=3      # positions.c block lemma: arbitrary bytes before the 16-byte block

for arch in NEON SSE2; do
  a=$(printf %s "$arch" | tr A-Z a-z)
  # Kissat solves the scan kernel in 0.2 s; MiniSAT took 6 s (NEON) and 35 s (SSE2).
  add "kernel-scan-$a" "tmt_simd_scan ($arch) == scalar spec, every 16-byte window, delimiter, and extra byte" \
    verify_simd_kernels.c "-DTMT_CBMC_ARCH_$arch" proof_simd_scan "--unwindset scan_spec.0:17" external pass
  add "kernel-comment-$a" "tmt_comment_run ($arch) == scalar spec, every 17-byte window, both line states" \
    verify_simd_kernels.c "-DTMT_CBMC_ARCH_$arch" proof_comment_run "--unwindset comment_run_spec.0:17" builtin pass
  add "kernel-ascii-$a" "plain_ascii_block ($arch) == scalar spec, every 16-byte window" \
    verify_simd_kernels.c "-DTMT_CBMC_ARCH_$arch" proof_plain_ascii_block "--unwindset plain_ascii_spec.0:17" \
    builtin pass
  for fn in line_comment block_comment string_end; do
    add "step-$fn-$a" "$fn fast step ($arch) == as many extracted iterations, any source length, start, fuel" \
      verify_simd_step.c "-DTMT_CBMC_ARCH_$arch -DTMT_CBMC_WINDOW=$window" "proof_step_$fn" \
      "--unwindset TmtPulseParser_$fn.0:3 --unsigned-overflow-check" builtin pass
  done
  for fn in line_comment block_comment string_end; do
    # Measured: MiniSAT 10 s / 15 s for line/block_comment (Kissat 19 s / 23 s); string_end Kissat 64 s, CaDiCaL
    # 53 s, MiniSAT over 3 minutes.
    if [[ $fn == string_end ]]; then solver=external; else solver=builtin; fi
    add "patch-$fn-$a" "$fn patched ($arch) == extracted, every source <= $patch B (byte classes), any start/fuel/state" \
      verify_simd_patch.c "-DTMT_CBMC_ARCH_$arch -DTMT_CBMC_SOURCE_MAX=$patch" "proof_$fn" \
      "--unwindset TmtPulseParser_$fn.0:$((patch + 2)),TmtPulseParser_${fn}_simd.0:$((patch + 2)),make_source.0:$((patch + 1))" \
      "$solver" pass
  done
  # The end-to-end string_end runs with extended = false. `extended` reaches only escape_end, which both loops call
  # with the same arguments, and the step lemma takes it nondeterministic. With extended = true the nested
  # unicode_escape loop made the run exceed 20 minutes at 24, 20, and 18 bytes (verify_simd_patch.c still accepts
  # -DTMT_CBMC_EXTENDED).
  add "positions-block-$a" "positions.c block lemma ($arch): 16-byte skip == 16 scalar iterations after <= $prefix B" \
    verify_positions.c "-DTMT_CBMC_ARCH_$arch -DTMT_CBMC_PREFIX=$prefix" proof_positions_block_step \
    "--unwindset locate_scalar.0:$((prefix + 17)),locate_simd.0:$((prefix + 2)),locate_scalar.1:2,locate_simd.1:2 --unsigned-overflow-check" \
    builtin pass
  # No end-to-end positions run: crossing one block needs 17 bytes, and both builds then evaluate the 16-byte
  # test in every iteration; 17 B with one offset and byte classes built 4.1M clauses, and 18 B with two offsets
  # and free bytes took 12m45s with Kissat. The block lemma covers every length instead
  # (proof_positions_equivalence stays in verify_positions.c for runs by hand).
  add "positions-examples-$a" "positions.c scalar and SIMD ($arch) == hand-written locations (CR/LF/U+2028/UTF-8)" \
    verify_positions.c "-DTMT_CBMC_ARCH_$arch" proof_positions_examples \
    "--unwindset locate_scalar.0:24,locate_simd.0:24,locate_scalar.1:6,locate_simd.1:6,expect.0:17 --unsigned-overflow-check" \
    builtin pass
done
# The bounds are only meaningful if the fast paths are taken: these must find a counterexample.
for fn in line_comment block_comment string_end; do
  for reach in 1 2; do
    if ((reach == 1)); then what='a full 16-byte step'; else what='a partial step'; fi
    add "reach-$reach-$fn" "REACH $fn: $what occurs within $patch B (expected to fail)" \
      verify_simd_patch.c "-DTMT_CBMC_ARCH_NEON -DTMT_CBMC_SOURCE_MAX=$patch -DTMT_CBMC_REACH=$reach" "proof_$fn" \
      "--unwindset TmtPulseParser_${fn}_simd.0:$((patch + 2)),make_source.0:$((patch + 1))" builtin fail
  done
done
add reach-positions-block "REACH positions.c: the kernel accepts a block after <= $prefix B (expected to fail)" \
  verify_positions.c "-DTMT_CBMC_ARCH_NEON -DTMT_CBMC_PREFIX=$prefix -DTMT_CBMC_REACH" proof_positions_block_step \
  "--unwindset locate_scalar.0:1,locate_simd.0:1,locate_scalar.1:1,locate_simd.1:1" builtin fail
add addon-parse "addon.c parse: 64/128 reserve, one heap retry, limits, no overflow/leak/double free, any size_t" \
  verify_addon.c '' proof_parse "--unwind 2 --unsigned-overflow-check --memory-leak-check --malloc-may-fail --malloc-fail-null" \
  builtin pass
add addon-locations "addon.c locations: argument checks and locator buffers, any size_t, no leak" \
  verify_addon.c '' proof_locations "--unwind 2 --unsigned-overflow-check --memory-leak-check --malloc-may-fail --malloc-fail-null" \
  builtin pass
# parser.c sets up the tape the extracted parser runs on. The F* proofs assume `heap input`; the stubs in
# verify_parser.c check it, with binding_capacity read from the F* source so the two cannot drift apart.
binding_capacity=$(sed -n 's/^let binding_capacity : U32.t = \([0-9]*\)ul$/\1/p' proof/fstar/TmtPulseMemory.fst)
if [[ -z "$binding_capacity" ]]; then
  echo "[cbmc] cannot read binding_capacity from proof/fstar/TmtPulseMemory.fst" >&2
  exit 1
fi
# parser-glue uses --arrays-uf-always: the 2367-entry bindings and 4096-byte marks arrays took 36 s to solve with the
# default array encoding and take under 1 s this way; the parser-* mutants below show each violation is still found.
# parser-source-limit needs memchr.0:1: __CPROVER_assume does not prune symex, so without a bound CBMC unwinds the
# unreachable memchr loop over a symbolic size without end (over 10 minutes and 5 GB before it was stopped).
add parser-glue "parser.c: tape meets the F* precondition (binding_capacity bindings, zeroed marks, clamped capacity, private_possible), any capacity, sources <= 4 B" \
  verify_parser.c "-DTMT_PROOF_BINDING_CAPACITY=$binding_capacity" proof_parser_glue \
  "--unwindset memchr.0:5 --unsigned-overflow-check --arrays-uf-always" builtin pass
add parser-source-limit "parser.c: a source above TMT_SOURCE_MAX never reaches the parser, any uint32_t size" \
  verify_parser.c "-DTMT_PROOF_BINDING_CAPACITY=$binding_capacity" proof_parser_source_limit \
  "--unwindset memchr.0:1 --unsigned-overflow-check" builtin pass

# Sanity: each mutant puts a small bug into a scratch copy of the code under check (never the tree) and names the
# checks that must then fail. A check that still passes with the bug would be vacuous.
# name | file (native/... or gen/...) | text to replace (first occurrence; \n is a newline) | replacement | checks expected to fail
mutants=()
mutant() { mutants+=("$1|$2|$3|$4|$5"); }
mutant scan-neon-226 native/runtime/tmt_simd_scan.h \
  '  hits = vorrq_u8(hits, vceqq_u8(bytes, vdupq_n_u8(226)));' \
  '  hits = vorrq_u8(hits, vceqq_u8(bytes, vdupq_n_u8(225)));' 'kernel-scan-neon step-line_comment-neon'
mutant scan-neon-miss native/runtime/tmt_simd_scan.h 'lanes, vdupq_n_u8(16)));' 'lanes, vdupq_n_u8(17)));' \
  kernel-scan-neon
mutant scan-sse2-226 native/runtime/tmt_simd_scan.h \
  '  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(bytes, _mm_set1_epi8((char)226)));' \
  '  hits = _mm_or_si128(hits, _mm_cmpeq_epi8(bytes, _mm_set1_epi8((char)225)));' 'kernel-scan-sse2 step-string_end-sse2'
mutant comment-neon-slash native/runtime/tmt_simd_scan.h "vceqq_u8(next, vdupq_n_u8('/'))" \
  "vceqq_u8(next, vdupq_n_u8('*'))" 'kernel-comment-neon step-block_comment-neon'
mutant comment-sse2-slash native/runtime/tmt_simd_scan.h "_mm_cmpeq_epi8(next, _mm_set1_epi8('/'))" \
  "_mm_cmpeq_epi8(next, _mm_set1_epi8('*'))" kernel-comment-sse2
mutant ascii-neon-limit native/positions.c 'vmaxvq_u8(vorrq_u8(bytes, endings)) < 128' \
  'vmaxvq_u8(vorrq_u8(bytes, endings)) <= 128' 'kernel-ascii-neon positions-block-neon'
mutant ascii-sse2-lf native/positions.c '_mm_set1_epi8(10))' '_mm_set1_epi8(11))' 'kernel-ascii-sse2 positions-block-sse2'
mutant positions-block-column native/positions.c 'column += 16;' 'column += 15;' \
  'positions-block-neon positions-examples-neon'
mutant positions-block-bound native/positions.c 'target - at >= 16' 'target - at >= 15' 'positions-examples-sse2'
mutant positions-astral native/positions.c 'byte >= 240 ? 2 : 1' 'byte > 240 ? 2 : 1' 'positions-examples-sse2'
mutant positions-separator native/positions.c 'byte == 226 &&' 'byte == 227 &&' 'positions-examples-neon'
mutant patch-block-guard gen/patched-scans.c 'input.size - at >= 17U' 'input.size - at >= 16U' 'patch-block_comment-neon'
mutant step-block-guard gen/fast-paths.h 'input.size - at >= 17U' 'input.size - at >= 16U' 'step-block_comment-sse2'
mutant patch-line-fuel gen/patched-scans.c 'fuel >= 16U' 'fuel >= 15U' 'patch-line_comment-sse2'
mutant step-line-fuel gen/fast-paths.h 'fuel >= 16U' 'fuel >= 15U' 'step-line_comment-neon'
mutant patch-string-backslash gen/patched-scans.c 'delimiter, 92)' 'delimiter, 93)' \
  'patch-string_end-neon patch-string_end-sse2'
mutant step-string-backslash gen/fast-paths.h 'delimiter, 92)' 'delimiter, 93)' 'step-string_end-neon'
mutant addon-reserve native/addon.c '? 64 :' '? 65 :' addon-parse
mutant addon-threshold native/addon.c 'size < 16 * 1024' 'size <= 16 * 1024' addon-parse
mutant addon-retry-capacity native/addon.c 'capacity = (uint32_t)(size / 3);' 'capacity = (uint32_t)(size / 2);' addon-parse
mutant addon-retry-limit native/addon.c 'if (capacity > TMT_CANDIDATES_MAX)' 'if (capacity > TMT_CANDIDATES_MAX + 1)' \
  addon-parse
mutant addon-leak native/addon.c 'error:\n  free(output);' 'error:' addon-parse
mutant addon-size-limit native/addon.c 'size >= UINT32_MAX' 'size > UINT32_MAX' addon-locations
mutant parser-bindings native/parser.c 'bindings[2367]' 'bindings[2366]' parser-glue
mutant parser-marks native/parser.c 'memset(marks, 0, capacity);' '' parser-glue
mutant parser-clamp native/parser.c 'capacity = TMT_CANDIDATES_MAX;' 'capacity = TMT_CANDIDATES_MAX + 1;' parser-glue
mutant parser-private native/parser.c "memchr(source, '#', size)" "memchr(source, '\$', size)" parser-glue
mutant parser-conflict native/parser.c 'repeated_name.first == conflict.repeated_name.last' \
  'repeated_name.first != conflict.repeated_name.last' parser-glue
mutant parser-limit native/parser.c 'if (size > TMT_SOURCE_MAX)' 'if (size > TMT_SOURCE_MAX + 1)' parser-source-limit

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -c1-64; else shasum -a 256 | cut -c1-64; fi; }
script_digest=$(cat "$0" verification/cbmc/prepare-sources.mjs | sha256)
results=$(mktemp -d "${TMPDIR:-/tmp}/tmt-cbmc.XXXXXX")

# peak_mib <log>: CBMC's peak resident memory from /usr/bin/time's report at the end of the log.
peak_mib() {
  case "$time_mode" in
    bsd) awk '/maximum resident set size/ { printf "%d MiB", $1 / 1048576 }' "$1" ;;
    gnu) awk -F: '/Maximum resident set size/ { printf "%d MiB", $2 / 1024 }' "$1" ;;
    *) printf 'n/a' ;;
  esac
}

# run_check <id> <key> <label> <harness> <defines> <function> <flags> <solver> <expect> [<extra include dir>]:
# preflight, then one CBMC run, cached when it succeeds. Runs under `set -e` in its own subshell.
run_check() {
  local id=$1 key=$2 label=$3 harness=$4 defines=$5 fn=$6 flags=$7 solver_kind=$8 expect=$9 shadow=${10:-}
  local src="verification/cbmc/$harness" log="$logs/$id.log" solver=builtin
  local solver_flags=() search=("${includes[@]}") timer=()
  if [[ -n "$shadow" ]]; then search=(-I"$shadow" "${includes[@]}"); fi
  if [[ $solver_kind == external && -n "$external_solver" ]]; then
    solver_flags=(--external-sat-solver "$external_solver"); solver=$(basename "$external_solver")
  fi
  case "$time_mode" in bsd) timer=(/usr/bin/time -l) ;; gnu) timer=(/usr/bin/time -v) ;; esac
  # The cache key is the preprocessed source plus everything else that decides the verdict; a failed
  # preprocessing stops here instead of producing a key.
  local pre="$results/$id.i"
  # shellcheck disable=SC2086
  if ! "$cpp" -E -P "${search[@]}" $defines "$src" >"$pre" 2>"$log"; then
    echo "[cbmc] FAILED  $id: preprocessing failed (log: $log)"; return 1
  fi
  local digest
  digest=$( { printf '%s\n' "$cbmc_version" "$script_digest" "$key" "$defines" "$fn" "$flags" "$solver" "$expect" \
    "$max_clauses" "$max_dimacs_seconds"; cat "$pre"; } | sha256)
  if [[ $no_cache == 0 && -f "$cache/$id.$digest" ]]; then
    echo "[cbmc] CACHED  $label ($(cat "$cache/$id.$digest"))"; return 0
  fi

  # Preflight: build the formula only and read its size from the DIMACS header.
  local cnf="$results/$id.cnf" start=$SECONDS status=0
  # shellcheck disable=SC2086
  "$cbmc" "$src" "${search[@]}" $defines --function "$fn" "${common[@]}" $flags --dimacs --outfile "$cnf" \
    >"$log.dimacs" 2>&1 &
  echo "$!" >"$results/$id.pid"
  wait "$!" || status=$?
  local built=$((SECONDS - start)) header
  header=$(head -n 1 "$cnf" 2>/dev/null || true)
  rm -f "$cnf"
  if [[ $status != 0 || $header != 'p cnf '* ]]; then
    echo "[cbmc] FAILED  $label: building the formula failed (exit $status; log: $log.dimacs)"
    grep -E 'error|ERROR' "$log.dimacs" | head -n 5 | sed 's/^/         /' || true
    return 1
  fi
  local vars clauses size
  vars=$(printf '%s\n' "$header" | awk '{ print $3 }')
  clauses=$(printf '%s\n' "$header" | awk '{ print $4 }')
  size="$vars vars, $clauses clauses, built in ${built}s"
  if ((clauses > max_clauses || built > max_dimacs_seconds)); then
    echo "[cbmc] FAILED  $label: formula too large to run ($size; limits $max_clauses clauses, ${max_dimacs_seconds}s)"
    return 1
  fi

  start=$SECONDS
  status=0
  # shellcheck disable=SC2086
  ${timer[@]+"${timer[@]}"} "$cbmc" "$src" "${search[@]}" $defines --function "$fn" "${common[@]}" $flags \
    ${solver_flags[@]+"${solver_flags[@]}"} >"$log" 2>&1 &
  echo "$!" >"$results/$id.pid"
  wait "$!" || status=$?
  local took=$((SECONDS - start)) verdict summary
  verdict=$(grep -E '^VERIFICATION (SUCCESSFUL|FAILED)$' "$log" | tail -n 1 || true)
  summary="$size; ${took}s, $(peak_mib "$log"), $solver"
  # An expected failure must come from a property of the code. A failed unwinding assertion or a callee without a
  # body is a limit of the harness: it may come along with a real failure but never counts as one. A REACH run must
  # fail on its REACH assertion.
  local unrelated=''
  if [[ $expect == fail ]]; then
    if ! grep -E '^\[[^]]+\] .*: FAILURE$' "$log" | grep -qvE '^\[[^]]*(\.unwind\.[0-9]+|\.no-body\.[^]]*)\]'; then
      unrelated='only unwinding assertions or missing function bodies failed'
    elif [[ $key == reach-* ]] && ! grep -qE '\] line [0-9]+ REACH: .*: FAILURE$' "$log"; then
      unrelated='the REACH assertion did not fail'
    fi
  fi
  if { [[ $expect == pass && $status == 0 && $verdict == 'VERIFICATION SUCCESSFUL' ]]; } ||
     { [[ $expect == fail && $status == 10 && $verdict == 'VERIFICATION FAILED' && -z $unrelated ]]; }; then
    rm -f "$cache/$id".*
    printf '%s\n' "$summary" >"$cache/$id.$digest"
    if [[ -n "$shadow" ]]; then
      echo "[cbmc] OK      $label: fails as required ($(grep -m 1 'FAILURE' "$log" | sed 's/^ *//'); $summary)"
    else
      echo "[cbmc] OK      $label ($summary)"
    fi
    return 0
  fi
  echo "[cbmc] FAILED  $label (exit $status, expected to $expect${unrelated:+, but $unrelated}; $summary; log: $log)"
  grep -E 'FAILURE|error|ERROR' "$log" | head -n 10 | sed 's/^/         /' || true
  return 1
}

# descendants <pid>: every process below <pid>, deepest first.
descendants() {
  local child
  for child in $(ps -A -o pid= -o ppid= | awk -v parent="$1" '$2 == parent { print $1 }'); do
    descendants "$child"
    echo "$child"
  done
}

# Each job runs in its own subshell and records its exit status; an interrupted run stops every job's processes.
pids=()
cleanup() {
  local pid
  if ((${#pids[@]})); then
    for pid in "${pids[@]}"; do
      kill $(descendants "$pid") "$pid" 2>/dev/null || true
    done
  fi
  rm -rf "$results"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# reap_one: wait until any job has finished (kill -0), not the oldest one.
reap_one() {
  local i
  while true; do
    for i in "${!pids[@]}"; do
      if ! kill -0 "${pids[$i]}" 2>/dev/null; then
        wait "${pids[$i]}" || true
        unset 'pids[i]'
        if ((${#pids[@]})); then pids=("${pids[@]}"); else pids=(); fi
        return
      fi
    done
    sleep 0.2
  done
}

selected=()
schedule() {
  local id=$1
  selected+=("$id")
  while ((${#pids[@]} >= jobs)); do reap_one; done
  # `set -e` stays in force inside run_check: it is not called from a conditional.
  ( set +e; ( set -e; run_check "$@" ); echo "$?" >"$results/$id.status" ) &
  pids+=("$!")
}

find_check() {
  local check
  for check in "${checks[@]}"; do
    [[ ${check%%|*} == "$1" ]] && { printf '%s\n' "$check"; return 0; }
  done
  echo "[cbmc] unknown check $1" >&2
  return 1
}

echo "[cbmc] $cbmc_version; $jobs jobs; external solver: ${external_solver:-none}; formula limit $max_clauses clauses"
if ((sanity)); then
  scratch=build/verify-c/mutants
  rm -rf "$scratch"
  for entry in "${mutants[@]}"; do
    IFS='|' read -r name file from to targets <<<"$entry"
    from=$(printf '%b' "$from"); to=$(printf '%b' "$to")
    [[ -z "$only" || $name == *"$only"* ]] || continue
    case "$file" in gen/*) original="$gen/${file#gen/}" ;; *) original=$file ;; esac
    dir="$scratch/$name"
    mkdir -p "$dir"
    FROM=$from TO=$to perl -0pe 'BEGIN { $f = $ENV{FROM}; $t = $ENV{TO} } $n = s/\Q$f\E/$t/; END { exit($n ? 0 : 3) }' \
      "$original" >"$dir/$(basename "$file")" || { echo "[cbmc] mutant $name: '$from' not found in $file" >&2; exit 1; }
    for target in $targets; do
      IFS='|' read -r key label harness defines fn flags solver expect <<<"$(find_check "$target")"
      schedule "mutant-$name-$key" "$key" "mutant $name ($file) vs $key" "$harness" "$defines" "$fn" "$flags" \
        "$solver" fail "$dir"
    done
  done
else
  for check in "${checks[@]}"; do
    IFS='|' read -r key label harness defines fn flags solver expect <<<"$check"
    [[ -z "$only" || $key == *"$only"* ]] || continue
    schedule "$key" "$key" "$label" "$harness" "$defines" "$fn" "$flags" "$solver" "$expect"
  done
fi
while ((${#pids[@]})); do reap_one; done

if ((${#selected[@]} == 0)); then echo "[cbmc] nothing matches '$only'" >&2; exit 2; fi
failed=0
for id in "${selected[@]}"; do
  [[ -f "$results/$id.status" && $(cat "$results/$id.status") == 0 ]] || failed=$((failed + 1))
done
if ((failed)); then echo "[cbmc] $failed of ${#selected[@]} runs FAILED" >&2; exit 1; fi
if ((sanity)); then
  echo "[cbmc] all ${#selected[@]} mutant runs failed as required"
else
  echo "[cbmc] all ${#selected[@]} checks passed"
fi
