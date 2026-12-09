#!/usr/bin/env bash
# Z3 (QF_BV) proofs that the NEON and SSE2 kernels equal their scalar specification for every input.
# Each (check-sat) in verification/smt/*.smt2 is preceded by an (echo "<theorem>") and must answer unsat.
#
#   scripts/verify-smt.sh [--sanity]
#
# --sanity puts small bugs into scratch copies of the kernel models and requires each to break a theorem.
# Environment: Z3_EXE. Logs go to build/verify-logs/smt/.
set -euo pipefail
cd "$(dirname "$0")/.."

sanity=0
case "${1:-}" in
  '') ;;
  --sanity) sanity=1 ;;
  *) echo "Unknown option: $1 (supported: --sanity)" >&2; exit 2 ;;
esac

z3=${Z3_EXE:-$(command -v z3 || true)}
[[ -n "$z3" && -x "$z3" ]] || { echo 'z3 not found (brew install z3, or set Z3_EXE)' >&2; exit 1; }
logs=build/verify-logs/smt
mkdir -p "$logs"
echo "[smt] $("$z3" --version)"

# run_model <model> <log>: prints one line per theorem; sets `proved` (unsat), `refuted` (sat), `answered`, and
# `expected`, and returns z3's exit status.
run_model() {
  local model=$1 log=$2 status=0 theorem answer
  expected=$(grep -c '^(check-sat)' "$model")
  proved=0
  refuted=0
  answered=0
  "$z3" -smt2 "$model" >"$log" 2>&1 || status=$?
  # The output alternates the echoed theorem and its answer.
  while IFS= read -r theorem && IFS= read -r answer; do
    answered=$((answered + 1))
    if [[ $answer == unsat ]]; then
      echo "[smt] OK      $theorem (all inputs)"
      proved=$((proved + 1))
    else
      [[ $answer == sat ]] && refuted=$((refuted + 1))
      echo "[smt] FAILED  $theorem: $answer"
    fi
  done <"$log"
  return "$status"
}

if ((sanity)); then
  # name | text in a kernel model (not in a specification) | replacement
  mutants=(
    'scan-e2|(eq8 b #xe2)) (eq8 b delimiter)|(eq8 b #xe3)) (eq8 b delimiter)'
    'comment-slash|(eq8 next #x2f)|(eq8 next #x2e)'
    'ascii-lf|(bvor b (bvor (eq8 b #x0d) (eq8 b #x0a)))|(bvor b (bvor (eq8 b #x0d) (eq8 b #x0b)))'
    'sse-first-empty|(ite (= m #x0000) #x10 (ctz16 m))|(ite (= m #x0000) #x0f (ctz16 m))'
  )
  scratch=build/verify-c/smt-mutants
  rm -rf "$scratch"
  mkdir -p "$scratch"
  failed=0
  for entry in "${mutants[@]}"; do
    IFS='|' read -r name from to <<<"$entry"
    FROM=$from TO=$to perl -0pe 'BEGIN { $f = $ENV{FROM}; $t = $ENV{TO} } $n = s/\Q$f\E/$t/; END { exit($n ? 0 : 3) }' \
      verification/smt/simd_equiv.smt2 >"$scratch/$name.smt2" || { echo "[smt] mutant $name: text not found" >&2; exit 1; }
    status=0
    run_model "$scratch/$name.smt2" "$logs/mutant-$name.log" >"$logs/mutant-$name.summary" || status=$?
    # Caught means a counterexample: z3 finished, answered every theorem, and at least one answer is sat. An error,
    # a crash, or unknown is not a catch.
    if ((status == 0 && answered == expected && refuted > 0)); then
      echo "[smt] OK      mutant $name breaks: $(grep -m 1 FAILED "$logs/mutant-$name.summary" | sed 's/^\[smt\] FAILED  //')"
    else
      echo "[smt] FAILED  mutant $name: no counterexample (z3 exit $status, $answered of $expected answered, $refuted sat)" >&2
      failed=1
    fi
  done
  ((failed == 0)) || exit 1
  echo "[smt] all ${#mutants[@]} mutants break a theorem"
  exit 0
fi

failed=0
for model in verification/smt/*.smt2; do
  name=$(basename "$model" .smt2)
  start=$SECONDS
  status=0
  run_model "$model" "$logs/$name.log" || status=$?
  if ((status != 0 || proved != expected)); then
    echo "[smt] FAILED  $model: $proved of $expected theorems proved (z3 exit $status; log: $logs/$name.log)" >&2
    failed=1
  else
    echo "[smt] $model: $proved theorems in $((SECONDS - start))s"
  fi
done
if ((failed)); then exit 1; fi
