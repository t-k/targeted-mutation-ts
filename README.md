# targeted-mutation

[![npm](https://img.shields.io/npm/v/targeted-mutation.svg)](https://www.npmjs.com/package/targeted-mutation)
[![CI](https://github.com/t-k/targeted-mutation-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/t-k/targeted-mutation-ts/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Targeted mutation testing for JavaScript and TypeScript**: `targeted-mutation` finds the tests your suite is missing. It watches the values your tests actually pass through comparisons, tries the smallest wrong implementation those values cannot tell apart from yours, and prints the test that would catch it.

## Quick start

1. Run `npx targeted-mutation doctor` from your project root.
2. Copy and run the command under **Start with**.
3. Add `--format text` for human-readable output when piping or redirecting. Both commands default to JSON when stdout is not a TTY.

> Other languages: [Rust](https://github.com/t-k/targeted-mutation) · [Go](https://github.com/t-k/targeted-mutation-go) · [Kotlin](https://github.com/t-k/targeted-mutation-kotlin) · [F\* and Pulse](https://github.com/t-k/targeted-mutation-fstar) · [Python](https://github.com/t-k/targeted-mutation-python) · [Swift](https://github.com/t-k/targeted-mutation-swift) · [C](https://github.com/t-k/targeted-mutation-c)

```ts
export const isAdult = (age: number) => age >= 18;
// tests check isAdult(20) and isAdult(10)
```

```text
src/cart.ts:15:45  survived  comparison-boundary/v1: >= -> >
src/cart.ts:15:45  survived  comparison-threshold/v1: replace with 17

Test gaps:
INPUT GAP src/cart.ts:15:45
  operands (18, 18): original true, edited false
  suggested test: expect(isAdult(18)).toBe(true)
INPUT GAP src/cart.ts:15:45
  operands (17, 18): original false, edited true
  suggested test: expect(isAdult(17)).toBe(false)
```

A conventional mutation run replaces `>=` with `>` or `<`. It does not try `age >= 17`, the nearest implementation that the inputs 10 and 20 leave open. The [shipping threshold experiment](docs/development.md#shipping-threshold-experiment) compares both approaches on the same suite.

## Why Targeted Mutation Testing?

Conventional mutation testing treats the test suite as a black box: it enumerates fixed syntactic templates (`>=` → `>`, `+` → `-`, `{ ... }` → `{}`), re-runs tests against every mutant, and returns a list of survivors. That architecture carries three structural limits that Targeted Mutation Testing addresses directly by recording runtime operand observations during the baseline run:

- **Finds value-level gaps that syntactic mutators structurally miss.** Fixed syntactic templates cannot cover a numeric or value space. In the [shipping threshold experiment](docs/development.md#shipping-threshold-experiment), tests with ¥4,800 and ¥5,000 kill 100% of StrykerJS mutants on `yen >= 5000`, yet `yen >= 4999` still passes. By observing the actual operands flowing through comparisons, Targeted Mutation Testing computes the closed interval of observationally feasible thresholds (or variable-RHS margins) and synthesizes the nearest undistinguished alternative directly—producing a single boundary witness that rules out every feasible wrong threshold on that side.
- **Disambiguates `survived` along the RIPR model.** A conventional `survived` verdict conflates two different failures: no test reached a state infection, or infection occurred but was never revealed by an assertion. Because runtime operands are recorded, Targeted Mutation Testing separates **`INPUT GAP`** (no test passed a distinguishing input, naming the exact missing input) from **`ASSERTION GAP`** (naming the exact test whose input diverged at the expression without failing, with concrete assertion suggestions via `--suggest-assertions`).
- **Reduces cost algorithmically, not just by parallelizing runs.** Rather than paying `O(M · T)` re-executions across blind syntactic mutants, Targeted Mutation Testing shrinks the candidate set, skips provably identical deterministic comparison trials via `tmt-decide` (extracted from Lean 4 proofs), and amortizes Vitest 4 and 5 worker startup:

| Cost dimension | Conventional | Targeted Mutation Testing |
|---|---|---|
| Threshold gap search (width `W`) | Not searched (`O(W · T)` by enumeration) | **`O(1)`** trial (synthesized from observed operand extrema) |
| Deterministic comparison trials (`M`) | `O(M · T)` (re-runs every mutant) | **`O(M_div · T)`** (`tmt-decide` skips provably identical trials) |
| Runner/environment setup (`S`) | `O(M · (S + T))` (isolated re-runs) | **`O(S + M · T)`** (in-worker Vitest and warm Playwright sessions; [3–6× faster](docs/performance.md#mutation-runs-compared-with-strykerjs) on `--mutators full`) |
- **Focuses on unguarded behavior, not syntactic noise.** Combining value-aware semantic rules with diff-level reversion (`--since REV --undo-changes`, down to individual added `&&`/`||` terms and object properties) tests the degrees of freedom your suite actually leaves open.
- **Makes mutation testing practical even for E2E tests.** By focusing on targeted mutants and keeping Playwright's `webServer` and browser warm across trials, mutation testing becomes practical for Playwright E2E suites as well as unit tests.

![Classic Mutation Testing vs. Targeted Mutation Testing](docs/classic-vs-targeted.svg)

## How it works (and how it differs from conventional mutation testing)

During the baseline run, `targeted-mutation` records the runtime values flowing through your code, synthesizes the smallest undistinguished edits from those observations, and classifies every survivor into an actionable test gap.

![How targeted-mutation works](docs/how-it-works.svg)

| Capability | Conventional mutation testing | `targeted-mutation` |
|------------|-------------------------------|---------------------|
| Mutant generation | Fixed syntactic templates only | Observation-guided synthesis (nearest open integer threshold and variable-RHS margin via Lean 4) + 25 value-aware semantic rules (spread property drop, `startsWith`/`endsWith` to `includes`, `replace`/`replaceAll`, clamp bounds, literal-set pruning, `??`/`\|\|`, `finally` cleanup drop, etc.) |
| Survivor diagnosis | `survived` (developer must investigate manually) | Separates **`INPUT GAP`** (no test passed a distinguishing input, naming the exact missing input) from **`ASSERTION GAP`** (names the exact test that had the input and asserted nothing) |
| Assertion guidance | None | `--suggest-assertions` runs weak calls, weak `expect(...)` expressions, and end-of-test local state snapshots (Proxy stores, DOM elements, callback variables) in a warm Vitest session and prints concrete assertions (`expect(res.fee).toBe(600)`, `expect(store.dirty).toBe(true)`, `expect(container.children[0].style.transform).toBe("translateY(20px)")`) |
| Diff-based testing | Mutate changed lines only | `--since REV --undo-changes` also reverts each changed Git hunk and independent AST sub-hunk (added `&&`/`\|\|` terms, added object properties) to find `UNTESTED CHANGE` |
| Deterministic replay | Re-executes every mutant | `--deterministic` skips eligible comparison trials whose recorded safe-integer operands prove identical outcomes, verified by `tmt-decide` (extracted from Lean 4 proofs) |
| Worker isolation | Shared worker or full restart per mutant | In-worker Vitest 4 and 5 runtime switches, `node:test` processes that stay alive, and warm Playwright E2E sessions (`webServer` + browser server kept warm across trials) with control runs after Vitest batches or individual Node and Playwright trials; falls back to an isolated fresh run when that control run shows leaked server or worker state (state the control run cannot see, such as a server-side cache, needs `--isolated-trials`; survivors on server-side edits are marked `warmServer` and re-run first by `--verify-trials N`) |

## Install

```sh
npm install --save-dev targeted-mutation
```

> **Note for pnpm users with `minimumReleaseAge`:** right after a new release, `pnpm add -D targeted-mutation` may prompt to add `targeted-mutation` and its `@targeted-mutation/tmt-*` platform packages to `minimumReleaseAgeExclude` until the release age threshold passes.

Requirements:

- Node.js 22.18 or later in the 22 line, or 24.11 or later (including Node.js 26 LTS).
- [Vitest](https://vitest.dev/), [Playwright](https://playwright.dev/), [e2e](https://github.com/e2e-inc/e2e), or Node's built-in `node:test` runner (`--runner node`, requires no extra test runner package). CI tests releases with Vitest 4 and 5 and `node:test` on Node 22, 24, and 26. The Playwright support is developed against Playwright 1.65; its browser integration tests (`npm run test:e2e`) run locally, not in CI.
- Any platform supported by Node.js, including macOS, Linux (glibc and musl/Alpine), and Windows. On macOS (arm64, x64), Linux with glibc (arm64, x64), and Windows (x64), npm installs the matching prebuilt binary package automatically as an accelerator for extraction and Lean-checked replay. On other platforms, `analyze` and `extract` fall back automatically to the bundled TypeScript parser and JavaScript threshold evaluator.

The tool copies the project to a temporary directory and runs the project's own test code and configuration there. Run it only on code you trust, as you would run the test suite. Note that a mutation can invert or remove a guard that redirects requests to a local mock/fake endpoint, so keep tests isolated from live external services (use dummy credentials or network isolation).

### TypeScript 7

Projects using TypeScript 7.0 or 7.1 can install `targeted-mutation` alongside their existing `typescript`. The npm package ships TypeScript 6.0.3 in its private `build/typescript/` directory for the JavaScript compiler API. No TypeScript dependency or override is required. Your project's `tsc` stays on TypeScript 7, even with an npm override such as `"typescript": "$typescript"`.

The analyzer recognizes TypeScript 7.1 source imports (`import source wasm from "./lib.wasm"` and `import.source("./lib.wasm")`) and import attributes on ambient modules. The test runner still needs to support any syntax it executes. Type-based equivalence checks read your `tsconfig.json` and use the project's TypeScript version for the strictness default. They use the bundled checker, so results can differ for types or compiler options introduced in TypeScript 7. Use `--no-type-check` to keep edits that those checks would suppress.

If an unbundled installation reports that its compiler resolved to TypeScript 7, reinstall the published npm package or exempt the tool from your override. For npm, use the following configuration.

```json
{
  "overrides": {
    "typescript": "$typescript",
    "targeted-mutation": { "typescript": "^6.0.3" }
  }
}
```

## Use

```sh
npx targeted-mutation doctor                       # look at the project first: runner, size, likely problems, a command to start with
npx targeted-mutation analyze                      # every source file in the current project (default: targeted)
npx targeted-mutation analyze src/cart.ts          # selected files, directories, globs, or '!pattern' exclusions (PROJECT defaults to '.')
npx targeted-mutation analyze --lines src/cart.ts:10-40
npx targeted-mutation analyze --since origin/main  # edits on lines changed since a revision (also flags weakened tests)
npx targeted-mutation analyze --since origin/main --no-related    # run every test file, not the related ones first (Vitest)
npx targeted-mutation analyze --project main . src                # run only a named Vitest project (repeatable; also Playwright/e2e)
npx targeted-mutation analyze --since origin/main --undo-changes  # also: which changes do the tests pass without?
npx targeted-mutation analyze --suggest-assertions # also: the exact value a weak assertion should compare with (Vitest)
npx targeted-mutation analyze --mutators full      # full built-in StrykerJS-compatible mutation set (no StrykerJS required)
npx targeted-mutation analyze --list --shard 0/4   # preview candidates for CI shard 0 of 4 without running tests
npx targeted-mutation analyze --format sarif       # emit SARIF 2.1.0 for GitHub Code Scanning (or --format markdown / jsonl)
npx targeted-mutation analyze --write-baseline tmt-baseline.json  # save stable finding IDs
npx targeted-mutation analyze --baseline tmt-baseline.json        # suppress already-recorded findings
npx targeted-mutation analyze --checkpoint .tmt-checkpoint.jsonl  # resume interrupted runs safely
npx targeted-mutation analyze --runner playwright --progress --checkpoint .tmt-pw.jsonl . src  # warm targeted E2E mutation testing on Playwright (add --skip-killed-from vitest.json to skip unit-killed edits)
npx targeted-mutation analyze --runner node --test 'test/*.test.mjs' . src/app.mjs  # run directly against Node's built-in node:test runner
npx targeted-mutation analyze --exclude-rule nullish-equality/v1 --copy-exclude-gitignore --test 'src/lib/**/*.test.ts'
npx targeted-mutation analyze --emit-todos test/tmt-todos.test.ts  # generate a Vitest it.todo() scaffold from reported gaps
npx targeted-mutation explain <id-or-prefix> --from report.json    # inspect a single mutant or finding (the tmt- prefix is optional) with ready-to-paste tmt:ignore
```

For [e2e](https://github.com/e2e-inc/e2e), run `npx targeted-mutation analyze . src --runner e2e --project desktop` with your target ID. This runner requires Node.js 22.22.3+ on the 22.x line or 24.8+ on newer lines. The default `targeted` profile and `--mutators full` run serially with fresh source copies and `--strict-cache`. See [e2e setup](docs/analysis.md#running-e2e).

For apps with both Vitest unit tests and Playwright E2E tests, run Vitest first and feed its JSON report to Playwright so E2E only tests surviving/unreached edits:

```sh
npx targeted-mutation analyze --no-fail-on-gaps --json-out vitest-report.json . src
npx targeted-mutation analyze --runner playwright --skip-killed-from vitest-report.json --progress --checkpoint .tmt-pw.jsonl --timeout 120 . src
```

Use `--compact-json` (or `"compactJson": true`) with `--format json` or `--json-out` to remove indentation and replace repeated `reachedTests` with zero-based `reachedTestIds` into a shared `testCatalog`. Both `explain` and `--skip-killed-from` read either format.

> **What `--skip-killed-from` answers:** Skipping unit-killed edits answers *"does at least one test layer catch this regression?"* while cutting browser cost dramatically. It intentionally hides whether the browser E2E suite independently asserts on those unit-killed behaviors; omit `--skip-killed-from` (or scope a focused `--lines` run) when assessing E2E coverage on its own.

#### Two-stage runs: unit tests, then integration tests

The same flow works for two Vitest configurations, such as fast unit tests and integration tests that start emulators or servers. `--skip-killed-from` skips only the edits the first run killed, so the second run evaluates the edits that survived or were unreached there:

```sh
npx targeted-mutation analyze --no-fail-on-gaps --json-out unit.json . 'src/lib/**/*.ts'
npx targeted-mutation analyze --config vitest.integration.config.ts --skip-killed-from unit.json \
  --concurrency 1 --json-out final.json . 'src/lib/**/*.ts'
```

The second report is the verdict per edit across both runs: edits the first run killed are listed as `killed` with `"evidence": "prior-report"`, and where the second run reaches none of the edits at a place the first run reached without detecting them, the first run's survivors and test gaps are kept (`"evidence": "prior-report"`, `"priorSurvived"`), since neither suite detects them. The exit code and `--write-baseline` of the second run therefore cover both suites, and `--no-fail-on-gaps` keeps the gaps of the first run alone from stopping a script or CI job. Survivors of the first run are run again on purpose: the integration tests often detect them, and they are usually far fewer than the unreached edits.

For integer comparisons, the boundary edit records `integerBoundaryPinned: true` when the suite observed both adjacent outcomes. For example, inputs 9 and 10 pin `n >= 10`. An evaluated report with that evidence for the unchanged comparison retires an earlier threshold or margin input gap even if the boundary kill was reused. This does not add a kill or remove an assertion gap. Reports without the evidence keep the earlier finding. With `--audit`, only the current suite decides the results.

tmt runs Vitest itself, not your package script. If `test:integration` wraps Vitest (for example in `firebase emulators:exec`), either start the emulators once before the second run and keep `--concurrency 1`, so one suite at a time uses them, or start them from a Vitest `globalSetup` that takes its ports and project ID from the per-copy variables below (`--worker-env FIRESTORE_EMULATOR_HOST='127.0.0.1:{worker*10+19900}' --worker-env GCLOUD_PROJECT='demo-{worker}'`) so copies can run side by side.

Several FILE or glob arguments are analyzed together in one run: one copy of the project and one baseline for all of them.

#### Suites that bind ports or share external state

On Vitest 4 and 5, comparison recording shares the warm mutation session by default. Set `TMT_VITEST_RECORDING=separate` to use an independent recording run.

Every run works in temporary copies of the project. Parallel trials and independent recording can run tests in multiple copies at the same time. Processes started in each copy see:

- `TMT_WORKER_INDEX`: a 0-based index, distinct among the copies running at the same time.
- `TMT_WORKER_TMPDIR`: a temporary directory of that copy's own, removed with it.
- every `--worker-env NAME=VALUE` (or `"workerEnv": { "NAME": "VALUE" }` in the project configuration), with `{worker}` replaced by the index, `{worker*STEP+BASE}` by STEP × index + BASE, and `{tmpdir}` by that directory.

`TMPDIR` is left as it is unless you ask: `--worker-env TMPDIR='{tmpdir}'` gives each copy its own. (On macOS the nested path can push Unix socket paths that browsers create under `TMPDIR` past the 104-byte limit, so keep it for suites without a browser.)

Within one copy, the mutation session keeps a single Vitest instance open at a time when `--worker-env` is given or the configuration has `globalSetup` or `fileParallelism: false`, so the instance's own `VITEST_POOL_ID` tells its workers apart (without these, the session may open further Vitest instances beside the first one, each numbering its workers from 1 again and sharing the copy's variables). `--concurrency 1` runs one suite at a time end to end, including the recording run, so a suite whose servers listen on fixed ports needs no other change. Before the next instance of a copy opens, the session waits for the previous one to finish closing, `globalSetup` teardown included, for up to `--timeout` (at least five seconds); a teardown that takes longer ends the run `incomplete` with an error instead of starting the next instance on resources still in use.

An `--after-failed-trial` command gets the variables of the copy whose trial it follows (`TMT_WORKER_INDEX` and the `--worker-env` values), so it resets that copy's database and not one named in your own environment. After a source-rewrite trial (`--runner node`, Playwright `--audit`) the copy is already removed when the command runs, so variables that name its `{tmpdir}` directory are left out. This holds for Vitest source-rewrite runs too (`--audit`, `--witnesses`, `--undo-changes`, a session that fell back): the command runs after each run with an edit or a generated witness in place that did not pass.

Copies are made under `--temp-dir DIR` (or the `TMT_TMPDIR` environment variable), and otherwise in the system temporary directory (`TMPDIR`). `node_modules` is linked rather than copied and `.git` is left out; build output such as `.next`, `dist`, or `coverage` is copied unless excluded, so pass `--copy-exclude-gitignore` (or `--copy-exclude .next`) for large Next.js and similar projects.

#### Where the survivors are

`--summary by-function` adds a table of survivors, test gaps, and unreached edits per file and enclosing function (in text and Markdown, and as `functionSummary` in JSON), most survivors first, to choose where a review or new tests should focus.

### Minimal CI setup

Write a collapsible Markdown summary for PRs and a machine-readable JSON report in a single run, suppress existing debt safely with a baseline, and add `--require-exercised` on branches where the selected scope must always exercise at least one edit:

```sh
# One-time: record existing gaps so CI only fails on newly introduced gaps
npx targeted-mutation analyze --no-fail-on-gaps --write-baseline tmt-baseline.json . src

# In CI (e.g. GitHub Actions): emit Markdown summary + JSON, and exit with 2 on new gaps.
# --since compares the revision with the working tree, so name the merge base: with a bare `origin/main`, changes
# that landed on main after the branch was cut count as changed lines. The checkout needs the history for it
# (`fetch-depth: 0` in actions/checkout).
npx targeted-mutation analyze \
  --since "$(git merge-base origin/main HEAD)" \
  --baseline tmt-baseline.json \
  --format markdown --markdown-summary \
  --json-out tmt-report.json \
  . src > "$GITHUB_STEP_SUMMARY"

# For a dedicated regression-gate job that must never silently pass on an empty/unloaded scope,
# add --require-exercised (exits 1 if 0 edits were exercised; omit on PRs that only touch docs/tests)
npx targeted-mutation analyze --baseline tmt-baseline.json --require-exercised . src
```

`tmts` is a short alias for the same command. `targeted-mutation --help` lists every option. Project defaults (`runner`, `files`, `exclude`, `tests`, `projects`, `mutators`, `timeout`, `baselineTimeout`, `copyExclude`, `copyInclude`, `copyExcludeGitignore`, `excludeRules`, `deterministic`, `displaceThresholds`, `failOnGaps`, etc.) can also be placed in `targeted-mutation.config.json`, `targeted-mutation.config.mjs`, or `package.json#targetedMutation`; see [Project configuration](docs/analysis.md#project-configuration).

> **Exit codes of `analyze`:** the first that applies wins, from top to bottom.
>
> | Code | Meaning |
> |------|---------|
> | `130` / `143` | Interrupted by `SIGINT` / `SIGTERM`; the partial report is still written. |
> | `1` | An error: wrong arguments or project configuration, a failing baseline, a source file that does not parse, or `--require-exercised` not met. |
> | `3` | The run is `incomplete`: the trial of some edit broke down (`error`), was never finished, or every evaluated edit in the run was `unstable` with no definitive verdict, so the report cannot say that there are no other gaps. `--write-baseline` writes nothing. `--no-fail-on-gaps` does not change this. An `unevaluated` edit with `sourceVerdict: "survived"` also makes the run incomplete unless the baseline trace confirms its file was never loaded. Unreached edits do not make a run incomplete. |
> | `2` | One or more test gaps remain (after `--baseline`). This is the default; `--no-fail-on-gaps` or `"failOnGaps": false` in the project configuration turns it off. |
> | `0` | None of the above. Also `--list`. |
>
> `--require-exercised` (or `"requireExercised": true`) exits with `1` when no edit sites are selected or zero edits are exercised in the current run (`killed`, `survived`, or `timeout` when reachability is recorded). Edits skipped via `--skip-killed-from` do not count as exercised in the current run (so an all-prior-killed scope exits `0` normally and `1` with `--require-exercised`). On `--runner node` without reachability instrumentation, only edits killed in the current run count as exercised: a reached but weakly asserted site with zero kills exits `1` under `--require-exercised` and `2` without it, while an unreached runner timeout with zero kills exits `1` under `--require-exercised` (and `0` without it when no gaps are reported).

### Reading the report

Each line is one source edit and what the suite did with it:

| Status | Meaning |
|--------|---------|
| `killed` | A test failed on the edit. The suite distinguishes it. |
| `survived` | Every test passed on the edit. A `Test gaps` entry shows the missing input. |
| `unreached` | No test executed the edited expression. |

A test gap is a surviving edit that no test detected, reported with what is missing: an input that tells the edit apart (`INPUT GAP`) or an assertion on a value the tests already produce (`ASSERTION GAP`). A test gap gives the operand values that separate your code from the edit and, for an exported single-argument function, a ready assertion under `suggested test`.

Every finding has a `confidence` (`high`, `medium` or `low`) and the reason for it. On Vitest, the values that the function around an edit returned are compared with a run without the edit: a changed value is shown (``in `applies the discount`, `total` returns 90 instead of 100, and the test passes``) and makes the finding `high`; the same value makes it `low`. A `low` finding is not proof of an equivalent edit, because side effects are not compared. See [docs/analysis.md](docs/analysis.md#confidence-of-a-finding).

On a terminal the report is text. When the output is piped or redirected it is JSON with a `schemaVersion`, so scripts can rely on it. `--format text` or `--format json` selects one explicitly.

### Profiles

| Option | What it edits |
|--------|---------------|
| (default) `--mutators targeted` | `<`, `<=`, `>`, `>=` boundaries and, on Vitest, Playwright, and `node:test`, integer thresholds across constant-RHS comparisons plus variable-RHS margin shifts (`comparison-margin/v1`) and 25 value-aware rules: an equality that every test leaves true or false (`equality-constant`), an operand of `&&`, `\|\|` or `??` whose value never decides (`ignored-operand`), `??` written as `\|\|` (`nullish-fallback`), `== null` written as `=== null` (`nullish-equality`), another arithmetic operator (`arithmetic-swap`), `Math.min` for `Math.max` (`extreme-swap`), another rounding (`rounding-swap`), the other end of a list (`sequence-end`), a numeric sort without its comparison (`sort-order`), a call that is no longer awaited (`await-dropped`), a copy that is the original (`copy-dropped`), a single dropped property in an object spread update (`spread-property-drop`), `startsWith`/`endsWith` relaxed to `includes` (`prefix-to-substring`), `replace` swapped with `replaceAll` (`replace-multiplicity`), a dropped `Math.min`/`Math.max` clamp bound (`clamp-bound`), a pruned literal element in `[...].includes(x)` (`literal-set-prune`), swapped `{ ...a, ...b }` merge precedence (`merge-precedence`), `every` swapped with `some` (`quantifier-swap`), dropped `^`/`$` regex anchors on `.test(s)` (`regex-anchor-slack`), a skipped cleanup call inside `finally` (`cleanup-dropped`), an early `return`, `throw` or `continue` that never runs (`guard-outcome`), an error thrown again in place of its `catch` fallback (`catch-path`), `Object.hasOwn` for `in` or `map.has(k)` for a truthy `map.get(k)` (`own-key`), another constant threshold for fractions, `BigInt`, text and `Date` (`comparison-value-threshold`), and a call without one of its optional options, such as `httpOnly` or `signal` (`option-drop`). In a Vitest, Playwright, or `node:test` run with operand recording (spanning both the managed `webServer` and browser pages on Playwright), each survivor is reported with the missing input (`INPUT GAP`) or with the tests that had the input and asserted nothing (`ASSERTION GAP`), and unreached edits are skipped. Needs no extra package. |
| `--mutators full` | Everything in `targeted` (comparison boundaries, integer thresholds/margins, and all 25 value-aware targeted rules), plus the complete built-in mutation set: every StrykerJS mutator (arithmetic, equality, logical, conditional, boolean, string, array, object, block, arrow function, assignment, unary, update, method, optional chaining, regular expression and call removal). Source-equivalent built-in and targeted mutations (`+`↔`-`, `*`↔`/`, `Math.min`↔`Math.max`, `every`↔`some`, `.test()` anchor drops, and comparison boundaries) share a single trial execution, and surviving `OptionalChaining`, relational-complement `EqualityOperator` (`>=`→`<`), and `ConditionalExpression` edits receive `INPUT GAP` / `ASSERTION GAP` diagnostics from the recorded baseline. Needs no extra package. Runs in one switched session on Vitest 4 and 5 and on Playwright, falling back to source rewrites when a session cannot start or `--audit` is requested. |
| `--witnesses` | Value substitutions such as a neighbouring field, the first or last index, or a sort key, each confirmed by a test that tells them apart. Reports `No edit sites` when a file has no such pattern. |

`// Stryker disable`, `// Stryker restore`, and `// tmt:ignore <reason>` comments exclude mutations in both the `targeted` and `full` profiles (including comparison rules such as `comparison-boundary/v1` and `comparison-threshold/v1`), with the reason recorded on each ignored mutation. Place a standalone `// tmt:ignore[rule1, rule2] <reason>` (or `{/* tmt:ignore[rule] <reason> */}` in JSX) directly above the target line, a trailing comment on the target line, or an inline block comment directly before a subexpression (`a || /* tmt:ignore[ignored-operand] redundant */ b`). Code formatters may move trailing `// tmt:ignore` comments onto another line; placing an inline block comment (`/* tmt:ignore[...] */`) immediately before the subexpression is less likely to be relocated. To ignore a single mutation on a line without hiding other killable mutations on the same line, narrow the selector with a 1-based column (`tmt:ignore[ignored-operand@15]`) or mutation/form (`tmt:ignore[ConditionalExpression:true]`, `tmt:ignore[ignored-operand:right]`). Unused `tmt:ignore` comments or unknown rule names emit a warning to `stderr`, and `--audit-ignores` evaluates ignored mutations to warn when a `tmt:ignore` also hides killable mutations.

When a long run is interrupted by `SIGINT` or `SIGTERM` (such as `timeout`) or finishes `incomplete` with `unevaluated` mutants, the CLI writes a partial report (`"interrupted": true`, `"unevaluatedCount"`) instead of losing progress; re-running the same command with the same `--checkpoint <file>` reuses all already-settled results and re-evaluates only the remaining `unevaluated` mutants to produce a complete report. Note that if `node` is launched through a version-manager shim (such as Volta or asdf), sending `SIGTERM` via `timeout` or CI can exit the shim before the underlying `node` process finishes flushing the partial report; invoke the resolved `node` binary directly (for example `$(volta which node)`) or wait for the output file to finish writing. For Playwright E2E suites that mutate external persistent state (such as a database), keep tests idempotent across repeated trial/control runs or pass `--after-failed-trial <cmd>` to reset state after failed trials. On Playwright, each test respects its `playwright.config` `timeout` when that limit fits inside the trial budget (`--timeout` minus 2s), and is capped to the trial budget otherwise.

On Vitest 4 and 5 the mutations are decided inside running Vitest workers, in batches of up to `TMT_CONTROL_BATCH` trials (default 8, maximum 64). Only trials with identical test selections share a control run. File-load trials use a separate key for the whole file. If the control detects an anomaly, the worker discards the entire batch and the session retries its trials with individual controls. This assumes leaked worker state remains observable until the control runs. Set `TMT_CONTROL_BATCH=1` for a control after every trial. `--concurrency N` sets the number of workers over all Vitest instances of the session, `--verify-trials N` re-runs a sample of those decisions in fresh Vitest runs, and `--isolated-trials` starts a fresh Vitest run for every mutation instead; see [How mutations run on Vitest](docs/analysis.md#how-mutations-run-on-vitest).

`--runner node` works the same way with Node processes that stay alive, one per `--concurrency`. A mutation they cannot decide safely (the test file starts child processes, the control run fails, a time limit passes) runs in processes of its own, and `--isolated-trials` runs all of them that way. Use it when the tests keep state outside the process, such as a database or a fixed port; see [How mutations run on `--runner node`](docs/analysis.md#how-mutations-run-on---runner-node).

`--deterministic` declares that the suite runs from the same state every time. Recorded comparison values then decide eligible comparison trials without re-running the tests, and each such decision is checked by `tmt-decide`, an executable extracted from a Lean 4 proof (with JavaScript instrumentation, observation collection, and test identity in the trusted runtime boundary). `--audit` re-runs those trials against the rewritten source and reports any disagreement.

The [analysis guide](docs/analysis.md) covers scope selection, specifications, Playwright projects and the witness profile in detail.

## Documentation

- [Analysis guide](docs/analysis.md)
- [Parser grammar and trust boundary](docs/l1.md)
- [Performance measurements](docs/performance.md)
- [Development and verification](docs/development.md)
- [Releasing](docs/releasing.md)

## Prior work

The idea of generating mutants from test observations is known as *test-aware mutant generation*. Related lines of work include SEMu (symbolic execution to kill surviving mutants), DSpot (assertion amplification), the W-method (complete test suites for finite state machines), and Meta's ACH (LLM-generated mutants with tests that kill them). `targeted-mutation` occupies the **SMT-solver-free, AI-free** corner of that space: record the runtime trace and solve the feasible interval directly (checked by `tmt-decide`, extracted from Lean 4 proofs). Rather than chasing raw mutation scores across tools with different mutant sets, it optimizes for catching real bugs per minute of CI time.

## Other languages

- **Rust**: [t-k/targeted-mutation](https://github.com/t-k/targeted-mutation)
- **Go**: [t-k/targeted-mutation-go](https://github.com/t-k/targeted-mutation-go)
- **Kotlin**: [t-k/targeted-mutation-kotlin](https://github.com/t-k/targeted-mutation-kotlin)
- **F\* and Pulse**: [t-k/targeted-mutation-fstar](https://github.com/t-k/targeted-mutation-fstar)
- **Python**: [t-k/targeted-mutation-python](https://github.com/t-k/targeted-mutation-python)
- **Swift**: [t-k/targeted-mutation-swift](https://github.com/t-k/targeted-mutation-swift)
- **C**: [t-k/targeted-mutation-c](https://github.com/t-k/targeted-mutation-c)

## License

[Apache-2.0](LICENSE). Third-party notices are in [NOTICE](NOTICE).
