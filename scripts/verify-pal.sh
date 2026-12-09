#!/usr/bin/env bash
# C with PAL: unbounded memory safety of the scalar tmt_locate_positions (native/positions.c, TMT_DISABLE_SIMD).
#
#   scripts/verify-pal.sh [--sanity]
#
# --sanity puts small bugs into scratch copies of the annotated function and requires F* to reject each one.
# PAL translates the C function to Pulse and F* checks it, for every input size and every offset list: each array
# access is in bounds and there is no undefined behaviour. Unsigned arithmetic is modular in C, so PAL does not
# treat its wrap-around as an error; the CBMC checks (scripts/verify-cbmc.sh) cover unsigned overflow up to their
# bounds. The SIMD block test is outside this proof: under TMT_DISABLE_SIMD it returns false and reads nothing, and
# its NEON and SSE2 forms are checked by CBMC and Z3. The callee TmtPulseScan_unicode_line_separator is F*-verified
# in proof/fstar/TmtPulseScan.fst; its contract here (verification/pal/include/parser.h) restates that proof.
#
# Environment: PAL_EXE (default: pal on PATH), PAL_HOME (default: two directories above the real pal executable's
# directory, then ~/.local/share/toolchains/pal), FSTAR_EXE (default: fstar.exe on PATH).
# Logs go to build/verify-logs/pal/.
set -euo pipefail
cd "$(dirname "$0")/.."

sanity=0
case "${1:-}" in
  '') ;;
  --sanity) sanity=1 ;;
  *) echo "Unknown option: $1 (supported: --sanity)" >&2; exit 2 ;;
esac

# macOS: the system clang finds the SDK headers.
if [[ -x /usr/bin/clang ]]; then export PATH="/usr/bin:$PATH"; fi

pal=${PAL_EXE:-$(command -v pal || true)}
[[ -n "$pal" && -x "$pal" ]] || { echo 'pal not found (set PAL_EXE)' >&2; exit 1; }
fstar=${FSTAR_EXE:-$(command -v fstar.exe || true)}
[[ -n "$fstar" && -x "$fstar" ]] || { echo 'fstar.exe not found (set FSTAR_EXE)' >&2; exit 1; }
home=${PAL_HOME:-}
if [[ -z "$home" ]]; then
  for candidate in "$(cd "$(dirname "$pal")/../share/toolchains/pal" 2>/dev/null && pwd || true)" \
    "$HOME/.local/share/toolchains/pal"; do
    if [[ -n "$candidate" && -f "$candidate/examples/pal.h" ]]; then home=$candidate; break; fi
  done
fi
[[ -n "$home" && -f "$home/examples/pal.h" && -d "$home/pulse" ]] || {
  echo 'PAL library not found (set PAL_HOME to the directory with examples/pal.h and pulse/)' >&2; exit 1; }

work=build/verify-c/pal
logs=build/verify-logs/pal
rm -rf "$work"
mkdir -p "$work/out" "$work/cache" "$logs"
cpp=${CC_PRE:-$(command -v clang || command -v cc)}

echo "[pal] $("$fstar" --version | head -n 1); PAL library: $home"
node verification/pal/positions-overlay.mjs "$work"

# The annotations must not change the C a compiler sees: compare the preprocessed copy with the original, with
# pal.h's ordinary definitions (every annotation expands to nothing). The annotations sit outside the SIMD #if
# blocks, so the scalar build and the host's SIMD build cover them. The comparison is of tokens: whitespace is
# dropped except between two word characters, where it separates tokens.
preprocess() {
  "$cpp" -E -P "$1" -Inative -Inative/generated -Inative/runtime -I"$home/examples" -include "$home/examples/pal.h" \
    "$2" 2>>"$logs/preprocess.log" | perl -0pe 's/\s+/ /g; s/ ?([^\w ]) ?/$1/g; s/ ?([^\w ]) ?/$1/g'
}
: >"$logs/preprocess.log"
for flags in -DTMT_DISABLE_SIMD -UTMT_DISABLE_SIMD; do
  if ! preprocess "$flags" native/positions.c >"$work/original.i" ||
     ! preprocess "$flags" "$work/positions.c" >"$work/overlay.i"; then
    echo "[pal] FAILED: preprocessing (log: $logs/preprocess.log)" >&2
    exit 1
  fi
  if ! grep -q 'tmt_locate_positions' "$work/original.i" || ! cmp -s "$work/original.i" "$work/overlay.i"; then
    echo "[pal] FAILED: the annotated copy is not the production function after preprocessing ($flags)" >&2
    diff "$work/original.i" "$work/overlay.i" | head -n 20 >&2 || true
    exit 1
  fi
done
echo '[pal] OK      annotated copy == native/positions.c after preprocessing (scalar and host SIMD builds)'

# translate <source> <output directory> <log>: PAL translation of the scalar build.
translate() {
  mkdir -p "$2"
  "$pal" --portable -I verification/pal/include -I "$home/examples" -DC2PULSE -DTMT_DISABLE_SIMD \
    --only-function tmt_locate_positions --only-function unicode_line_separator --only-function plain_ascii_block \
    "$1" -o "$2" >"$3" 2>&1 && ! grep -q 'severity": 1' "$2/diagnostics.json"
}

# check <output directory> <module> <log>: F* checks one generated module.
check() {
  (cd "$1" && "$fstar" --z3rlimit 30 --include "$home/pulse" --include . --cache_checked_modules \
    --cache_dir "$OLDPWD/$work/cache" "$2.fst") >"$3" 2>&1
}

start=$SECONDS
if ((sanity)); then
  # name # text in native/positions.c # replacement. Each one makes an access out of bounds for some input. A
  # mutant counts only if PAL translates it and F* then rejects it.
  mutants=(
    'offset-past-end#target > size ||#target > size + 1 ||'
    'previous-at-start#byte == 13 || at == 0 || source[at - 1]#byte == 13 || source[at - 1]'
    'block-bound#target - at >= 16#target - at >= 15'
    'separator-skip#at += 2;#at += 3;'
    'location-index#locations[2 * index + 1] = column;#locations[2 * index + 2] = column;'
  )
  failed=0
  for entry in "${mutants[@]}"; do
    IFS='#' read -r name from to <<<"$entry"
    dir=$work/mutants/$name
    mkdir -p "$dir"
    FROM=$from TO=$to perl -0pe 'BEGIN { $f = $ENV{FROM}; $t = $ENV{TO} } $n = s/\Q$f\E/$t/; END { exit($n ? 0 : 3) }' \
      "$work/positions.c" >"$dir/positions.c" || { echo "[pal] mutant $name: text not found" >&2; exit 1; }
    if ! translate "$dir/positions.c" "$dir/out" "$logs/mutant-$name-translate.log"; then
      echo "[pal] FAILED  mutant $name: PAL could not translate it (log: $logs/mutant-$name-translate.log)" >&2
      failed=1
    elif check "$dir/out" FuncImpl_tmt_locate_positions "$logs/mutant-$name.log"; then
      echo "[pal] FAILED  mutant $name: F* accepted it" >&2
      failed=1
    else
      error=$(grep -h -m 1 -A 2 'Error' "$logs/mutant-$name.log" | tr -s ' \n' ' ' | cut -c1-110 || true)
      echo "[pal] OK      mutant $name rejected: $error"
    fi
  done
  ((failed == 0)) || exit 1
  echo "[pal] all ${#mutants[@]} mutants rejected ($((SECONDS - start))s)"
  exit 0
fi

if ! translate "$work/positions.c" "$work/out" "$logs/translate.log"; then
  echo "[pal] FAILED: translation (log: $logs/translate.log)" >&2
  tail -n 20 "$logs/translate.log" >&2
  exit 1
fi

# The extracted callee has no C body here: PAL states its contract and assumes it (`assume (pure False)` in place of
# a body). That module is the trust boundary; every other module must be free of admits and assumptions.
external=$work/out/FuncImpl_TmtPulseScan_unicode_line_separator.fst
if [[ ! -f "$external" ]] || ! grep -q 'external: the contract is assumed' "$external"; then
  echo "[pal] FAILED: TmtPulseScan_unicode_line_separator is not an external declaration" >&2; exit 1
fi
echo '[pal] ASSUMED TmtPulseScan_unicode_line_separator contract (proved in proof/fstar/TmtPulseScan.fst)'
failed=0
for module in Func_plain_ascii_block FuncImpl_unicode_line_separator FuncImpl_tmt_locate_positions; do
  file=$work/out/$module.fst
  [[ -f "$file" ]] || { echo "[pal] FAILED: $module.fst was not generated" >&2; failed=1; continue; }
  if grep -n 'admit\|assume val\|assume (' "$file" >/dev/null; then
    echo "[pal] FAILED: $module contains an admit or assumption" >&2; failed=1; continue
  fi
  if check "$work/out" "$module" "$logs/$module.log"; then
    echo "[pal] OK      $module"
  else
    echo "[pal] FAILED  $module (log: $logs/$module.log)" >&2
    grep -m 5 'Error' "$logs/$module.log" >&2 || true
    failed=1
  fi
done
((failed == 0)) || exit 1
echo "[pal] tmt_locate_positions (scalar) is memory safe for every size < 2^32 - 1 and every offset list ($((SECONDS - start))s)"
