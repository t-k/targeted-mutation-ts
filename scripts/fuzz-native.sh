#!/usr/bin/env bash
# Sanitizer and fuzzing checks of the native extractor (test/native/fuzz_targets.c).
#
#   scripts/fuzz-native.sh replay        Build both targets with AddressSanitizer and UndefinedBehaviorSanitizer and
#                                        replay the committed corpus (test/fuzz/corpus/<target>). On Linux, leak
#                                        detection is on. On macOS, where ASan has no leak checker, the corpus is
#                                        also replayed under `leaks --atExit` with an uninstrumented build.
#   scripts/fuzz-native.sh fuzz [SEC]    Run libFuzzer on each target for SEC seconds (default 60). New inputs go to
#                                        build/fuzz/corpus/<target>, crashes to build/fuzz/artifacts/<target>. Needs a
#                                        clang with libFuzzer: FUZZ_CC, else Homebrew llvm on macOS, else clang.
#   scripts/fuzz-native.sh sanity        Inject known bugs into copies of the native sources and require the replay
#                                        to fail for each, so the checks are known to bite.
#
# Environment: CC (sanitizer build, default /usr/bin/clang on macOS, clang elsewhere), FUZZ_CC, TMT_FUZZ_JOBS.
# Works with the bash 3.2 that macOS ships.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
mode=${1:-replay}
case "$(uname -s)" in Darwin) darwin=1 ;; *) darwin=0 ;; esac
if ((darwin)) && [[ -x /usr/bin/clang ]]; then default_cc=/usr/bin/clang; else default_cc=clang; fi
cc=${CC:-$default_cc}
build=$root/build/fuzz
targets="parse positions"

common=(-std=c11 -g -fno-omit-frame-pointer -Wall -Wextra -Werror -Wno-parentheses)
sanitize=(-O1 -fsanitize=address,undefined -fno-sanitize-recover=all)

log() { printf '[fuzz-native] %s\n' "$*"; }

# Compiles in the background and fails if any compilation fails. Arguments: one command per string.
pids=()
spawn() { "$@" & pids+=("$!"); }
join() {
  local failed=0 pid
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" || failed=1; done
  pids=()
  ((failed == 0)) || { log 'a compilation failed'; return 1; }
}

# The generated parser as it ships (SIMD fast paths patched in) and as extracted (scalar), from the same steps as
# scripts/build-native.mjs.
generate() {
  local out=$1
  mkdir -p "$out"
  node --input-type=module -e '
    import { basename } from "node:path";
    import { copyFileSync } from "node:fs";
    import { coldSource, simdSource } from "./scripts/native-simd-source.mjs";
    const [out, darwin] = process.argv.slice(1);
    const cold = coldSource(process.cwd(), "native/generated/Custard.c", out);
    const simd = simdSource(process.cwd(), cold, out, false);
    const supported = ["arm64", "x64"].includes(process.arch);
    if (supported && basename(simd) !== "Custard.simd.c") {
      console.error("fuzz-native: the SIMD fast paths were not patched in; the shipped build cannot be checked");
      process.exit(1);
    }
    copyFileSync(simd, `${out}/shipped.c`);
    copyFileSync(cold, `${out}/scalar.c`);
  ' "$out"
}

# Builds the targets in $2 (one flavor) from the native sources in $3 (default native/).
#   flavor: asan (standalone, sanitizers), plain (standalone, no sanitizers, for leaks), fuzz (libFuzzer).
build_flavor() {
  local flavor=$1 out=$2 native=${3:-native} compiler=$cc flags link
  case "$flavor" in
    asan) flags=("${common[@]}" "${sanitize[@]}" -DTMT_FUZZ_STANDALONE); link=("${sanitize[@]}") ;;
    plain) flags=("${common[@]}" -O1 -DTMT_FUZZ_STANDALONE); link=() ;;
    fuzz)
      compiler=$(fuzz_compiler)
      flags=("${common[@]}" -O1 -fsanitize=fuzzer-no-link,address,undefined -fno-sanitize-recover=all $(sysroot_flags "$compiler"))
      link=(-fsanitize=fuzzer,address,undefined $(sysroot_flags "$compiler"))
      ;;
  esac
  local gen=$out/gen obj=$out/obj
  rm -rf "$out"
  mkdir -p "$obj"
  # Every step checks its status: sanity calls this inside `if`, where set -e does not apply.
  generate "$gen" || return 1
  local includes=(-I "$native" -I "$native/runtime" -I native/generated)

  # The scalar build carries the prefix scalar_ on every global symbol it defines.
  local sysroot=($(sysroot_flags "$compiler"))
  "$compiler" -std=c11 -O0 -w ${sysroot[@]+"${sysroot[@]}"} "${includes[@]}" -c "$gen/scalar.c" -o "$obj/symbols-custard.o" || return 1
  "$compiler" -std=c11 -O0 -w ${sysroot[@]+"${sysroot[@]}"} "${includes[@]}" -c "$native/parser.c" -o "$obj/symbols-parser.o" || return 1
  nm -g "$obj/symbols-custard.o" "$obj/symbols-parser.o" | awk 'NF == 3 && $2 ~ /^[TDBSRC]$/ { print $3 }' |
    sed -e "s/^$( ((darwin)) && echo _ )//" | sort -u |
    awk '{ printf "#define %s scalar_%s\n", $1, $1 }' > "$gen/scalar-names.h" || return 1
  grep -q '^#define tmt_parse scalar_tmt_parse$' "$gen/scalar-names.h" || { log 'cannot rename the scalar build'; return 1; }

  spawn "$compiler" "${flags[@]}" "${includes[@]}" -c "$gen/shipped.c" -o "$obj/custard.o"
  spawn "$compiler" "${flags[@]}" "${includes[@]}" -c "$native/parser.c" -o "$obj/parser.o"
  spawn "$compiler" "${flags[@]}" "${includes[@]}" -include "$gen/scalar-names.h" -c "$gen/scalar.c" -o "$obj/scalar-custard.o"
  spawn "$compiler" "${flags[@]}" "${includes[@]}" -include "$gen/scalar-names.h" -c "$native/parser.c" -o "$obj/scalar-parser.o"
  spawn "$compiler" "${flags[@]}" "${includes[@]}" -c "$native/positions.c" -o "$obj/positions.o"
  spawn "$compiler" "${flags[@]}" "${includes[@]}" -DTMT_DISABLE_SIMD -Dtmt_locate_positions=scalar_tmt_locate_positions \
    -c "$native/positions.c" -o "$obj/scalar-positions.o"
  spawn "$compiler" "${flags[@]}" "${includes[@]}" -DTMT_FUZZ_TARGET_PARSE -c test/native/fuzz_targets.c -o "$obj/target-parse.o"
  spawn "$compiler" "${flags[@]}" "${includes[@]}" -DTMT_FUZZ_TARGET_POSITIONS -c test/native/fuzz_targets.c -o "$obj/target-positions.o"
  join || return 1
  "$compiler" ${link[@]+"${link[@]}"} "$obj/target-parse.o" "$obj/custard.o" "$obj/parser.o" \
    "$obj/scalar-custard.o" "$obj/scalar-parser.o" -o "$out/parse" || return 1
  "$compiler" ${link[@]+"${link[@]}"} "$obj/target-positions.o" "$obj/custard.o" "$obj/positions.o" \
    "$obj/scalar-positions.o" -o "$out/positions" || return 1
}

fuzz_compiler() {
  if [[ -n "${FUZZ_CC:-}" ]]; then echo "$FUZZ_CC"; return; fi
  if ((darwin)); then
    local found
    for found in /opt/homebrew/opt/llvm/bin/clang /opt/homebrew/opt/llvm@*/bin/clang /usr/local/opt/llvm/bin/clang; do
      [[ -x "$found" ]] && { echo "$found"; return; }
    done
    log 'libFuzzer needs Homebrew llvm on macOS (brew install llvm), or set FUZZ_CC' >&2
    exit 1
  fi
  echo clang
}

# Homebrew clang may pin an older SDK; point it at the current one.
sysroot_flags() {
  if ((darwin)) && [[ "$1" != /usr/bin/clang ]]; then
    local sdk
    sdk=$(xcrun --show-sdk-path)
    echo "--sysroot=$sdk -isysroot $sdk -Wno-missing-sysroot"
  fi
}

corpus() { find "test/fuzz/corpus/$1" -type f | LC_ALL=C sort; }

replay_asan() {
  local out=$1 target files
  for target in $targets; do
    files=()
    while IFS= read -r file; do files+=("$file"); done < <(corpus "$target")
    ((${#files[@]} > 0)) || { log "no corpus for $target"; exit 1; }
    # Checked explicitly: callers run this inside `if`, where set -e does not apply.
    if ! ASAN_OPTIONS="abort_on_error=1:detect_leaks=$((darwin ? 0 : 1))" \
      UBSAN_OPTIONS='print_stacktrace=1:halt_on_error=1' "$out/$target" "${files[@]}"; then
      log "$target failed"
      return 1
    fi
  done
}

# macOS: replay under leaks with an uninstrumented build (ASan replaces malloc, which leaks cannot inspect).
replay_leaks() {
  local out=$1 target files report
  for target in $targets; do
    files=()
    while IFS= read -r file; do files+=("$file"); done < <(corpus "$target")
    report=$out/leaks-$target.txt
    # leaks exits non-zero when it finds leaks; the report is checked below either way.
    MallocStackLogging=1 leaks --atExit -- "$out/$target" "${files[@]}" > "$report" 2>&1 || true
    grep -q "^fuzz_targets: replayed ${#files[@]} inputs$" "$report" || { cat "$report"; log "$target did not finish"; exit 1; }
    grep -Eq ': 0 leaks for 0 total leaked bytes\.$' "$report" || { cat "$report"; log "$target leaks memory"; exit 1; }
    log "$target: no leaks over ${#files[@]} inputs"
  done
}

case "$mode" in
  replay)
    start=$SECONDS
    build_flavor asan "$build/asan"
    log "built with AddressSanitizer and UBSan in $((SECONDS - start)) s"
    replay_asan "$build/asan"
    if ((darwin)); then
      build_flavor plain "$build/plain"
      replay_leaks "$build/plain"
    fi
    log "replay passed in $((SECONDS - start)) s"
    ;;
  fuzz)
    seconds=${2:-60}
    build_flavor fuzz "$build/libfuzzer"
    for target in $targets; do
      mkdir -p "$build/corpus/$target" "$build/artifacts/$target"
      log "fuzzing $target for $seconds s"
      "$build/libfuzzer/$target" -max_len=65536 -timeout=5 -rss_limit_mb=2048 -max_total_time="$seconds" \
        -print_final_stats=1 -artifact_prefix="$build/artifacts/$target/" \
        "$build/corpus/$target" "test/fuzz/corpus/$target"
    done
    ;;
  sanity)
    # Each mutant: file@perl substitution@what it should trip (@ separates the fields, since the edits contain |).
    # The replay must fail for every one.
    mutants=(
      'positions.c@s/target - at >= 16 && plain_ascii_block/target - at >= 15 && plain_ascii_block/@SIMD block read past the target (ASan or reference)'
      'positions.c@s/column \+= byte >= 240 \? 2 : 1;/column += byte >= 241 ? 2 : 1;/@astral column count (reference)'
      'positions.c@s/if \(byte == 13 \|\| at == 0 \|\| source\[at - 1\] != 13\) line\+\+;/if (byte == 13 || at == 0) line++;/@CR LF counted twice (reference)'
      'runtime/tmt_simd_scan.h@s/vdupq_n_u8\(226\)/vdupq_n_u8(225)/g; s/_mm_set1_epi8\(\(char\)226\)/_mm_set1_epi8((char)225)/g@SIMD scan skips U+2028 (SIMD and scalar disagree)'
      'parser.c@s/\.source = \(uint8_t \*\)source, \.size = size,/.source = (uint8_t *)source, .size = size + 1,/@parser reads one byte past the source (ASan)'
    )
    failures=0
    for entry in "${mutants[@]}"; do
      IFS='@' read -r file edit expect <<< "$entry"
      copy=$build/sanity/native
      rm -rf "$build/sanity"
      mkdir -p "$copy"
      cp -R native/. "$copy/"
      perl -0pi -e "$edit" "$copy/$file"
      if cmp -s "native/$file" "$copy/$file"; then log "mutant did not apply: $file: $edit"; exit 1; fi
      if ! build_flavor asan "$build/sanity/out" "$copy" > "$build/sanity.log" 2>&1 ||
         [[ ! -x "$build/sanity/out/parse" || ! -x "$build/sanity/out/positions" ]]; then
        cat "$build/sanity.log"; log "mutant does not build: $expect"; exit 1
      fi
      if replay_asan "$build/sanity/out" > "$build/sanity.log" 2>&1; then
        log "NOT CAUGHT: $expect"
        failures=$((failures + 1))
      else
        log "caught: $expect: $(grep -Em1 'fuzz_targets: [^r]|ERROR: AddressSanitizer|runtime error' "$build/sanity.log" || true)"
      fi
    done
    rm -rf "$build/sanity"
    ((failures == 0)) || { log "$failures mutants were not caught"; exit 1; }
    log "all ${#mutants[@]} mutants caught"
    ;;
  *)
    sed -n '2,16p' "$0"
    exit 2
    ;;
esac
