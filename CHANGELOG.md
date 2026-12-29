# Changelog

## 0.22.0

### Changed

- The CLI now reads project-root `tmt.toml`. Put TypeScript options under `[ts]` and move language-specific defaults into their respective language tables. Unknown top-level options or multiple active configuration sources cause an error. Use `--no-config` to skip project configuration.
- Existing checkpoints are invalidated once because the campaign fingerprint now covers trial hooks and fast-check settings. Vitest also distinguishes checkpoints written after round validation. Resume with the same `--checkpoint` path to start a fresh campaign.
- Output checks now reject aliases of copied sources, tests and configuration files, including files outside the selected scope. To refresh a JSON report in place, give `--skip-killed-from` and `--json-out` the same path.

### Fixed

- Vitest saves warm verdicts after each accepted round. Interrupting a later round keeps earlier results and leaves its unconfirmed edits unevaluated for the next run.
- Output checks and checkpoint exclusions now follow directory links before resolving `..`. Linux process substitution works for baseline and prior-report inputs.

## 0.21.1

### Fixed

- **Node 22 CI timeout-budget test stability:** adjusted `node:test` trial timeout test budgets to account for the 1s inner `node:test` supervisor margin (`timeout - 1000`), preventing flaky timeout misclassifications on Node 22.18.0 runners.

## 0.21.0

### Added

- **Batched Vitest in-worker control runs (`TMT_CONTROL_BATCH`, default `8`, max `64`):** groups consecutive trials with identical test selections (exact sorted test IDs or file-load static key) and runs one shared unmutated control check with multi-ID switch and return-value capture, cutting `controlRunMs` by 71–79% in real-world Vitest benchmarks. Provisional verdicts are never committed or streamed until the shared control passes and matches every switch's baseline hits; on any control failure, hit-count mismatch, delayed unhandled/suite error, or mid-batch hang, the entire batch is rolled back and retried individually in a new worker (`BatchedControls.tla` with 6 negative counterexample models). Set `TMT_CONTROL_BATCH=1` (or `--after-failed-trial`, which forces `1`) to check after every trial, and `--verify-trials N` to audit sampled verdicts in fresh runs.
- **Self-dogfooding CI gate and `@pulsec/lint` regex-parity rule:** added `npm run test:dogfood:self` (executed in CI on Ubuntu Node 24) and the `no-empty-regex-branch` rule in `lint.config.mts`, and expanded the Vitest 4.0 / 5.1 compatibility matrix to cover session handoff, batched controls, and dynamic parallel dispatch.

### Changed

- **Single warm-session Vitest comparison recording is now the default:** `TMT_VITEST_RECORDING` defaults to `session` on Vitest 4 and 5, eliminating the separate comparison-recording project copy and baseline run while preserving `recordingCopyMs` / `recordingStartMs` timing fields and short-circuiting unsupported Vitest configurations (Vitest 3, `typecheck.enabled`, `browser.enabled`, custom runners) directly to `source-rewrite` without redundant baseline runs. Set `TMT_VITEST_RECORDING=separate` to opt out to the independent recording run.
- **Dynamic per-lane Vitest chunk dispatch and open-aware lane scaling:** replaced the fixed 6-second `LANE_WORK_MS` cap and synchronous round barriers with an open-lane/startup-aware `laneCount`, shared observed `rate` across steps and `extras`, skipping redundant single-lane `timedFirst` rounds when baseline timing is available, a worker-slot FIFO semaphore with dynamic per-lane chunk pulling (`SessionLanesDynamic.cfg` / `SessionLanesDynamicShared.cfg`), single-lane full-file dispatch, and bounded merging of recorded `extras` into the primary warm pass.

### Fixed

- **Vitest session resilience and diagnostics:** propagated `runnerEntry` into baseline runs for `getCurrentTest` resolution in non-hoisted / Vitest 5 setups, prevented zero-progress chunks from looping up to 9 retries, checked `abortSession` inside `runInThread` and immediately after worker-slot acquisition / lane opening, propagated `abortSession` before releasing slots on lane exceptions, preserved `durationMs` across batch rollbacks and watchdog hangs, and subtracted probe-explained `retried` stops from module restart budgets.

## 0.20.0

### Added

- **Single warm-session Vitest comparison recording (`TMT_VITEST_RECORDING=session`):** opt-in route that records comparison observations inside the Vitest warm session baseline and hands them to the planner via atomic `comparisons.json` / `extras.json` exchange (verified with `VitestRecordingHandoff.tla` and 11 negative counterexample models), eliminating the separate recording copy and baseline run while falling back cleanly on foreign realms (`vm`, child processes, workers), value caps, or recorder-only baseline failures.
- **Compact JSON reports (`--compact-json` / `"compactJson": true`):** deduplicates repeated `reachedTests` entries into a top-level `testCatalog` with integer `reachedTestIds` indices (reducing large multi-test JSON reports by up to 96%) with lossless non-destructive fallback for unsupported rows and transparent expansion in `tmt explain` and `--skip-killed-from` (verified with `JsonCompact.tla`).
- **Targeted regex global-flag rule (`replace-multiplicity/v1`):** mutates `str.replace(/.../g, ...)` by dropping the `g` flag (skipping single-match anchored patterns without `m` or top-level alternation) and reports `INPUT GAP` diagnostics when tests only exercise single-match inputs.
- **Guard-based equivalence hints and low-confidence collection fallbacks:** `sequence-end/v1` marks guarded single-element `xs.length === 1 && xs[0]` accesses as `likely-equivalent`, `equality-constant/v1` recognizes truthiness-guarded `if (!x) return; x === ""` checks, and `nullish-fallback/v1` assigns `low` confidence to `x || {}` and `x || []` fallbacks.
- **Detailed Vitest `timings` and `--runner node` timeout/fallback diagnostics:** JSON `timings` adds phase-level breakdowns (`sessionPrepareMs`, `typeCheckMs`, `sessionCopyMs`, `sessionStartMs`, `extrasWaitMs`, `trialRunMs`, `controlRunMs`, `cleanProbeMs`, `freshRunMs`, `recordingCopyMs`, `recordingStartMs`, `rewriteRunMs`); `--runner node` classifies timeouts into post-failure hangs, hook/async runtime error hangs, and silent hangs (`TimeoutEvidence.tla`), while isolated fallback summaries explain worker stop reasons (`late-error`, `open-handles`, `writes-files`, `own-process`, `changes-globals`, etc.) and suggest `--isolated-trials` when no warm trial ran.
- **README Quick Start and sharper CLI/`doctor` guidance:** added a Quick Start section to `README.md`, improved `tmt doctor` exclusions for generated/benchmark/type-test files, prioritized `node:test` scripts over Vitest defaults, warned when `--test` narrows the suite, and added `--mutators standard` (`Did you mean "--mutators full"?`) and `--since` scope diagnostics.

### Changed

- **Faster Vitest warm sessions and `--runner node` trials:** scoped Vitest worker coverage and return-value capture per execution phase (`CapturePolicy`), cached per-file ASTs with `byteOffsets` in reachability analysis, and added early bail-out on `--runner node` trial test failures (verified with `NodeTrialEarlyBail.tla` and completed-file `testFile`-scoped inventory checks) so open-handle hangs after a failing test settle in ~0.3–1.4s instead of waiting for the full timeout.
- **Replacement-aware baseline finding IDs:** baseline v2 `findingId` hashes now include normalized edit replacements (with automatic migration from legacy replacement-free baselines) to prevent sibling edits on the same expression from colliding.
- **Default `--progress` during `--audit`:** `--audit` now enables stderr progress updates by default (suppressible with `--quiet` / `--no-progress`), and `Files:` summaries include 0-edit files (capped at 10) with Markdown cell escaping.

### Fixed

- **Targeted advice and deduplication accuracy:** required compound right-hand differences in `nullish-fallback/v1` advice with boolean-context truthy guidance, deduplicated strict `===`/`!==` right-operand drops, suppressed recursive discarded-value logical right drops, preserved external assertion advice when `returnValue.status === 'same'`, and summarized non-evaluated candidates in `--suggest-assertions`.
- **`--runner node` trial classification, adaptive `--audit` timeouts, and CommonJS todos:** classified module-load plain `Error` throws as `killed` (keeping syntax/transform/loader errors as `error`), applied adaptive trial timeouts under `--runner node --audit` while preserving `--baseline-timeout`, and walked to the nearest `package.json` when emitting CommonJS `--emit-todos` outputs for `.js`/`.cjs`.
- **Actionable error recovery:** `Source file not found` suggests nearest matching files (`Did you mean ...`), and `tmt doctor` detects unsupported Jest / `tsdx` suites with clear guidance.

## 0.19.1

### Fixed

- **Monorepo `tmt doctor --runner playwright` suite isolation and `webServer` recommendations:** matched each Playwright configuration's `testDir`, `testMatch` (absolute POSIX globbing, mixed literal/regex arrays, and `testIgnore`), and `--project` filters within its own suite instead of combining a config from one package with tests or E2E test helpers (`__e2e__/test-utils.ts`) from another; aligned implicit root config resolution order with `playwright-config`; isolated `prebuilt-server` and `next-turbopack` diagnostics to the selected suite's nearest owning `package.json`; switched `recommended.command` to `--list` (and suppressed `next`) when `webServer` is missing/statically empty or when explicit `--project`/`--test` filters cannot be satisfied by a single config.
- **Monorepo `tmt doctor` Vitest `projects`, AST warning scoping, and subpackage guidance:** extracted non-browser Vitest `projects` (including inline configs, `extends` inheritance, and glob references with `!` negations) so `tmt doctor` suggests `--project <name>` in `vitest-browser` warnings and initial unfiltered recommendations; scoped `vitest-no-isolate` and `vitest-shared-resources` AST checks to active `test` options across `defineConfig`, `mergeConfig`, function exports, and `defineWorkspace` (ignoring `test.experimental.diagnostics.*` and `*.bench.config.*`); guided monorepo subpackages without local runner configs to run from the workspace root.
- **Serial `--concurrency 1` with `--audit` and Playwright:** accepted explicit `--concurrency 1` alongside `--audit` and `--runner playwright`, rejecting only parallel `--concurrency > 1` specifications.

## 0.19.0

### Added

- **Vitest `--project <name>` support:** filter Vitest runs, `--related` discovery, `--audit`, `--suggest-assertions`, and `tmt doctor` to one or more Vitest projects (including wildcards and `!` negations), so selecting a Node project in a monorepo alongside a `browser` project keeps warm sessions active.
- **Per-worker single-copy reuse for source-rewrite runs (`--audit` and Node fallback):** Vitest and `node:test` source-rewrite workers reuse one clean trial copy per worker by restoring only the mutated source file between trials (verified with `CopyReuse.tla`, module-cache isolation, original-source change checks, and automatic retirement/permission recovery on dirty or errored runs), cutting copy overhead dramatically on large repositories.
- **Source reachability probe & prebuilt-bundle detection for Playwright and `e2e`:** when Playwright falls back with `no-runtime-switch-observations` or when `--runner e2e` encounters a prebuilt server (`next start`, `vite preview`, etc.), a single reachability probe detects unreached bundles early, warns immediately to `stderr`, marks affected mutants `unevaluated` (`incomplete`, exit code `3`), and avoids wasting trials; `tmt doctor` also warns on prebuilt serve commands and monorepo `dist` exports.
- **Richer `explain`, `doctor`, and CLI diagnostics:**
  - `explain` supports `/` boundary suffix path lookup (e.g. `explain file.ts:23`), suggests up to 3 nearest mutation lines when a queried line has none, and prints a concise 1-line usage error when the ID is omitted.
  - Text and Markdown reports suggest `--timeout` / `--concurrency` when timeouts account for ≥50% of trial time, group repeated identical `baseline_error` messages, display top `node` isolated-fallback test files and reasons (`trials.isolatedReasons`), show the first sanitized error line on `workerStops`, and warn when all target files are unloaded (`unloadedFiles`).
  - `tmt doctor` detects Vitest `projects` globs (with symlink realpath guards and child `dir`/`include`), prefers AST-verified direct imports and PascalCase/kebab-case stem matches, filters runnable Playwright configs via AST, suggests `--project chromium` for multi-browser Playwright configs, respects `e2e.config.*` `tests` globs, and guides source-less monorepo E2E/subpackage setups.

### Changed

- **Streaming `--checkpoint` on `--runner node`:** completed trials are flushed immediately to the JSONL checkpoint file (surviving `SIGKILL`/OOM) with full diagnostics, without persisting `unevaluated` or `inapplicable` outcomes, and without leaking internal fields into JSON output; `--audit --checkpoint` warns once on `stderr`, sets `resumed: false, reused: 0`, and appends fresh audit outcomes.
- **Adaptive `--runner node` trial timeouts and improved browser ETA:** `--runner node` caps per-trial timeouts from measured durations of the tests that actually reach each edit (bounded by `[5s, suiteTimeout]`); Playwright warm ETA accounts for control runs and fixed overhead (without double-counting `serverStatic`), and `e2e` initial ETA accounts for failure assertion wait time.
- **`full` and `targeted` deduplication (without affecting `standard` StrykerJS parity):** `full` deduplicates pure `typeof` string/template empty-string mutations, `while (true)` `BooleanLiteral` duplicates of `ConditionalExpression`, and pure `.length`/`.size`/`.byteLength` equality duplicates; `targeted` `arithmetic-swap/v1` skips equivalent `*` ↔ `/` swaps when the right-hand side is always `±1`.
- **Consistent browser & CLI option validation:** `--runner e2e --audit` executes each mutant once instead of twice; `--runner e2e --deterministic` and `--runner node --deterministic` warn once on `stderr`; `--runner e2e --isolated-trials` explains why it is unnecessary; `--witnesses --list` exits with code `1`; framework config files (`astro.config.*`, `next.config.*`, etc.) are excluded from default auto-discovery.

### Fixed

- **Vitest warm session reliability (`--concurrency 1` and Testing Library auto-cleanup):** preserved external-module hooks (such as `@testing-library/react` / `@testing-library/vue` `afterEach(cleanup)`) in their exact original registration order across warm runs without duplicating local hooks; stopped mistaking TMT's own `--concurrency 1` `fileParallelism: false` override for a user shared-resource config so a single infinite-loop mutant no longer aborts the entire session; made `firstErrorLine` exception-safe for `Object.create(null)` throws.
- **Vitest `--shard`, `--test`, `--related`, and `--audit` parity:** kept sharded comparison boundary/threshold mutations in warm sessions (eliminating 7×–8× shard slowdowns); enforced exact `--test` file matching across Vitest CLI, `assertion-session`, and `weakened-session` so suffix-colliding siblings (e.g. `formatDistance/test.ts` vs `intlFormatDistance/test.ts`) are never pulled in; classified `describe()`-time runtime throws and mixed failure + worker OOM runs consistently as `killed`; returned structured `baseline_error` with external-`tsconfig` hints when `--related` fails; skipped baselines on empty shards across all runners; ignored deprecated `vitest.workspace.*` on Vitest 4+.
- **`--runner node` & `--runner e2e` trial accuracy:** classified failed-parent missing subtests and late `uncaughtException`/`unhandledRejection` failures as `killed` on `node:test`; scoped `--runner node --shard` instrumentation to sharded sites (preventing out-of-shard files from appearing in `unloadedFiles`); classified early-exiting `APP_UNREACHABLE` crashes on `e2e` as `error` (not `timeout`) and adapted startup hints for `server()` configs; marked errored browser `--audit-ignores` trials `incomplete` and audited non-comparison `tmt:ignore` sites on source-rewrite paths.
- **Scoped baselines, `doctor` shell quoting, and TypeScript 7 hints:** included `--related` in baseline `scopeDigest` (preserving legacy compatibility); used bash 3.2-compatible 3-digit octal ANSI-C escapes in `shellArgument`; added `typescript@6` guidance alongside reinstall instructions when TypeScript 7 is loaded without the bundled compiler.

## 0.18.0

### Added

- **`--runner e2e` support for [`e2e-inc/e2e`](https://github.com/e2e-inc/e2e):** run targeted and full mutation testing against deterministic browser E2E suites managed by `e2e`, with `tmt doctor --runner e2e`, `--project <target>`, `--test`, `--checkpoint`, `--baseline`, `--since --undo-changes`, timeout/startup diagnostics (`app.command.log` / `startupTimeout` hints), and `APP_UNREACHABLE` trial classification.
- **Per-mutant timing & richer `--progress`:** executed mutants record `durationMs` (including both warm and isolated attempts on fallback) across Vitest, Playwright, `node:test`, and `e2e`; `--progress` shows completed mutant location, verdict, duration, dynamically updated remaining ETA from observed trials, and one-time fallback notices (including `comparison-without-runtime-switch` and consecutive isolated trials).
- **Complete `timings` breakdown:** JSON `timings` now includes `copyMs` (across workspace-copying runs) and `serverStartupMs` (Playwright `runGlobalSetup`) alongside `extractMs`, `baselineMs`, `recordingMs`, `trialsMs`, `suggestAssertionsMs`, `undoChangesMs`, and `totalMs`.
- **Actionable CLI, `doctor`, `explain`, and `no_sites` hints:** unknown CLI flags suggest common aliases (`--target` → `--project`, `--json` → `--format json`, etc.) and close spellings; `no_sites` reports skipped unsupported files (`.astro`/`.vue`/`.svelte`), nearest edit lines, and other-shard assignments; `explain` guides wrong `tmt-` mutant prefixes, shows `file:line:col` for ambiguous short IDs, and labels low-confidence test lists as `Evaluating tests:`; `--summary by-function` reports `timeout` counts, qualifies object-literal methods (e.g. `hide.fn`), attributes top-level callbacks, and notes how many all-killed functions were omitted; `tmt doctor` warns on Playwright snapshot/screenshot assertions (`toMatchSnapshot`/`toHaveScreenshot`), suggests safe concrete `--exclude` paths for unparsed files, and suggests narrower `--test` examples for `e2e` suites.

### Changed

- **JSON `gate` is always emitted** (except for `--list`), including under `--no-fail-on-gaps` (`gate.passed: true`, `reason: "fail-on-gaps-disabled"` when no other gate fails).
- **Safety net for unevaluated source-rewrite survivors (exit code `3`):** if a run ends with an `unevaluated` mutant whose source-rewrite verdict was `survived` and the file is not demonstrably unloaded by baseline tests, the run is marked `incomplete` and exits with `3` instead of passing with `0`.
- **Targeted rules inside TypeScript type assertions:** `targeted` and `full` profiles now extract and instrument targeted rules inside the value expression of `as const` / `as T` assertions (without mutating type annotations or changing `standard` StrykerJS parity).
- **`full` profile deduplication for pure-operand equality conditions:** when `equality-constant/v1` is active on an equality expression with syntactically pure operands (identifiers/literals), the duplicate built-in `ConditionalExpression` (`true`/`false`) edit is omitted (restored with `--exclude-rule equality-constant/v1`).
- **All-unstable runs exit with `3` (`incomplete`)** instead of passing with `0`, and `statusReason` reports missing/extra/renamed test inventory diffs.

### Fixed

- **Non-Node SSR child runtimes in Playwright (`workerd`, `deno`, `bun`):** managed `webServer` process trees running non-Node SSR runtimes are detected automatically and forced onto `source-rewrite` (`sessionFallbackReason: "non-node-server-runtime"`) in both default and `--isolated-trials` modes, preventing false `survived` verdicts when Node preload hooks cannot reach the server runtime.
- **Playwright & monorepo workspace isolation:** materialized trial `node_modules/.bin` with pnpm 12 (`$basedir_abs`, quoted paths, `cmd-shim-target`) and ancestor `.bin` merging; isolated pnpm 12 `.pnpm-task-run-state*` and known tool dot-cache directories (`.slidev`, `.astro`, `.nuxt`, `.docusaurus`, `.turbo`, `.parcel-cache`, `.vitest`, etc.) while keeping `.pnpm`, `.prisma`, `.yarn`, and metadata links intact.
- **Playwright TypeScript strictness, `webServer`, and control stability:** prepended `// @ts-nocheck` (preserving BOM/shebang) to instrumented and source-rewritten TS/TSX trial copies; made warm TS prelude `strict: true` clean; supported Playwright 1.57+ `webServer.wait` without `url`/`port`; piped `webServer` stdout; relaxed warm control hit jitter; eliminated `--audit` double execution (`audit.reexecuted` vs `inconclusive`); confirmed per-test `timedOut` source rewrites; preserved `error` `statusReason` and non-empty `baseline_error` diagnostics.
- **Comparison-only `--lines`, multiline selection, and `as`-expression comparisons:** aligned multiline `--lines`/`--since` selection with `analysis.mts` (preserving `reportLine` and `tmt:ignore` compatibility); evaluated comparison-only `--lines` in Playwright; preserved source-rewrite verdicts for unswitched comparisons in `as` expressions across Playwright and Node.
- **Scoped baselines, Next.js Turbopack diagnostics, and terminal safety:** generalized baseline `scopeDigest` across `--lines`/`--since`/`--shard`/`--exclude-rule` and matched across `--audit`/normal runs; refined Next.js Turbopack detection (`turbopack.root`, nested scripts, `args` arrays, `const nextConfig`); stripped ANSI/VT sequences and neutralized control characters across CLI, `doctor`, `explain`, and `--progress` output.

## 0.17.1

### Added

- JSON `timings` now includes per-phase breakdowns (`copyMs`, `extractMs`, `baselineMs`, `recordingMs`, `trialsMs`, and `suggestAssertionsMs`) alongside `totalMs`, and `--progress` explains why a Vitest warm session fell back to source rewrites.
- `tmt doctor` now detects static `test.include` globs in Vitest configurations, root-level `test.*` entry points importing `node:test`, nested project browser mode, monorepo `tsconfig.json` parent references, missing self-referenced build outputs, unsupported runners (`tape`, `tap`, `mocha`, `ava`, `jest`), and Vitest versions older than 3.

### Changed

- **TypeScript 7 compatibility without overrides.** The published `targeted-mutation` package no longer declares a `typescript <7` dependency in `package.json`; TypeScript 6.0.3 is bundled internally under `build/typescript/`, allowing TypeScript 7 projects to install and run `targeted-mutation` with zero dependency conflicts.
- `build.config.{js,mjs,cjs,ts,mts,cts}` files are excluded from default source auto-discovery (explicit file arguments still analyze them).
- `--since` with zero changed lines now reports `noSitesReason: "no-changed-lines"` instead of `"no-source-files"`.
- Passing `--project` on the CLI with `--runner vitest` or `--runner node` now exits with an error instead of being silently ignored (project-config `projects` warns and continues for backward compatibility).

### Fixed

- **Sandbox masked `.env*` copy resilience:** unreadable `.env` / `.env.*` files (`EACCES`/`EPERM`) are skipped with a single warning instead of crashing project copy, while readable `.env*` files preserve their original permissions and unreadable source/test files still fail clearly.
- **Vitest 3 reporter loading & Vitest 1/2 diagnostics:** Vitest 3 stages the custom reporter inside the temporary workspace copy so Vite's filesystem allowlist no longer fails with `ERR_LOAD_URL`; legacy Vitest versions report exit code, stderr/stdout, and the missing `onTestRunEnd` hook instead of an empty baseline error.
- **Workspace path normalization in test names:** Vitest and `node:test` normalize temporary copy root paths in test names to `<root>`, preventing tests containing `process.cwd()` from turning `--audit` runs into all-`unstable` (exit 0) or dropping `UNTESTED CHANGE` under `--since --undo-changes`.
- **Post-baseline Vitest worker crashes:** a worker crash or focused recording timeout after the session baseline has passed now preserves already-evaluated edits as `incomplete` (exit 3) with `sessionFailure` instead of misreporting `baseline_error`.
- **Scoped baseline round-trip:** `--write-baseline` and `--baseline` now record a selection digest and column position so re-running with the same `--config`, `--test`, or `--copy-exclude` applies cleanly without false partial-run warnings or mis-suppression on the same line.
- **Vitest & `node:test` trial classification and OOM protection:** mutation-induced unhandled runtime exceptions in Vitest source-rewrite/`--audit` and module-load runtime exceptions in `--runner node` are classified as `killed` (while environment errors, `SyntaxError`, `SIGKILL`, and OOM remain `error`); child processes receive bounded `--max-old-space-size` budgets so runaway mutants cannot OOM-kill the parent CLI.
- **Diagnostics & reporting polish:** `capabilities.operandRecording` is no longer forced to `false` on source-rewrite runs when operand recording succeeded; `--suggest-assertions` prints a summary when 0 assertions are suggested; `error` mutants include `statusReason`; interrupted `--audit` progress excludes `unevaluated` mutants from `settled`; ternary min/max boundaries (`a < b ? b : a`) and literal-neutral right operands (`x || false`, `x && true`) carry `likely-equivalent` hints.

## 0.17.0

### Changed

- **`analyze` exits with `2` when test gaps remain.** Before, it exited with `0` unless `--fail-on-gaps` was given. `--no-fail-on-gaps`, or `"failOnGaps": false` in the project configuration, brings the old exit code back. `--fail-on-gaps` stays valid and overrides `"failOnGaps": false`. Scripts that only write a report or a baseline (`--write-baseline`) need `--no-fail-on-gaps` if they stop at a non-zero exit code. JSON reports now have `gate` by default.
- **An `incomplete` run exits with `3`** instead of `1`, whether or not it found gaps. If more than one exit code applies, the order is `130`/`143` (signal), `1` (error), `3` (incomplete), `2` (gaps), `0`, as in the other TMT tools.
- **A mistake in the project configuration is an error.** An unknown key, which printed a warning, and a value of the wrong type (such as `"mutators": ["full"]` or a `tests` that is not an array), which was ignored, now stop the command with exit code `1` before anything runs. The message names every such key. This includes the sections of other runners and a `targetedMutation` field in `package.json` that is not an object. A configuration written as code must hold plain objects and arrays without empty slots: a `Promise` or `Map`, whose settings were dropped without a word, is an error. A top-level `"$schema"` string is allowed.
- **`gate.reason` names the error behind exit code `1`.** It is `baseline_error` or `analysis_error` (a source file could not be analyzed). It was the value of `evaluation`, such as `evaluated` or `incomplete`.

### Fixed

- An error about `workerEnv` or `--worker-env` prints no value, which may be a secret. A wrong `--worker-env` is named by its position, a value in the configuration by its type only, and a `targeted-mutation.config.json` that is not valid JSON without the text around the error.
- A name in `workerEnv` that is not the name of an environment variable is an error in every section. `{"PORT=123": "456"}` set `PORT` to `123=456`.
- A second signal of another kind no longer changes the exit code, and a signal that arrives while the output is prepared is also in the JSON report (`interrupted`, `gate`).
- A signal that arrives while the output is prepared no longer lets `--write-baseline` or `--replace-baseline` change the baseline.
- `--json-out` writes no report if another output, such as `--sarif-out`, cannot be written. The report named exit code `2` or `0` while the command exited with `1`.
- An exit code that a configuration written as code has set no longer replaces the `0` of a run without errors.
- `gate.reason` is also there with `--no-fail-on-gaps --ignore-likely-equivalent`.
- A run interrupted by `SIGINT` or `SIGTERM` keeps exit code `130` or `143` if an error follows, for example when the report cannot be written.

## 0.16.0

### Added

- `tmt doctor [PROJECT] [FILE...]` looks at a project before its first run and prints the detected test runner and configuration, the number of source and test files, the size of a project copy, the approximate number of edits, likely problems (such as `isolate: false`, tests that load build output, or a large suite), and a command to start with. It runs none of the project's code. `--format json` prints the same as JSON.
- `guard-outcome/v1`: finds early `return`, `throw` and `continue` guards that no test takes, or that no assertion looks at, by holding the condition at `false`.
- `catch-path/v1`: finds `catch` blocks and `.catch()` handlers whose fallback no test reaches or checks, by throwing the error again (or swallowing it where the original only throws it again).
- `own-key/v1`: finds `key in object` that no test asks for an inherited name (`Object.hasOwn`), and truthiness checks of `map.get(k)` that no test gives a falsy entry (`map.has(k)`).
- `comparison-value-threshold/v1`: finds constant thresholds on fractions, `BigInt`, strings and `Date`s that could move without a test failing, and names the interval of inputs no test has (`untestedInputs` in JSON).
- `option-drop/v1`: finds optional properties in the options of a call (such as `httpOnly`, `secure` or `signal`) that can be left out without a test failing. Needs type information.
- Every diagnostic has a `confidence` (`high`, `medium` or `low`) and a `confidenceReason`. No existing field changes.
- On Vitest, findings of the targeted rules say whether the function around the edit returned another value (`returnValue`). `--suggest-assertions` uses the recorded call where no expression of the test shows the difference.
- JSON reports have `timings` in milliseconds: `totalMs` on every runner, and `baselineMs` and `trialsMs` with `--runner node`.
- `--help` lists every targeted rule.
- `--no-related` and `"related": false` in the project configuration run every test file from the start with `--since`.
- `TMT_FAST_CHECK_SEED` gives fast-check properties without a seed of their own the same seed in every run of a Vitest session.
- JSON reports of instrumented `--runner node` runs have `trials`: how many trials were decided in shared processes (`inWorker`) and in processes of their own (`isolated`), and why (`fallbackReasons`).

### Changed

- `--runner node` decides most edits in Node processes that stay alive, each followed by a control run without the edit, instead of starting processes for every edit. Edits that cannot be decided safely there run in processes of their own as before. `--isolated-trials`, which now also applies to `--runner node`, runs every edit that way; use it for suites with state outside the process.
- **`--fail-on-gaps` can now exit with `2` where it exited with `0`.** A comparison edit that survives while its tests pass fractions, `NaN`, `BigInt`, strings, `Date` or a mix of these with integers is reported as `SURVIVED` on Vitest, Playwright and `node:test`. Before, it had no diagnostic, so neither the gate nor the Markdown and SARIF reports showed it. The same applies to targeted edits that survive a Vitest `--audit` or source-rewrite fallback. Add the missing test, or record the present state with `--write-baseline`. With the new rules, suites that passed `--fail-on-gaps` can also report new gaps (`--exclude-rule` leaves a rule out).
- On Vitest and Playwright, integer operands that tell an edit apart are reported as an `ASSERTION GAP` even if other evaluations of the comparison had operands that are not integers, or ran outside a test. `node:test` already did this.
- A comparison boundary that the left operand can never reach (such as `x % 10 >= 18`) is `ignored` with a `statusReason` and `sourceVerdict: "survived"` instead of a `survived` edit without a diagnostic. It still counts for `--require-exercised`.
- Warm Playwright trials wait at most three times the longest baseline assertion (at least one second, never more than the configured `expect.timeout`) and record no trace, video or screenshot. `TMT_PLAYWRIGHT_TRIAL_SHORTCUTS=0` turns this off.
- `--runner playwright --audit` and session fallbacks run with `--retries=0`, and a trial stops at its first failing test. A killed edit lists the tests that failed until then.
- The text and Markdown reports show why a session fell back to source rewrites, how often edits needed an isolated run and why, the survivors to confirm on a fresh server, and unconfirmed source application.
- `--since` on Vitest runs only the test files related to the changed sources first, as `--related` does. When they leave an edit unreached or undecided, all edits run again with every test file. JSON reports record the selection in `relatedTests`. An edit that the related tests reach but do not detect is reported as a gap without trying the other test files. The selection does not apply with `--test`, `--related`, `--audit`, `--witnesses`, `--checkpoint` or `--undo-changes`.
- fast-check properties no longer shrink their counterexample in a trial inside a Vitest worker, where only the failure matters. The number of runs and the project's own `fc.configureGlobal` settings stay as they are. Set `TMT_FAST_CHECK_SHRINK=1` to keep shrinking.
- `--runner node` runs up to half as many trials at once as there are CPUs when `--concurrency` is not given (before: at most four; machines with up to nine CPUs are unaffected), and no longer waits for the last comparison trial before it starts the other edits.
- The initial estimate of `--runner node` counts only the test files that reach each edit.
- `sequence-end/v1` skips searches whose result only says whether there is a match (`indexOf(x) === -1`, `< 0`, `>= 0` and the like), where both ends give the same answer.
- `ignored-operand/v1` and `guard-outcome/v1` skip searches with a regular expression that matches every text (`input.match(/x*/) || []`).
- `ignored-operand/v1`: replacing a falsy fallback by a falsy value of another type (`|| ''` by `|| false`) is `ignored` where a test took the fallback. A fallback no test takes is still an `INPUT GAP`.
- `literal-set-prune/v1` offers one edit per `[...].includes(x)` instead of one per literal: the last unique one.

### Fixed

- Playwright sessions no longer report `killed` for an edit that fails only because of external state an earlier edit left behind. `--after-failed-trial` also runs after a failed control run, a kill that preceded a reset is confirmed from the reset state, an isolated kill needs the same tests to pass without the edit (otherwise the edit is `unstable`), and a failure only of tests that never ran the edit is not a kill.
- A comparison edit that a Playwright session reported as `unstable` is no longer decided by one more run with the edit.
- Playwright runs warn before the baseline when the configuration starts a different `webServer` under `CI=true`, which tmt always sets.
- Trial copies no longer share `node_modules/.vite` and `node_modules/.cache` with the original checkout, so a dev server in a copy cannot rewrite its dependency cache.
- A Vitest session with several lanes no longer runs more workers at once than `--concurrency`. Each lane used to start up to `--concurrency` workers of its own; now the lanes of a round share that number.
- `--runner node`: a source file whose code the tests run in a `vm` context is no longer taken for one that no test loads. Its edits were `unreached` without a trial, with `--audit` only where the tests also accept an exception.
- `replace-multiplicity/v1` no longer reports a gap for a regular expression that comes from another file. The edit is `ignored` with the reason, whether or not the expression has the `g` flag.

## 0.15.1

### Changed

- Vitest sessions now factor measured per-worker and environment startup cost and `--concurrency` into lane-count decisions, split only long test files across lanes, start only test files that fit in the initial timed round, and add worker startup time to initial ETA estimates for `isolate: false` projects.
- Vitest in-worker scheduling now defers test files whose per-trial cost is more than 4× slower than the fastest remaining file (such as property tests) to a later stage, and skips mutations already killed by earlier test files across rounds.

### Fixed

- `--runner node --audit` now runs unloaded-target detection before source-rewrite trials, reporting targets that tests never load (such as when tests import a prebuilt bundle instead of `src/`) as `unreached` with `unloadedFiles` instead of false `survived` gaps.

## 0.15.0

### Added

- `--test '!PATTERN'` excludes matching test files from glob, file, config, and `--related` selections.
- `--suggest-assertions` now records `assertionSuggestions` (`checked`, `suggested`, `unsuggested`, `summary`) in JSON reports and emits progress and a summary on `stderr` with `--progress`.
- `explain <id-or-prefix>` accepts a finding hash prefix with or without the leading `tmt-`.

### Changed

- Instrumented `--runner node` trials start only the test files that reached the edit, fastest first, and stop after the first file that fails. Trials still run every selected test file when a child process or `Worker` could not be recorded, or when the selected files fail without the edit too because they need what another file leaves behind.
- `--runner node` now adapts its default trial timeout to 10× the baseline duration clamped to 5–60 seconds when `--timeout` is not explicitly set.
- Project discovery, directories, globs, and `--test` selections exclude test files (including `*.test-d.*`, `*.spec-d.*`, and project-level `test`/`tests`/`e2e` directories) from source mutation targets. A directory argument that holds only test files is an error, as a glob already was, instead of an empty scope.
- `--undo-changes` ends each Vitest trial at its first failing test instead of running the rest of the suite. A killed change lists the tests that failed until then.
- `--undo-changes` reports its baseline and each completed change with `--progress`.
- Initial ETA estimates now account for reached test durations instead of multiplying the full baseline time by every mutant wave.
- `nullish-fallback/v1` skips `||` expressions whose left-hand side is always boolean, and `replace-multiplicity/v1` skips `replace`/`replaceAll` on same-file constant `RegExp` bindings with the `g` flag.

### Fixed

- `--runner node`: preserve `util.promisify.custom` on wrapped `child_process` functions in the instrumentation preload so `promisify(exec)` / `promisify(execFile)` no longer fail and trigger a silent fallback; report the failing tests and reason when instrumentation falls back to source rewrites.
- `--runner node`: detect target source files that tests never load (such as when tests import a prebuilt bundle instead of `src/`) even in uninstrumented mode, reporting `unreached` edits and `unloadedFiles` instead of false `survived` gaps.
- `--runner node`: an edit that fails the suite through an `uncaughtException` (for example an assertion in an HTTP callback), an `unhandledRejection` or a failed hook is `killed` instead of an `error` that left the evaluation `incomplete`. The same failure in the baseline, a test file that does not load, and a failure from a port in use or exhausted resources (`EADDRINUSE`, `EMFILE`, `ENFILE`, `ENOSPC`, `ENOMEM`, `EAGAIN`, including inside test bodies) remain errors.
- `--runner node`: prioritize `Cannot find module '...'` over stack-trace source excerpts when reporting `ERR_MODULE_NOT_FOUND` baseline failures.
- Vitest: disable coverage collection in both the `--related` spec worker and CLI `vitest run` invocations so projects with `coverage.enabled: true` or coverage thresholds do not fail with `baseline_error`.
- `--undo-changes` no longer reports changes of TypeScript types alone as `UNTESTED CHANGE`. Enums, parameter properties, class fields (also without an initializer) and value imports and exports are still put back. With `--runner node`, a test file whose tests a helper registers is recognized as a test file.
- Vitest projects with `isolate: false` keep shared workers in the baseline instead of starting a worker and an environment for every test file. Trials still run each test file in its own worker, and a test file that needs state left by another one makes the mutation `unstable` instead of `killed`.
- A Vitest test whose hit counts vary between runs, such as a property test, no longer sends the other mutations of its test file to isolated runs with `control-hits-changed`. Only the switches whose count varied are compared loosely.
- A Vitest suite that fails in the session's worker threads but passes in the project's own pool is analyzed with source rewrites instead of ending as `baseline_error`. Only the failed test files run again to tell the two apart; baseline failures with explicit source targets now suggest `--related` / `--test`, and missing-Vitest errors suggest `--runner node` when `package.json` uses `node --test` or `borp`.

## 0.14.2

### Fixed

- Weakened-test detection (`--since REV`) no longer stops silently at its 32-survivor limit: when more than 32 replayable survivors exist, the report now includes `weakened.checked`, `weakened.totalSurvivors`, `weakened.unchecked`, and `weakened.limit` in JSON, JSONL, and SARIF (even when none of the first 32 were killed by old tests) and prints a warning in text, Markdown, and `stderr`. Interrupted runs report actual completed counts and suppress misleading cap-reached warnings.
- Guard optional thresholds in `shiftOf` and tolerate type-stripped whitespace in parse-count hooks.
- Remove stale `.mjs` outputs in `bin/` and `src/` when their corresponding `.mts` source files are deleted during `npm run build:ts` (preserving outputs on compile failure or `--noEmit`).
- Gate npm releases on handwritten-C verification (`verify-c.yml`) and TLC model checking of all 84 TLA+ configurations (`verify-tla.yml`, `npm run verify:tla`).
- Import `ts/src/runtime-binaries.mts` directly in `scripts/release-manifests.mts` so `publish-packages.mts` runs on a clean checkout without prebuilt `src/` artifacts (superseding unpublished tag `v0.14.1`).

## 0.14.0

### Added

- With `--since`, changed SQL template text that may contain predicates outside mutation coverage now produces a warning and an `uncheckedSql` entry in the JSON report.

### Fixed

- TypeScript 7.1 source imports and attributed ambient modules now preserve comparison locations, import bindings and changes detected by `--undo-changes`. String and template specifiers in `import.source()` are excluded from string mutations.
- The npm package bundles its TypeScript 6.0.3 compiler so project-wide TypeScript 7 overrides keep working without a per-package exemption.
- Source rewrites and reset commands respond to `SIGINT` and `SIGTERM` sent directly to the CLI. Interrupted runs retain settled verdicts and leave unfinished edits out of checkpoints.
- Warm Vitest resets have an independent timeout and count successful and failed runs. POSIX hooks no longer wait for background jobs to close output streams.
- Vitest uses the exact project and file pairs selected by `--related` when comparing old and current tests. Playwright preserves path case, attributes hits on reused pages to the current test, and includes derived survivors when choosing fresh verification trials.
- Node Worker termination and partial child traces no longer justify missing-input claims. Combining suite reports preserves evidence of tested integer boundaries. Browser array probes avoid assuming an unverified receiver is a plain array.
- Legacy comparison baselines use indexed matching, including sparse occurrence numbers. Locally shadowed built-ins no longer hide reachable edits. Function summaries recognize wrapped React components and assigned exports.
- Nested logical mutations preserve the surrounding operator when changing between `??`, `&&` and `||`. Isolated parser startup errors retain the child's diagnostics if the input pipe closes early.

## 0.13.1

### Fixed

- Type-based nullish equivalence now resolves the default of `strictNullChecks` from the project's own TypeScript version when `tsconfig.json` omits both `strict` and `strictNullChecks` (enabled on TypeScript 6 and 7, disabled on 5.9 or when unresolved).
- `sequence-end/v1` marks `arr[0]`, `arr.at(0)`, `arr.at(-1)`, and `arr[arr.length - 1]` as `likely-equivalent` when guarded by `arr.length === 1` / `if (arr.length !== 1) throw|return` in scope without intervening mutations or aliases, while always letting observed runtime differences override static hints.
- Source-rewrite paths (`--runner node`, Playwright `--audit` / fallback, Vitest `--audit`, `--witnesses`, `--undo-changes`, and `--suggest-assertions`) and sessions now consistently count `--after-failed-trial` hook runs and failures in `trials.afterFailedTrialRuns` / `trials.afterFailedTrialFailures`, merge counts across mixed runs, and emit a single warning on hook failure.
- Trace retries inside `makeAttempt` now invoke `--after-failed-trial` after a failed overlapping run before starting the synchronous-trace retry.
- When a Vitest session stops because a `globalSetup` teardown overran its limit (including fresh lanes and final lane shutdown), unsettled comparison trials stay `unevaluated` instead of launching fresh source-rewrite trials, and `--undo-changes` is skipped for that incomplete run.
- Native LTO probing tolerates `EPIPE` from compilers that exit before draining stdin, and the Node CLI self-test excludes gitignored directories and narrows its target line range to stay well within its timeout under heavy host load.

## 0.13.0

### Changed

- A resumed Playwright run can now exit with code 1 where it previously returned 0 after an unconfirmed timeout. Allow the retry to finish and check that the running app loads the copied source before accepting the result.
- Node reports include parent tests that run subtests. Consumers comparing test counts should refresh their expected totals. A failing assertion in the parent now counts as a kill and no longer causes a runner error.

### Fixed

- Comparison probes preserve the keyword in compact expressions such as `return(x)>=18`.
- The Node runner recognizes a clean environment when `fork` receives a URL and runs trials even if the child could not record coverage.
- Playwright retries source rewrites that timed out before the run could confirm that the app received the edits. Resuming a checkpoint keeps the evaluation incomplete while those timeouts remain unconfirmed.
- Changes to copied inputs with names starting with `.tmt-` invalidate checkpoints. The current invocation's declared output files remain excluded.

## 0.12.0

Changes you may notice after upgrading:

- A project on TypeScript 7 is supported as it is: the tool keeps its own TypeScript 6 (the `typescript` 7 package no longer exports the JavaScript compiler API the tool uses; its new API is experimental, under `typescript/unstable/*`) and reads the project's `tsconfig.json` with it. When an override forces TypeScript 7 on every package and replaces the tool's copy, the tool now stops with an error that names the resolved `typescript` and its location and explains how to exempt the tool, instead of failing with `Cannot read properties of undefined`. See "TypeScript 7" in the README.

Development: `npm run verify:cbmc`, `verify:smt`, and `verify:pal` check the handwritten C around the extracted parser and the SIMD fast paths patched into it with CBMC, Z3, and C with PAL ([Verify the handwritten C](docs/development.md#verify-the-handwritten-c)); the shipped native code is unchanged.

Development: `npm run test:native-sanitize` replays a seed corpus through the native extractor built with AddressSanitizer and UndefinedBehaviorSanitizer (plus `leaks` on macOS and LeakSanitizer on Linux), and `npm run fuzz:native` fuzzes it with libFuzzer. Both compare the SIMD and scalar builds and check the results against a reference ([Sanitizers and fuzzing](docs/development.md#sanitizers-and-fuzzing-of-the-native-extractor)).

Removed:

- The standalone JavaScript and TypeScript compiler experiment (`src/compiler.mjs`, `src/compiler.cjs` and its `src/compiler-*.cjs` modules, `bin/tmt-compile.mjs`, `native/compiler/`, `docs/compiler.md`, the `TmtPulseCompiler` proof and its tests and benchmarks) has moved to its own project, [pulsec](https://github.com/t-k/pulsec). Mutation analysis never used it, and its native addons were never published, so the `targeted-mutation` command works as before. The package no longer contains those `src/compiler*` files: code that imported them from `targeted-mutation` should move to `pulsec` and its `compile()` (pulsec 0.4.8 declares TypeScript 5.9 or 6 as an optional peer, so npm refuses to install it next to TypeScript 7 unless the project's override covers it). `npm test` no longer builds the compiler addons. The native extractor and its F★/Pulse proofs are unchanged.

## 0.11.9

Changes you may notice after upgrading:

- The large temporary-copy warning (`Warning: Copying a large project ...`) is now computed after the copy finishes and appends the top copied paths (up to three relative paths with byte and file counts, ordered by bytes when the byte threshold is reached and by file count when only the file threshold is reached), so it is immediately clear which directories or files to narrow with `--copy-exclude` or `--copy-include`.
- Default `stderr` large-copy warnings are now emitted once per CLI session (per copy configuration) instead of repeating for every trial copy created during parallel runs. Callers passing an explicit `onLargeCopy` callback still receive every notification (now including `topPaths`).

## 0.11.8

Changes you may notice after upgrading:

- A git worktree checked out below the project root (for example `.claude/worktrees/feature`) is no longer copied into trial copies, discovered as source, matched by a file or test pattern, or counted in the checkpoint context, and a source file inside one that is named on the command line is refused like any other path left out of the copy. Pass `--copy-include PATH` to copy one. Submodules are copied as before.
- A run with `--config` on the command line applies a baseline entry only when every place the code occurs in the file is recorded, as runs with `--test` or `--since` already do; otherwise the finding is reported with a warning. Another configuration runs another suite, which could give a new gap the ID of a recorded one and hide it. Set `"config"` in the project configuration when the project always runs with it.
- `--after-failed-trial` now also runs after Vitest source-rewrite runs (`--audit`, a session that fell back, generated witness runs), `--witnesses` attempts, `--undo-changes` trials and `--suggest-assertions` replays that did not pass.

Fixed:

- Vitest sessions with shared resources (`--worker-env`, `globalSetup`, `fileParallelism: false`): the next Vitest instance of a copy opens only after the previous one has finished closing, for up to `--timeout` (at least five seconds) instead of five seconds, so a slow `globalSetup` teardown no longer meets `EADDRINUSE` and a silent fall back to slower trials. This also holds when a stuck worker makes the session replace its instance. A teardown that outlasts the limit ends the run `incomplete` with an error that names the limit.
- On POSIX, the supervisor of an `--after-failed-trial` hook repeats the kill of the hook's process group until the hook is gone, so a kill that reached nobody no longer leaves tmt waiting for the hook to run out its time. The hook result reports how the hook ended.

## 0.11.7

Changes you may notice after upgrading:

- Shard assignment and `--list` order now compare paths, rules and replacements by code unit instead of the locale (`src/scope.mjs`), so every machine produces the same shards. Projects whose file paths differ in letter case or punctuation (for example `B.ts` and `a.ts`) may see candidates move between shards once. Paths are also compared with `/` on Windows, so a Windows machine may see the same once.
- Each checkpoint outcome now records the campaign context it was produced under, and only outcomes from the current context are reused (`src/checkpoint.mjs`), so two runs sharing one `--checkpoint` file no longer reuse each other's results. Symbolic links in the project count toward the context (link target and linked file content). Checkpoints written by earlier versions are not reused.
- `.length`, `.size` and `.byteLength` are treated as non-negative for threshold and boundary reachability only when the receiver is a built-in value written in place (a literal, `new Map`/`Set`/`ArrayBuffer`/typed array, `Object.keys`, `Array.from`, ...) (`src/analysis.mjs`). A variable's length may come from a user object, so gaps that need a negative value are reported again.
- `--witnesses` rejects `--shard` and `--checkpoint` instead of silently ignoring them (`bin/tmt.mjs`).
- The checkpoint context includes `--worker-env`, so outcomes recorded under another per-copy environment are not reused.
- `--temp-dir` (or `TMT_TMPDIR`) inside the project is refused before anything is copied.
- `--runner node`: when a child process or `Worker` ran without recording (no preload in its environment, inline code), the report has `capabilities.reachability: false`, surviving edits are `survived` rather than `unreached`, and `--require-exercised` counts only kills.
- A baseline read in a run narrowed by `--test`, `--related`, `--project`, `--spec`, `--exclude-rule` or `--copy-exclude` is treated as a partial run, like `--since`, `--lines` and `--shard` (`src/baseline.mjs`): a new finding that gets the same ID as a recorded one is reported with a warning that names the options. `--write-baseline` from a partial run no longer overwrites the entry of a different finding with the same ID. The same selections set in the project config still count as the project's full run.
- `baseline` and `skipKilledFrom` in the project config are resolved against the project root, like `config`, `spec`, `tsconfig` and `checkpointFiles` (`src/project-config.mjs`). The `--baseline` and `--skip-killed-from` flags still resolve against the current directory.
- SARIF `artifactLocation.uri` is relative to the root of the Git repository that contains the project (for example `packages/app/src/cart.ts`), with `uriBaseId` `%SRCROOT%`, so GitHub code scanning links findings from a nested package to the right file. Outside Git, paths stay relative to the project root.

Added:

- `--worker-env NAME=VALUE` (repeatable; `"workerEnv"` in the config) sets an environment variable separately in each temporary copy, with the placeholders `{worker}`, `{worker*STEP+BASE}` and `{tmpdir}` (for example `PORT={worker*10+19900}` or `TMPDIR={tmpdir}`). Every copy also gets `TMT_WORKER_INDEX` (0-based, distinct among copies running at the same time) and its own `TMT_WORKER_TMPDIR`. With `--worker-env`, or a Vitest config that has `globalSetup` or `fileParallelism: false`, a session keeps one Vitest instance per copy open at a time, so a suite whose ports `--worker-env` separates per copy no longer fails with `EADDRINUSE` when `--concurrency` is above 1 (a suite that keeps one fixed port still needs `--concurrency 1`).
- `--temp-dir DIR` (or `TMT_TMPDIR`) chooses where project copies are made.
- `--summary by-function` counts survivors, test gaps and unreached edits per file and enclosing function, in text, Markdown and JSON (`functionSummary`).
- The final `--progress` line includes the status tally, the text report says so when no test reached any selected edit, and the recording run beside a session reports `Recorded comparisons` instead of a second `Baseline passed`. The focused recording run no longer runs beside the session under `--concurrency 1`.
- A second-stage run with `--skip-killed-from` keeps the prior report's survivors and test gaps at places this run does not reach (marked `"evidence": "prior-report"` and `priorSurvived`), so the report is the final verdict across both runs and `--fail-on-gaps` and `--write-baseline` cover both suites. The README adds the two-stage recipe (unit tests, then integration tests).

Fixed, extraction and compiler:

- Collecting comparisons no longer aborts with a native `TypeError` when a right operand ends in a non-ASCII identifier such as `age < 上限`.
- Overload signatures of a private method (`#accept(v: number): boolean;`) are no longer reported as duplicate private names, which dropped the whole file from analysis.
- A line break between `yield*` and its operand is accepted, as in ECMAScript, and a `<` on the line after an import type or a `typeof import(...)` query is a comparison, as in TypeScript; forms that `tsc` rejects get a diagnostic.
- Without the native compiler addon, a local export without a runtime binding (`export { Interface }`) reports `UNBOUND_RUNTIME_EXPORT` instead of being emitted, and the addon's `emitTypeScript` no longer frees an uninitialized pointer on bad arguments.
- On Windows, `npm test` no longer fails in `pretest` (the dev-only compiler addons are skipped with a warning), and `scripts/publish-packages.mjs` starts `npm.cmd` through a shell.

Fixed, reachability and gates:

- `--require-exercised` no longer depends on the CLI's guess for plain source-rewrite runs (Vitest `--audit`, or the fallback after a session baseline error): the report states `capabilities.reachability: false` itself, so a survivor in a file no test loads is never counted as exercised. `--undo-changes` no longer runs the baseline suite a second time there.
- A for-loop counter redeclared in a scope around the comparison (a sibling declaration, a catch binding, an inner `for`) no longer gets a non-negative constraint.
- `sequence-end/v1` treats `find`/`findLast` over one element as the same search only for the built-in searches of a plain array; overridden methods, a callback that changes the array and a patched `Array.prototype` count as unknown.
- The `clamp-bound/v1` hint for a dropped lower bound asks for a value below the lower bound (it said "exceeds").
- `--skip-killed-from` with several reports: one report's kill of an edit stands against another report's survivor of it, also for an edit the current run did not plan.
- The second stage of a two-stage run carries the first stage's survivors and gaps also for a file its own tests never load (those edits were `unevaluated` and their gaps dropped).
- `--shard` and `--list` order candidates alike on Windows and POSIX machines of one matrix.

Fixed, `--undo-changes` and weakened tests:

- On a hunk that only adds lines, sub-hunk trials cover only `&&`/`||` terms and object properties that lie entirely in the added lines, so adding an array element or a call argument no longer yields a false `UNTESTED CHANGE`.
- `--related --undo-changes` uses files whose diff only removes lines to find related tests, and files marked `-diff` in `.gitattributes` are compared as text.
- Weakened-test detection (`--since`) works when the project is a subdirectory of its Git repository, keeps the Vitest projects `--related` resolved in every run, and reports `weakened` only when a control run with the current tests on the same selection lets the edit survive. A test file deleted since the revision is left out of that control run.

Fixed, baselines and configuration:

- Checking legacy comparison entries in a baseline no longer takes time quadratic in its size.
- `related: true` in the project config under the `node` or `playwright` runner is ignored with a warning and no longer drops the configured `tests`.

Fixed, signals and hooks:

- After the first `SIGINT`/`SIGTERM`, `--witnesses` and the asynchronous plain-source trials stop the running test runner and start no new trial or project copy; items that never started, or whose follow-up trials were cut, are `unevaluated` with `Interrupted by signal (...)`, and a run whose baseline was stopped is `incomplete` instead of `baseline_error`.
- On POSIX, an `--after-failed-trial` hook that the tool's own process starts (Playwright sessions, source-rewrite trials, fresh runs) runs under a supervisor in the tool's process group (`src/hook-process.mjs`): a timeout, Ctrl-C or the tool exiting stops the hook and everything it started. No hook starts after an interruption. A hook inside a warm Vitest worker is still started by the worker directly.
- A `--runner node` source-rewrite run (`--audit`) whose baseline a signal stopped is `incomplete` with its edits `unevaluated`, and a trial the signal cut is `unevaluated` instead of an error.
- A two-edit witness plan runs its single-edit trials one after the other, so `--witnesses` stays within `--concurrency`; witness verification keeps `-0` apart from `0`; on Windows, `witnessPlans` written with `/` are no longer ignored.
- An `--after-failed-trial` command run after a source-rewrite trial gets the `--worker-env` values of that trial's copy instead of same-named variables from the environment tmt was started in. With trials running beside each other, each command gets the values of its own trial.

Fixed, `--runner node`:

- A comparison edit that survives where a child or `Worker` ran unrecorded is reported as a gap, so `--fail-on-gaps` sees it.
- Child processes and `Worker` threads that a test starts no longer boot their own `node:test` harness (`src/node-test.mjs`, `src/node-test-preload.mjs`). This removes test-protocol frames from a child's stdout and the selection mismatch a `Worker` caused, and keeps the instrumented baseline; their coverage is still recorded.
- A `Worker` ended with `terminate()` keeps the coverage it reached before its messages. A `Worker` terminated before a pending write, created with an `env` or `execArgv` that lacks the preload, or started from inline code (`eval: true`), makes the run report no edit `unreached`: a surviving edit stays `survived`, and `--require-exercised` then counts only kills.
- A trial that a signal cut in an instrumented `--runner node` run is `unevaluated` instead of an error.

Fixed, Vitest:

- A `globalSetup` in the root Vitest config of a workspace limits trials to one instance at a time, as a project's own does.
- `--suggest-assertions` no longer suggests pinning values that change from run to run, or that look like UUIDs, date-times or current epoch milliseconds (`src/assertion-strength.mjs`).
- The overall session limit gives each edit a trial and a control run of up to `--timeout` each for every test file that reaches it, so a slow suite no longer ends `incomplete` while every pass finishes in time.

Fixed, Playwright:

- Coverage that a page reports in `beforeAll` is recorded as reached by the test the hook runs under, and coverage reported in `afterAll` is no longer credited to a test of the next spec file.
- A warm `survived` verdict on an edit that the `webServer` process ran is marked `"warmServer": true` and counted in the text report, because a server-side cache can hide such an edit from the control run; `--verify-trials N` re-runs those survivors on a fresh server first.
- Isolated trials run the whole spec files of the reaching tests, so a test keeps the earlier tests of its file that it depends on.
- `--after-failed-trial` also runs in the Playwright source-rewrite path (`--audit` and session fallbacks) and after a `--spec` witness run that did not pass.
- The overall session time limit (also for Vitest sessions) grows with `webServer` starts (reserved from the configured `webServer.timeout` before each start), hooks and trials added later, so a session no longer ends `incomplete` while it is making progress.
- `--test` no longer reports a selection mismatch for files of dependency projects (such as a login setup project), and a real mismatch names the missing and unexpected files.
- A managed loopback HTTPS `webServer` with a self-signed certificate is harvested, so SSR-only branches are no longer `unreached`.
- A spec for `jsx-disabled-drop-left/v1` attaches its witness to the left-operand deletion a warm session reports.
- On Windows, a recorded `webServer` or browser PID is stopped only when its creation time still matches.

Release and CI:

- Publishing waits for the full CI workflow and for a check that the tagged commit is on `main` (`.github/workflows/release.yml`).

## 0.11.6

- Stop dropping source directories by name (`src/vitest.mjs`, `src/scope.mjs`): `reports` and `docs.local` are tool output only directly under the project root, and discovery skips `build`, `dist` and `coverage` only at a package root (the project root or beside a `package.json`). `src/reports/` and `src/build/` were silently left out of copies and discovery before.
- Make the checkpoint context follow the trial copy (`src/checkpoint.mjs`): files under `build`, `dist` and dot directories other than known tool-state directories (`.claude`, `.vscode`, `.next`, ...) now invalidate a checkpoint when they change, and so does another tool version. Existing checkpoints are not reused after the upgrade.
- Apply a baseline entry in a run over part of a file (`--since`, `--lines`, `--shard`) only when every occurrence of the same code in the file is recorded (`src/baseline.mjs`), also for entries found by migrating an older ID; an ambiguous entry leaves the finding reported, with a warning (`suppressed.ambiguous` in JSON).
- Take an existing path that contains `[`, `]`, `{` or `}` as written for file arguments, `--test` and `--exclude` (`src/project-config.mjs`, `src/scope.mjs`).
- Clamp session and supervisor watchdog delays to the timer range (`src/timer-limit.mjs`): a limit above 2^31-1 ms fired after 1 ms and ended large campaigns at once.
- Retire the PID file of a supervised runner that has ended (`src/runner-process.mjs`, `src/weakened-tests.mjs`), so cleanup after an interruption cannot signal a reused PID.
- Keep the coverage of a `node:test` child process that a test stops with a signal (`src/node-test-preload.mjs`); its mutations were reported `unreached`. Windows cannot run code in a process it terminates, so the limitation remains there.
- Report a Playwright session with a managed-server breakdown as `incomplete` (exit 1) instead of complete (`src/playwright-session.mjs`, `src/playwright-plan.mjs`).
- Count only kills for `--require-exercised` when Playwright trials are source rewrites (`src/exercise-gate.mjs`), report survivors that `--spec` does not name (`src/analysis.mjs`), and record `sourceDigests` only for files unchanged since the run began (`bin/tmt.mjs`).
- Run the F* verification on pushes to `main` and before a release is published (`.github/workflows/`).

## 0.11.5

- Emit initial evaluation ETA estimates on `stderr` when `--progress` is enabled (`src/cli-output.mjs`, `src/conventional.mjs`, `src/standard-session.mjs`, `src/playwright.mjs`, `src/node-test-instrumented.mjs`, `src/analysis.mjs`, `src/checkpoint.mjs`): compute wave-based estimates (`ceil(runnable / effectiveWorkers)`) from measured baseline elapsed time and actual runnable trial counts across Vitest (`plan.pendingTrials`, serial for `--isolated-trials`), Playwright (both session `plan` and `--audit` / source-rewrite paths using `baseline.elapsedMs`), and `node:test` (instrumented and source-rewrite/audit paths with side-effect-free `checkpointStore.has()`), while keeping `stderr` silent when `--progress` is omitted and preserving the public JSON `baseline` schema.
- Fail fast with an actionable error (`exit 1`) when explicit `--lines` targets do not match any selected source files or are excluded by `--exclude` (`src/scope.mjs`), including partial mismatches, empty-directory scopes, and mixed unmatched/excluded targets, while preserving `no_sites` (`exit 0`) for clean `--since` diffs and standalone non-JS directories without `--lines`.
- Improve CI and build reliability (`scripts/`, `.github/workflows/`): speed up builds and test suite execution, resolve Dependabot/Vitest 4.1 peer-set install crashes, and link the C port in documentation.

## 0.11.4

- Fix checkpoint fingerprinting and stale-reuse CI gate hazards (`src/checkpoint.mjs`, `src/project-config.mjs`, `bin/tmt.mjs`): stream-hash all copied non-code fixture inputs by default (including files > 4 MiB and nested fixture directories), add `--checkpoint-file` / `checkpointFiles` (protected against output-path collisions) and `--checkpoint-env` / `checkpointEnv` (hashed without storing plaintext values), and report granular `invalidationCategories` (`source`, `fixture`, `env`, `options`) alongside human-readable `invalidationReason`.
- Fix multiline logical operand selection under `--lines` and `--since` (`src/builtin-mutations.mjs`): intersect `--lines` and diff hunks against each operand/operator's relevant span (`selectionSpan`) instead of requiring every line of the enclosing multiline expression to be selected, preserving identical public mutation IDs across focused and full-file scans.
- Pass `--text` to `git diff` in `--since` scope discovery (`src/scope.mjs`) so `.gitattributes` `binary` or `-diff` settings on JavaScript/TypeScript source files never drop changed lines.
- Fix Node and Playwright baseline error reporting (`src/node-test.mjs`, `src/playwright-session.mjs`, `src/playwright.mjs`): preserve bracketed Node error codes (e.g. `AssertionError [ERR_ASSERTION]: ...`) and the first non-internal application stack frame on module-load failures, validate Playwright `--project` filters (supporting case-insensitive and `*` wildcard matching) before booting `browserServer` / `webServer`, and preserve Playwright CLI stderr errors when JSON reports contain empty `errors`.
- Unify public edit IDs across instrumented Node and `--audit` source-rewrite runs (`src/analysis.mjs`) by preserving canonical `renderBuiltinSwitches` IDs on shared built-in edits, and emit phase progress (`baseline`, `recording`, `source-rewrite`, `witness`, `audit`) with elapsed timings and exact settled trial counts.
- Emit an explicit `stderr` warning and JSON `configNotice` when `--list` skips executable `targeted-mutation.config.mjs`, identifying the fallback scope and recommending `targeted-mutation.config.json` for matching CI previews.
- Make `.TSX` / `.JSX` dialect and source-file extension inference case-insensitive (`src/source-text.mjs`, `src/scope.mjs`) and enforce one unified `INVALID_JSX_ENTITY` file/span diagnostic across all compiler backends (native Pulse, explicit options, source maps, TypeScript compatibility targets, and `SharedArrayBuffer` / `TypedArray` inputs) for out-of-range Unicode JSX numeric character references (`> U+10FFFF`).
- Fix Playwright `--spec` rule matching (`src/operator-analysis.mjs`) to match and seed diagnostics per edit identity so sibling rules at the same site (e.g. `comparison-boundary/v1` vs `comparison-threshold/v1` or `||` left-drop vs right-drop/`&&`) never cross-attach requirements or witnesses.
- Fix Playwright source-rewrite orphan process cleanup (`src/playwright.mjs`, `src/playwright-server-preload.mjs`): inject server preload and record `lstart`-signed `webServer` / child PIDs during source-rewrite runs, terminating verified descendants in `finally` while refusing to signal unsigned or mismatched PIDs.
- Improve CLI reliability and tooling: document `--checkpoint FILE` as a required argument in `--help`, handle `stdout` `EPIPE` while preserving the unified gate/error exit code, include structured `gate` policy and verdict metadata in JSON reports, update `test/playwright.integration.mjs` progress prefix matching and failure diagnostics, and declare `@stryker-mutator/vitest-runner@10.1.1` in `devDependencies` for `npm run evidence:m0`.

## 0.11.3

- Fix baseline identity and guarded v2 suppression (`src/baseline.mjs`): include the whitespace-normalized (literal-preserving) comparison expression in `findingKeyBase` for comparison diagnostics so distinct comparisons in the same file never collide on bare operator/threshold tokens, validate v2 metadata (`comparison`, `file`, `kind`, `rule`, `replacement`, `code`) during `applyBaseline`, safely migrate matching legacy v2 entries (`suppressed.migrated`, preserving reasons on `--write-baseline`), and surface mismatched legacy entries (`suppressed.mismatched` and `stderr` warnings) instead of silently suppressing new gaps.
- Fix `--skip-killed-from` + `--sample-prior-killed N` across Playwright, Vitest, and `node:test`: propagate canonical `sampledPriorKeys` through `shiftTrials`, `sessionVerdicts`, and `completeAnalysis` (sharing a single budget across static and derived edits), report the current runner's verdict (`status`, `evidence`, `tests`, and diagnostics) for sampled edits, retain the prior verdict separately under `priorKilled`, and include `samplePriorKilled` in checkpoint context hashing.
- Enrich SARIF 2.1.0 comparison `INPUT GAP` / `ASSERTION GAP` messages with concrete comparison expressions, missing inputs, reaching tests, and `exampleCall`, populate machine-readable `result.properties` (`findingId`, `rule`, `comparison`, `witness`, `exampleCall`, `tests`, etc.), and omit `startColumn` when no column is known instead of fabricating `1`.
- Enable `--audit` on `--runner node` as the documented uninstrumented source-rewrite fallback (bypassing prior-report and checkpoint reuse), align `README.md#profiles` and CLI help with `node:test` operand recording, and emit dependency-free `assert.equal(...)` (`node:assert/strict`) suggestions and `--emit-todos` scaffolds for `--runner node`.
- Fix `--witnesses` specification contracts: compute 1-based `column` in `prepareContracts` / `evaluateContracts` (and avoid `:undefined` in text/Markdown renderers), honor `// tmt:ignore[...]` in both contract and automatic witness rules without consuming `candidateLimit`, enable unused/audit ignore warnings in witness mode, mark `evaluation: "incomplete"` when `--audit-ignores` encounters a runner error, and avoid emitting ineffective `// tmt:ignore[change-undone]` selectors in `explain`.
- Fix `--playwright-locator-hints` propagation for comparison rules (`sessionVerdicts` / `completeAnalysis`), `--isolated-trials`, and checkpoint resume, and document the observed attributes (`[role="status"]`, `[role="alert"]`, `[data-testid]`).
- Separate public-mutant checkpoint counts (`checkpoint.applied`) from storage-record counts (`checkpoint.records`) across Vitest, Playwright, and `node:test`, and label Playwright `--progress` start summaries as `static switch(es)`.
- Unify empty-directory path scope handling: explicitly selecting an existing directory with zero JavaScript/TypeScript files now returns a structured `no_sites` report (`exit 0`, or `exit 1` with `--require-exercised`) across Vitest, Playwright, `node:test`, and `--undo-changes`.
- Ergonomics and documentation: emit a consistent `capabilities` block (`toolVersion`, `runner`, `operandRecording`, `thresholdSynthesis`, `reachability`) in JSON reports, include `[findingId]` and `// source test:` comments in `--emit-todos`, group overlapping whole-hunk and sub-hunk `UNTESTED CHANGE` findings in text/Markdown while keeping JSON entries separate, attach `reachedTests` to `INPUT GAP` diagnostics, and add a minimal CI setup guide to `README.md`.

## 0.11.2

- Add HTTP 1xx status boundary notes and ready-to-paste `tmt:ignore` selectors (`comparison-boundary@col` / `comparison-threshold@col` / `comparison-margin@col`) for `INPUT GAP` diagnostics on HTTP status checks (`res.status < 200`, `resp.statusCode < 200`, `statusCode < 200`, or same-operand HTTP range comparisons such as `status < 200 || status >= 300`), surfaced consistently in text, Markdown, `explain`, and SARIF output without suppressing real gaps or conflating them with `likely-equivalent`.
- Fix CLI positional resolution (`resolveAnalyzePositionals`) so an absolute path to a non-project subdirectory inside the current project root resolves symmetrically with relative subdirectory paths (`project: "."`), while preserving lexical inside-cwd validation for relative symlinks pointing outside the project root.
- Improve `no_sites` diagnostics across `--list`, Vitest, Playwright, and `node:test` (in both text and Markdown) to distinguish directories with zero JavaScript/TypeScript source files (`no JavaScript/TypeScript source files matched`) from scanned files that contain zero edit candidates (`scanned N file(s)`).
- Avoid redundant isolated fresh-run timeout re-execution in Vitest multi-module sessions (`settleInThread`) when one test module has already timed out and sibling modules remain `open`, while preserving `killed` precedence across arrival orders by deferring provisional `timeout` streaming until sibling modules finish.
- Count `timeout` edits as exercised under `--require-exercised` on reachability-instrumented runners (keeping non-instrumented `--runner node` fallback strict to `killed` only), and report per-file `timeout` counts separately from `other` in text file summaries and Markdown tables.

## 0.11.1

- Fix SARIF 2.1.0 output: add a dedicated `survived-mutation` rule for unclassified `SURVIVED` findings (preserving `input-gap` strictly for diagnosed input gaps and recognizing both Vitest and Playwright confirmed witnesses as `witness-gap`), and percent-encode URI path segments in `artifactLocation.uri` while rejecting out-of-root, drive-letter, UNC, and root-relative paths.
- Fix `--skip-killed-from` across Vitest, Playwright, and `node:test`: unify comparison `swap` keys between session `EqualityOperator` and focused `comparison-boundary/v1` edits, pre-filter prior-killed and checkpointed threshold/margin shifts before session submission (while bypassing reuse under `--audit` and `--audit-ignores`), require matching prior and current `sourceDigests`, preserve verified prior kills through Playwright's source-rewrite fallback without letting prior-report or checkpoint-restored kills confirm other unconfirmed survivors in the same file, and key checkpoints by Playwright `--project`, `--audit`, `--spec`, and `--playwright-locator-hints`.
- Add instrumented baseline execution for `--runner node` (`--import` preload propagated via `NODE_OPTIONS` with child-process clean-env detection and concurrent subtest support): records comparison operands, synthesizes `comparison-threshold/v1` and `comparison-margin/v1`, classifies `INPUT GAP` and `ASSERTION GAP` (including under concurrent `node:test` subtests), skips `unreached` edits, and aligns `--require-exercised` with coverage-instrumented runners (falling back automatically to source rewrites with an explicit capability note when instrumentation is unavailable).
- Fix duplicate enclosing-site suppression (`enclosing-suppression.mjs`) to match the AST direct left operand span (`leftSpan`) and obligation form, persist a `coveredBy` link in JSON so `explain` and `--verbose` remain traceable without exposing bare `survived` lines in default text output, and fix `--shard` × `--exclude-rule comparison-boundary/v1` so derived threshold/margin edits are assigned cleanly to shards while labeling `--list` counts as static seed edits.
- Improve reporting and workflow ergonomics: assign stable `findingId` values before display deduplication and print the full 20-character `[tmt-...]` ID in text and Markdown reports, add `file:line[:col]` location lookup to `explain`, report actual applied checkpoint counts and `baseline skipped (...)` instead of `0 baseline tests`, reconcile skipped counts in Playwright `--progress` logs, add `--ignore-likely-equivalent` with a distinct `likely-equivalent` tally, and add `--markdown-summary`, `--sample-prior-killed N`, and opt-in `--playwright-locator-hints`.

## 0.11.0

- **Breaking / narrowing behavior for `tmt:ignore[rule@col]`**: Column-qualified selectors (`// tmt:ignore[rule@col]`) now strictly match only the mutation site at column `col` (no longer matching every mutation on the line), and single-line chained `&&`/`||` operands report distinct columns so each branch can be ignored independently. Existing CI suites that relied on `@col` matching other columns on the same line should remove `@col` or specify the exact column. Also adds diff-facing `:mutation` aliases (`Math.ceil`, `||`, `??`, etc.) and detects redundant `tmt:ignore` comments on auto-suppressed mutations.
- Fix false `ASSERTION GAP` verdicts on `|| -> ??` when both operands evaluate to `false`, add Proxy/getter-safe short-circuit property-guard absorption, fix `--mutators full` baseline hit inflation on nested switches inside short-circuited RHS literals, and split `unstable` `statusReason` messages between 0-hit and test-inventory mismatches.
- Improve text and Markdown reporting: include comparison expressions and operand names on comparison `INPUT GAP`s (preserving stable `findingId`), collapse duplicate comparison witnesses and same-location gaps consistently across text, file summary table, and `--format markdown`, omit diagnosed and baseline-suppressed survivors from default non-verbose lists, collapse unloaded source files into `Unloaded by tests: <file> (<N> unreached edits; consider --exclude)`, unify Playwright switched-session `unreached` verdicts, separate `skipped (prior report)` in summary tallies, include `id` and snippets on `change-undone/v1`, and add `Did you mean` CLI flag typo suggestions.
- Reduce equivalent-mutant noise and strengthen suggestions: propagate lexical `const` non-negativity in `reachability.mjs`, emit `likely-equivalent` notes with ready-to-paste `tmt:ignore` selectors for `Math.max(..., 0)` clamps, `* 0.5`/`/ 2` rounding, non-falsy lookup tables, and zero-difference boundary guards (`if (a <= b) return 0; ... a - b` / `a >= b ? 0 : b - a`), fix `--suggest-assertions` in `jsdom`/`happy-dom` environments (supporting `node:url` path resolution, read-only DOM queries, outer `describe` variables, depth-3 DOM snapshots, and array element narrowing), synthesize `example call` hints for direct-return comparisons, and resolve same-file `interface`/`type` aliases and descending sorts in `--witnesses`.
- Speed up `--since` weakened-test detection with parallel warm Vitest 4/5 IPC sessions narrowed to changed test files (with automatic isolated fallback and `AbortSignal` propagation), improve Playwright `--progress` with active-trial counts, throttling, and ETA, annotate `--list --skip-killed-from` without changing shard order, and add `targeted-mutation explain <id> [--from FILE]` and `--emit-todos FILE` (exclusive create).

## 0.10.7

- Lead Playwright session timeout `statusReason` messages with the limit that actually triggered (for example `Playwright test timed out after 60s (trial limit: 120s, ...)` when a test hits its own `playwright.config` or fixture/hook timeout, or `Playwright timed out after 120s (after test timeout: 60s, ...)` when teardown hits the trial deadline), preserve per-project configured timeouts independently across duplicate-named projects, avoid misreporting per-test `test.setTimeout()` overrides as trial-budget caps, include the timed-out test name (`test: "..."`), and preserve sub-second / millisecond precision when needed.
- Document in `README.md` and `docs/analysis.md` that launching `node` through a version-manager shim (such as Volta or asdf) can cause `timeout` or CI to return before the underlying `node` process finishes flushing partial reports on `SIGTERM`, and note how to invoke the resolved `node` binary directly or wait for the output file.

## 0.10.6

- Coalesce back-to-back duplicate `SIGINT`/`SIGTERM` bursts (within 250ms, such as GNU `timeout` without `--foreground` sending the signal to both the child PID and its process group) and keep CLI signal handlers active until report output finishes, preventing 0-byte JSON truncation on graceful shutdown.
- Stream round-validated in-worker Vitest verdicts immediately to JSONL (when `--verify-trials` is `0`) so interrupted runs preserve completed verdicts and live checkpoint entries instead of losing them.
- Respect per-project `playwright.config` `timeout` limits inside Playwright sessions by capping each project individually to `min(projectTimeout, trialTimeout - 2s)` without extending shorter project timeouts, include effective/capped test timeout details in `statusReason`, and document the behavior in `README.md`.
- Persist Playwright `--checkpoint` outcomes incrementally after each completed trial (and on cleanup) rather than waiting for all trials to finish.
- Add a run-specific test-name hint (`report.instrumented.hint` and `Note:` in text output) when `instrumented.differingTests` contains test names within the same project and file that differ only by UUID, hex ID, or numeric ID tokens.

## 0.10.5

- Support runner-specific configuration sections (`"vitest"`, `"playwright"`, `"node"`) in `targeted-mutation.config.json`, `targeted-mutation.config.mjs`, and `package.json#targetedMutation` (precedence: top-level < active runner section < CLI), with prototype-safe merging. When CLI `--runner` overrides the config's top-level `runner`, runner-scoped top-level keys (`config`, `projects`, `tests`, `related`, `concurrency`) and inapplicable config-file options emit a warning to `stderr` and are ignored (while explicit CLI flags still error).
- Handle `SIGINT` and `SIGTERM` (including `timeout`) gracefully on the first signal: abort active runners cleanly, flush partial JSON/SARIF/text reports with `"evaluation": "incomplete"`, `"interrupted": true`, and `"unevaluatedCount"`, clean up temporary copies, and exit non-zero (`130`/`143`).
- Add `--after-failed-trial <cmd>` (`"afterFailedTrial"` in config) to run a cleanup command after failed, timed-out, or errored trials (before the post-trial control run in warm Playwright and Vitest sessions, and after isolated/Node trials), passing `TMT_FAILED_TRIAL_REASON`, `TMT_MUTANT_ID`, `TMT_WORKSPACE`, and `TMT_ORIGINAL`, and forcing isolated recovery when the reset hook itself fails.
- Include phase timing breakdown (`server stop`, `webServer start`, `tests`, `active test`, `completed`, `cleanup`) in Playwright timeout and startup-failure `statusReason` messages.
- Add `--audit-ignores` (`"auditIgnores": true` in config) to evaluate `tmt:ignore`-matched mutants (without mixing in `// Stryker disable`), preserving `status: "ignored"` with `auditStatus`/`auditTests` and emitting a `stderr` warning when a `tmt:ignore` also hides killed mutations.
- Add repeatable `--skip-killed-from <report.json>` (`"skipKilledFrom"` in config) to skip mutations already killed in a prior JSON report (verified against `sourceDigests` so modified source files are never skipped with stale verdicts), marking skipped edits `evidence: "prior-report"`, keeping them out of checkpoints, and excluding them from `--require-exercised` counts of the current run.
- Apply `--baseline-timeout` to instrumented baseline and replay runs in focused analysis and record `timeoutSeconds` or `differingTests` in `report.instrumented` when instrumented recording does not match the plain baseline.
- Clarify `trials.workerStops[].count` (stop events vs per-mutant `workerStopReasons`) in `docs/analysis.md`, add `--progress`/`--checkpoint` and external-state idempotency notes to Playwright documentation, and note inline `/* tmt:ignore[...] */` placement for code formatters in `README.md`.

## 0.10.4

- Record per-location Vitest worker stop diagnostics in `trials.workerStops` (up to the top 10 offending locations sorted by frequency, keyed by Vitest project/module, test ID or test-ID subset, and hit-count transition) with the failing or executed test name(s), sample triggering mutant IDs (including in-flight `activeMutant` on `runner-error`), and `expectedHits`/`actualHits` for `control-hits-changed`.
- Render the top 3 recorded `trials.workerStops` locations in text output (even when `trials.isolated` is `0`) and all recorded locations with `--verbose`.
- Clarify in `docs/analysis.md` how `trials.inWorker`, `trials.isolated`, `trials.fallbackReasons`, `trials.workerStopReasons`, and `trials.workerStops` relate to per-edit `mutants[].fallback` counts (including shared trials and checkpoint-restored edits).

## 0.10.3

- Treat subdirectories inside the current project that have no `package.json`, `tsconfig.json`, runner/tool config, or standalone `src/` + test-root layout (such as feature directories with colocated `*.test.tsx` files) as target paths under `.` in `targeted-mutation analyze [PROJECT] [FILE...]`, and emit an actionable `baseline.hints` suggestion when an explicit non-project subdirectory fails baseline import resolution.
- Include the running `targeted-mutation <version>` in unknown configuration key warnings so stale or mismatched binaries in shared `node_modules` are immediately obvious.
- Make `tmt:ignore` accurate across JSX, multiline logical chains, comparison rules, and single-mutant scoping:
  - Detect standalone JSX `{/* tmt:ignore[...] */}` comments and trailing comments after punctuation tokens via full AST token traversal while excluding `JsxText` display text.
  - Honor `tmt:ignore[rule]` across `comparison-boundary/v1`, `comparison-threshold/v1`, `comparison-margin/v1`, and `comparison-tighten/v1` consistently in Vitest, Playwright, `--runner node`, and `--list`, without suppressing sibling threshold trials when only `comparison-boundary/v1` is ignored.
  - Report multiline logical chain operand-drop (`ignored-operand/v1`) and `nullish-fallback/v1` mutations at their operand/operator location so ignoring one branch does not hide killable siblings, while preserving backward compatibility for `// Stryker disable next-line` and bare `// tmt:ignore`.
  - Support fine-grained selectors (`tmt:ignore[rule@col]`, `tmt:ignore[rule:mutation]`, and inline `/* tmt:ignore[rule] */ expr`) and warn on `stderr` for unused `tmt:ignore` comments or unknown rule names.
- Surface per-lane `worker-stopped` sub-reasons (`control-failed`, `control-timeout`, `control-unhandled`, `control-errors`, `control-hits-changed`, `control-tests-changed`, `runner-error`) in `trials.workerStopReasons` and text `Isolated fallback` summaries.
- Track active in-worker and isolated trial mutants (including synthesized `extra:N` threshold shifts) in Vitest sessions, record `sessionFailure.activeMutants` on unhandled rejections, uncaught exceptions, or runner errors, render them in `Session failure:` text output, and document `--checkpoint` resumption for `unevaluated` mutants and JSX/multiline `tmt:ignore` usage in `README.md`.

## 0.10.2

- Add opt-in `--require-exercised` (and `"requireExercised": true` in `targeted-mutation.config.json`) so CI can fail with exit code `1` when a selected scope has no edit sites or zero edits are exercised by tests (counting `killed`/`survived` on coverage-instrumented runners and `killed` on `--runner node`), and attach a `statusReason` when a focused edit is `unevaluated` because its source file was not loaded by baseline tests.
- Validate explicit `--lines FILE:FROM-TO` targets as regular files within the file's actual line count, failing with exit code `1` on out-of-range line numbers instead of silently exiting `0` with `no_sites`.
- Report actionable baseline errors when Vitest executes zero runnable tests (such as all-skipped test files, reporting `No runnable tests were executed (0 passed, N skipped).` or `No tests were collected.`) while preserving exit code `1`.
- Protect existing `--write-baseline` files from accidental data loss: preserve existing findings and user-written `reason` fields on empty scopes (`no_sites`), partial scopes (`--lines`, `--since`, `--shard`, `--exclude-rule`, `--test`, `--related`, `--copy-exclude`, `--project`, or subset file runs), and incomplete/error runs; add `--replace-baseline` for explicit full replacement and print a concise baseline update summary to `stderr`.
- Exclude invocation-owned output paths (`--checkpoint`, `--json-out`, `--sarif-out`, `--write-baseline`) from `--checkpoint` campaign context hashing (while refusing to overwrite project config/input files), and report `invalidationReason` (`project files changed`, `analysis options changed`, etc.) in JSON summaries and `--progress` output when a checkpoint cannot be reused.
- Generate ready `suggestedTest` assertions for exported unary comparison functions whose threshold is an immutable imported or top-level `const` identifier whose runtime value is a constant safe integer (while avoiding mutable object properties).
- Validate `--exclude-rule` names against all known targeted, focused, and built-in rules with typo suggestions (`Did you mean "..."?`), and apply exclusions consistently across `--list`, focused comparison rules (`comparison-boundary/v1`, `comparison-threshold/v1`, `comparison-margin/v1`, `comparison-tighten/v1`), and runtime sessions without dropping sibling threshold trials when only `comparison-boundary/v1` is excluded.

## 0.10.1

- Parallelize Vitest isolated fallback trials across up to `--concurrency` reusable serial fresh lanes when `--isolated-trials` is not forced and the project does not configure `globalSetup` or `fileParallelism: false`, and print a one-line `Isolated fallback (N): ...` breakdown in text output.
- Stop hiding surviving `nullish-fallback/v1` (`??` -> `||`) edits as `ignored` solely because tests never passed a falsy primitive; rely on TypeScript type-based equivalence (`--type-check`) for truly non-falsy object types and report unobserved falsy inputs as `INPUT GAP`.
- Normalize JSON `mutants[]` entries across all runners and profiles so every mutant includes a unique `id`, a `rule` name (falling back to `mutatorName` for built-in syntax mutators), and an exact `original` snippet matching its `edit` byte span while keeping existing `site`, `mutatorName`, and `operator` fields for backward compatibility.
- Support rule-scoped inline suppression comments (`// tmt:ignore[rule1, rule2] <reason>` matching either full rule names like `comparison-boundary/v1` or base names like `comparison-boundary`, while keeping bare `// tmt:ignore <reason>` for the whole line).
- Exclude hidden directories (such as `.claude/worktrees/`) and `--copy-exclude` paths from `--checkpoint` campaign context hashing so unrelated worktrees or build artifacts do not invalidate resumable checkpoints.
- Fix Node.js 26 LTS compatibility in the native compiler validation addon (`v8::Isolate::GetCurrent()`) and compiler certification tests when `module.stripTypeScriptTypes(..., { mode: 'transform' })` falls back to TypeScript.
- Document default exit codes (`0` with gaps, `2` with `--fail-on-gaps` / `"failOnGaps": true`), external-endpoint mutation safety, and pnpm `minimumReleaseAge` guidance in `README.md`.

## 0.10.0

- Add `--copy-include <PATH>` (`"copyInclude"` in `targeted-mutation.config.json`) to re-include generated files or nested directories excluded by `--copy-exclude` or `--copy-exclude-gitignore`, and emit actionable `baseline.hints` when a baseline import-resolution failure matches a gitignored exclusion.
- Add `--exclude <PATTERN>` (`"exclude"` in `targeted-mutation.config.json`) and `!PATTERN` entries in `files` to exclude files, directories, or globs from mutation while keeping them in temporary copies so tests can import them.
- Automatically default `[PROJECT]` to `.` in `targeted-mutation analyze [PROJECT] [FILE...]` when the first positional argument is a file, glob, negated pattern, or non-project subdirectory inside the current project, while preserving explicit `analyze DIR FILE|GLOB` invocations and project-directory resolution.
- Surface isolated fallback reasons across mutant results (`fallback`), `trials.fallbackReasons` counts in JSON reports, and `--progress` output (`isolated fallback: <reason>`), including `isolated-trials` and `baseline-records-unmatched` alongside per-mutant session reasons.
- Replace `"Stryker was here!"` / `` `Stryker was here!` `` / `["Stryker was here"]` built-in mutation literals with `"tmt-mutated"` / `` `tmt-mutated` `` / `["tmt-mutated"]`.
- Support an optional `reason` field on baseline v2 findings, preserve existing user-written reasons across `--write-baseline` rewrites (refusing to silently overwrite malformed baseline files), and expose suppressed reasons in `report.suppressed.reasons`.
- Add Node.js 26 LTS to the GitHub Actions CI test matrix (`ubuntu-24.04` and `macos-15`).

## 0.9.2

- Persist settled Vitest warm verdicts into the durable `--checkpoint` file before entering isolated fallback:
  - Poll and flush settled warm results to `--checkpoint` in `analyzeConventional` (even when `--progress` is omitted) prior to emitting `isolated fallback` progress updates, waiting for settled result events so `observed` diagnostics are never missed, propagating checkpoint write errors cleanly, and flushing any remaining completed events on `SIGINT`/`SIGTERM` before removing the temporary workspace.
  - Respect `--verify-trials` verification sampling so warm results awaiting fresh comparison remain pending until verified, and include `--verify-trials` in the checkpoint campaign context hash so changing it never bypasses verification with unverified cached outcomes.
- Preserve both `--project` and `--test` filters in Playwright source-rewrite fallbacks:
  - Pass `--project=<name>` ahead of non-variadic `--output` and anchor resolved test file paths (`^...$`) across both source-rewrite and session paths so Playwright's variadic `--project` flag never consumes positional test paths, suffix-matching specs are excluded, leading-dash spec filenames are not parsed as CLI flags, and generated `--spec` witness files are included during witness verification runs.
- Flag unconfirmed source application when Playwright falls back from `no-runtime-switch-observations` (such as an external daemon serving an unchanged prebuilt UI bundle):
  - Preserve `sessionFallbackReason: "no-runtime-switch-observations"` on the report, scope source-rewrite confirmation to files with at least one `killed` trial or specific sites with verified `--spec` witnesses (`baselineWithWitness: "passed"` and `rewriteWithWitness: "failed"`), downgrade unconfirmed `survived` edits to `unevaluated` (`sourceVerdict: "survived"`, `sourceApplication: "unconfirmed"`, `evaluation: "incomplete"`) while suppressing false test-gap recommendations, and print a source-serving warning in text output.

## 0.9.1

- Recover cleanly from Vitest fresh trial timeouts without aborting the remaining mutation campaign:
  - Dispose the timed-out fresh Vitest lane (bounding cancellation and close within one shared deadline, using unique per-trial coverage destinations, and cleaning up completed trial files) and continue remaining queued mutants and threshold extras in a new lane, while aborting cleanly as `incomplete` if a timed-out lane cannot close or a fresh trial hits a runner error.
  - Persist all completed in-worker warm results before starting fresh fallback trials so interrupted campaigns can resume from `--checkpoint` without re-evaluating settled mutants.
  - Surface the active execution stage (`in-worker`, `isolated fallback`) and trial deadline seconds in `--progress` updates.
  - Store structured session failure details (`sessionFailure` with concise `reason`, `exitCode`/`signal`, and a bounded tail excerpt of `stderr`) once on incomplete Vitest and Playwright reports instead of duplicating large shared `stderr` logs on every `unevaluated` mutant row, and print a single `Session failure:` line in text output.
- Report reaching Playwright tests on runtime-switch trials:
  - Attach `reachedTests` (`{ id, project, file, name }[]`, restricted to tests with per-test baseline reachability evidence) to scheduled Playwright runtime-switch trials while keeping `tests` strictly for killing tests and omitting `reachedTests` on `unreached` edits, persisting `reachedTests` in checkpoints and rendering a compact `(reached by: ...)` hint in text output for survivors without a specialized gap diagnostic.
- Document Playwright mutation setups for external daemons with embedded UI bundles in `docs/analysis.md` (covering stale/prebuilt asset detection, report fields to verify, and a minimal loopback Vite proxy + backend readiness/cleanup wrapper) and display a prebuilt-assets hint in text output when every selected Playwright edit is `unreached`.

## 0.9.0

- Add first-class targeted mutation testing for Playwright E2E suites (`--runner playwright` without `--audit`, `operatorExecution: "session"`):
  - Instrument target sources once with pure-JavaScript runtime switches, value-aware agreement probes, and bounded safe-integer comparison operand recorders (`globalThis.__stryker__`, with `BigInt`-free exact base-4 difference extrema tracking beyond 1,024 loop iterations), requiring no Node-only imports inside client bundles, `<script type="module">`, or SSR modules.
  - Drive a warm Playwright `TestRunner` and headless browser server (`launchServer`) with an automatic worker fixture (`context.exposeBinding` + `context.addInitScript` across `pagehide`, `page.close()`, end-of-test frame flushes, and reused `BrowserContext` instances) and a loopback-authenticated Node `webServer` preload (`/__tmt_harvest__` + exit spooling) to collect dual-realm reachability and observations per E2E test.
  - Synthesize `comparison-threshold/v1`, `comparison-margin/v1`, and `--displace-thresholds` from recorded server and browser comparisons, skip provably identical comparison trials via Lean 4 `tmt-decide` under `--deterministic` (verified against independent per-test switch counts and excluding server-boot comparisons), skip unreached edits without running E2E trials, and separate survivors into `INPUT GAP` and `ASSERTION GAP` naming the exact Playwright E2E test.
  - Run only reaching test IDs (`maxFailures: 1`) followed by a mandatory switch-off control run verifying per-test switch hit counts, automatically restarting the server and falling back to an isolated fresh `webServer` trial on `control-differs` or `server-static` switches, with `--isolated-trials`, `--verify-trials N`, `--spec` witness verification, and `ps -o lstart=` PID-signature-verified teardown.
- Share trial execution and expand targeted diagnostics in `--mutators full` across Vitest and Playwright sessions:
  - Align `extreme-swap/v1` (`Math.min` <-> `Math.max`) to ECMA-262 `CallExpression` evaluation order (with lazy, descriptor-only `Math` checks that never invoke getters or trial calls) and share single trial executions between source-equivalent built-in and targeted mutations (`ArithmeticOperator` `+`<->`-` and `*`<->`/`, `MethodExpression` `Math.min`<->`Math.max` and `every`<->`some`, and `Regex` `.test()` anchor drops) while keeping all candidate IDs in reports, shards, and checkpoints.
  - Record receiver nullishness on `OptionalChaining` (`?.`, preserving unparenthesized vs parenthesized chain short-circuiting, `delete`, `with` bindings, indirect `eval?.()`, and erased TypeScript member/generic `this` bindings), condition outcomes on `ConditionalExpression` (`true`/`false`, distinguishing truthiness vs value contexts while always executing side-effecting conditions), and safe-integer trace inversions on complementary `EqualityOperator` (`>=` -> `<`, `<=` -> `>`, `>` -> `<=`, `<` -> `>=`), reporting actionable `INPUT GAP` and `ASSERTION GAP` diagnostics on surviving `full` edits.
- Improve Playwright onboarding, monorepo workspace copies, and CLI usability:
  - Support `webServer.port` alongside `webServer.url` in Playwright configs (matching configured loopback `baseURL` origins while keeping strict single-origin checks on explicit `webServer.url` and stripping credentials from error messages), default `webServer.stderr` to `'pipe'`, and surface server startup `stderr` output on baseline errors.
  - Merge ancestor hoisted `node_modules` alongside local subpackage `node_modules` in `withCopy` (expanding symlinked `@scope` directories safely inside the temporary copy without touching external symlink targets).
  - Accept directory paths in `analyze [PROJECT] [FILE...]` and `"files"` config (respecting `--copy-exclude` and `--copy-exclude-gitignore`), guide users when `analyze <subdir>` omits `.` inside a project root, add `"projects"`, `"deterministic"`, `"displaceThresholds"`, `"isolatedTrials"`, `"verifyTrials"`, `"spec"`, and `"progress"` to `targeted-mutation.config.json` with unknown-key typo warnings, extend short-circuit guard absorption to primitive relational comparisons (`<`, `<=`, `>`, `>=` with `[[IsHTMLDDA]]` protection and `unsure` propagation on objects), clarify `ignored-operand/v1` fallback diagnostics on `??` literal defaults, stream real-time warm Playwright `--progress` updates, and print `--verify-trials` summaries in text output.

## 0.8.1

- Guide CLI users when `targeted-mutation analyze` receives a file path, glob pattern, or missing source file in place of `[PROJECT]` instead of failing with `ENOTDIR`: print a shell-quoted `targeted-mutation analyze . <file...>` hint (including `--` for leading-dash filenames) for paths inside the current directory and `targeted-mutation analyze <PROJECT> <FILE...>` for paths outside it.
- Summarize multiline and long expression edits consistently across `--list` candidate rows, mutant status rows, and `INPUT GAP` / `ASSERTION GAP` descriptions by eliding shared prefix/suffix context (accounting for added outer parentheses and preserving literal spacing) so the edited operand or operator remains visible while keeping full source strings in JSON, SARIF, and baseline IDs.
- Suppress false `ASSERTION GAP` reports on short-circuit conditions:
  - Statically skip equivalent `nullish-equality/v1` edits on declarative local bindings across De Morgan `typeof x !== "object"` / `typeof x === "object"` and explicit `null`/`undefined` short-circuit chains (barring intervening side effects, `with` statements, or lexical `undefined` bindings including named class expressions) while preserving `differsFor: "null"` (`!== undefined` / `=== undefined`) candidates.
  - Evaluate forward-only, switch-free pure short-circuit guard steps during baseline probing so leaf differences absorbed by an enclosing side-effect-free condition are classified as `INPUT GAP` (naming the guard the input must decide) rather than false `ASSERTION GAP`, without invoking getters, calls, `ToPrimitive` coercions, monkey-patched `Boolean`, or nested coverage switches.

## 0.8.0

- Add prebuilt Windows x64 native runtime support (`@targeted-mutation/tmt-win32-x64`) shipping both the native parser addon (`tmt.node`) and the Lean 4 decision executable (`tmt-decide.exe`), installed automatically as an optional dependency on Windows x64 Node.js while preserving the portable TypeScript/JavaScript fallback on other Windows architectures and `--omit=optional` installs.
- Build and verify the Windows x64 native package in CI (`windows-2025`) and the `Release` workflow, including transitive optional-dependency installation checks, clean-`PATH` (`System32`) binary smoke checks, and Windows path-leak checks.

## 0.7.0

- Add native `node:test` runner support (`--runner node`, also configurable via `"runner": "node"` in `targeted-mutation.config.json`):
  - Runs each mutation in an isolated temporary workspace and fresh Node process via `node:test`'s `run()` API and the `runner-process.mjs` supervisor (including Windows process-tree termination on timeout via `taskkill /T /F`), with `--test`, `--concurrency`, `--checkpoint` (incremental per-trial persistence), `--shard`, `--since --undo-changes`, `--baseline`, and SARIF/JSONL output.
  - Classifies nested `describe`/`it`/`t.test()`, duplicate test names, `skip`/`todo` statuses, helper-registered tests across files, `before`/`after` hook failures, module load failures (using baseline test inventory and captured `test:stderr` details so load failures are reported as `error` rather than false `killed`), and malformed/missing reports.
- Improve baseline failure diagnostics across Vitest, Playwright, and Node runners: record collected test files (`baseline.files`) and per-file error locations (`baseline.fileErrors`), and display them in text reports so miscollected specs or failing test files can be identified immediately.
- Improve gap prioritization for timeouts and rounding equivalence:
  - Preserve `statusReason` across Vitest session verdicts (`sessionVerdicts`), focused analysis (`completeAnalysis`), checkpoints, and source-rewrite runners, and render stop reasons (such as `Mutation hit limit reached`, `Vitest test timeout`, `The worker stopped answering`, or `Node test runner timed out`) directly on mutant lines in text output.
  - Detect soundly non-negative `Math.floor` <-> `Math.trunc` mutations as equivalent (`ignored` with `statusReason`), and annotate surviving domain-non-negative `floor`/`trunc` gaps (such as `Math.floor(items.length / total)`) with `equivalenceHint: "likely-equivalent"` and a note in text and SARIF output.

## 0.6.2

- Canonicalize Windows 8.3 short paths (such as `RUNNER~1` under `%TEMP%`) with `realpathSync.native` across project roots, temporary workspace copies, probes, and reporters so path comparisons match Vite and Vitest 5's native realpath resolution, and pass workspace-relative slash-normalized test filters to Vitest CLI runs.

## 0.6.1

- Fix Vitest 4 in-worker session fallback on Windows: resolve legacy `vitest/runners` as a `file://` URL in `src/standard-runner.mjs` so Vitest's Windows `VitestModuleEvaluator.convertIdToImportUrl` does not treat a bare dynamic import specifier as a relative path, and normalize Windows backslashes before calling `vitest.invalidateFile(...)` in warm `--suggest-assertions` sessions.

## 0.6.0

- Add Vitest 5 (tested with Vitest 5.1.2) compatibility alongside Vitest 4 across in-worker switched sessions, comparison tracing probes, warm `--suggest-assertions` sessions, and `--related` discovery:
  - Resolve `TestRunner.getCurrentTest` from `vitest` on Vitest 5 while preserving synchronous `vitest/suite` resolution for Vitest 4 and native CommonJS `require(esm)` preloads.
  - Support Vitest 5's `TestRunner` and `vitest/internal/browser` `startTests` entry via major-version dispatch (ignoring any foreign hoisted `@vitest/runner` 4.x in monorepo dependency trees), fall back cleanly to `source-rewrite` when `experimental.viteModuleRunner` is `false`, and classify `aroundEach`/`aroundAll` (setup, teardown, and post-trial control run) and `while waiting for ...` timeouts accurately.
  - Invalidate Vite 6/7 per-environment module graphs and `vitest.invalidateFile(...)` across warm `--suggest-assertions` trials (and after restoring original sources), while falling back to fresh runs when `globalSetup` is configured.
  - Isolate and disable Vitest 5's default `fsModuleCache` (`node_modules/.vitest-cache`) and Vitest 4.0.11+'s `experimental.fsModuleCache` (`node_modules/.experimental-vitest-cache`) across CLI and programmatic runs (including subprojects) so temporary copies never pollute shared `node_modules` directories.
- Expand the CI compatibility matrix and `scripts/test-package.mjs` to test Vitest 5.1 alongside Vitest 4.0 and 4.1, and update documentation and `docs/how-it-works.svg` for Vitest 4 & 5.

## 0.5.0

- Enable `--type-check` automatically when a nearest or Project References `tsconfig.json` has `strictNullChecks` enabled, lazily creating the TypeScript program only when a file actually queries `nullish-fallback/v1` or `nullish-equality/v1` (skipping `&&`-only files) and falling back silently when inactive. Add `--no-type-check` (`"typeCheck": false`) and `--no-copy-exclude-gitignore` (`"copyExcludeGitignore": false`) to opt out or override project configuration.
- Preserve soundness under automatic type checking by consulting declared types for mutable `let`/`var`/parameter/destructured bindings and guarded properties so closure mutations cannot hide non-equivalent nullish mutants.
- Extend `--suggest-assertions` beyond pure literal-argument subject calls:
  - Pass 1 now also observes bound subject calls with non-literal arguments (`const res = fn(arg)`) and safe read-only expressions inside weak `expect(<expr>).<weakMatcher>(...)` statements.
  - Pass 2 compares observable end-of-test local state when Pass 1 finds no diff (reserving a slot within the 4-trial per-gap budget), generating concrete assertions for Proxy stores (`expect(store.dirty).toBe(true)` without emitting broken whole-object `toStrictEqual` on partial/Proxy objects), DOM elements (`childElementCount`, `scrollTop`, `scrollLeft`, `style.*`, `getAttribute(...)`, `textContent`, and `children[i]` while guarding truncated attributes/styles), and callback/event variables.
- Fix Vitest 4.1 compatibility in `src/standard-session.mjs`: clear Vitest's internal `filesMap`/`idMap`/`taskFileMap`/`reportedTasksMap`/errors state before each `run()` and `runInThread()` round so stale failed/dynamic test modules from an earlier trial do not leak into subsequent `bail: 1` `onTestRunEnd(modules)` snapshots.

## 0.4.2

- Include all `targeted` value-aware rules in `--mutators full` across Vitest sessions, `--list`, and source-rewrite runners (`--audit` / Playwright), lifting inner built-in expression switches outside observed probes so no live mutant is dropped when both sets coexist.
- Recognize single-argument global `Boolean(expr)` calls as truthiness-only contexts in `onlyTruthUsed` (with shadowing detection for declarations, `import = require`, Unicode escapes, and assignments while ignoring type-only imports), preventing false `ASSERTION GAP` classifications on `Boolean(a || b)` when both operands are `undefined`.
- Also exclude element accesses wrapped in erased TypeScript assertions (`satisfies`, `as`, `<T>`) when called or deleted so `sequence-end/v1` probes preserve `this` binding and `delete` semantics.
- Guide users toward `--copy-exclude-gitignore` and `"copyExcludeGitignore": true` in both the large-copy warning and `--help`.

## 0.4.1

- Reuse the temporary project copy created for `--related` discovery in the subsequent mutation analysis session instead of copying the project twice, with single-consumer ownership (`claim()`), workspace mutation detection (falling back to a fresh copy if Vitest config/plugins modify the workspace), and TLA+ lifecycle verification (`CopyReuseLifecycle.tla`).
- Emit both incremental in-worker mutant completion counts and time-based elapsed progress heartbeats (default every 5s) under `--progress` so long-running mutation files remain visibly active.
- Narrow `nullish-fallback/v1` missing-input advice using TypeScript type information when `--type-check` is enabled (e.g. `number | undefined` with `?? 0` suggests only `NaN`, and literal `0 | undefined` with `?? 0` suggests `-0`), while preserving local `NaN` bindings.
- Tailor the large `--related` test-selection warning (`> 20` files) to suggest only options supported by the active execution mode (`--witnesses`, `--audit`, or default Vitest session).

## 0.4.0

- Render full details for comparison-derived `ASSERTION GAP` findings in text output, including the surviving comparison edit, affected test names, witness operands, and assertion advice.
- Resolve nearest and TypeScript Project References `tsconfig.json` files per target file under `--type-check`, add `--tsconfig <FILE>` (and `tsconfig` config), and warn on `stderr` whenever `--type-check` is inactive instead of silently skipping type-based suppression.
- Register active temporary project copies for `SIGINT`/`SIGTERM` cleanup (stopping spawned worker process groups and removing `tmt-*` directories before exit, verified with TLA+ `CopyCleanupLifecycle.tla`), warn on large copies with `--copy-exclude` / `targeted-mutation.config.json` guidance, and emit incremental `--progress` updates for copying, baseline execution, and mutant completion.
- Allow combining `--related` with `--test <file|glob>` to intersect related Vitest specs, add `--baseline-timeout <SECONDS>` and `--baseline-workers <N>` (plus `baselineTimeout` / `baselineWorkers` config) independent of mutant trial concurrency, and warn when `--related` selects a large number of test files.
- Make text output compact by hiding `killed` rows by default, add `--verbose` and `--only-gaps`, clarify multiline `switch` `case`/`default` body-removal edits (`(empty)`), and add `--fail-on-gaps` (and `failOnGaps: true` config) to exit with code `2` when test gaps are reported.

## 0.3.0

- Add `--related` (and `related: true` config) for Vitest to automatically select only test files (and Vitest projects) related to the scoped source files inside a supervised temporary copy, failing with a clear `--test <FILE>` hint when no related tests match.
- Add `--json-out FILE` and `--sarif-out FILE` to write JSON and/or SARIF reports alongside terminal text output, with pre-run output path collision checks across `--json-out`, `--sarif-out`, `--write-baseline`, and `--checkpoint`.
- Improve `--mutators full` summary wording to distinguish non-targeted survivors (`N targeted gap(s) (M other survivor(s))`) and fix singular/plural forms (`1 edit`, `1 test gap`, `1 baseline test`, `1 gap`).
- Improve `nullish-fallback/v1` advice to omit the right-side falsy literal itself (`""`, `0`, `0n`, `false`, `NaN`) from the suggested candidate list, and add `--type-check` (and `typeCheck: true` config) to skip statically equivalent `nullish-fallback/v1` and `nullish-equality/v1` edits under `strictNullChecks`.

## 0.2.3

- Warn once on `stderr` and skip missing `--copy-exclude` (and `copyExclude` config) paths instead of failing with `Copy exclusion does not exist`, so scripts excluding optional build/test outputs work on clean checkouts. Paths escaping the project, targeting `node_modules`, or traversing symbolic links (including missing targets under a symlink) are still rejected.

## 0.2.2

- Fix Vitest 4.1 `bail: 1` compatibility in `assessTrial`: allow uncollected sibling test modules when `reason` is `'failed'` as well as `'interrupted'`, preventing false `unstable` verdicts on killed static-activation mutants.
- Add npm, CI, and Apache-2.0 badges plus the "Targeted mutation testing for JavaScript and TypeScript" tagline to `README.md`.

## 0.2.1

- Populate `tests` on mutants classified as `killed` via `killedBy: "unhandled-error"` in `assessTrial`, ensuring downstream consumers always receive a non-empty `tests` array for killed mutants.
- Omit unset optional keys (`shardKeys`, `checkpointStore`, `exclude-rule`) when forwarding options from `analyzeOperators` to `analyzeConventional`.

## 0.2.0

- Add baseline management (`--baseline`, `--write-baseline`) with line-number-independent stable finding IDs (v2) and AST-aware inline suppression comments (`// tmt:ignore <reason>` on the same line or standalone line above).
- Add SARIF 2.1.0 (`--format sarif`) and NDJSON (`--format jsonl`) output formats alongside text and JSON.
- Add `--list` for dry-run candidate preview without running tests, `--shard K/N` (`--sharding slice|round-robin`) for CI sharding across Vitest and Playwright, and `--checkpoint <FILE>` for crash-safe JSONL resume (verified with TLA+ `CampaignCheckpoint.tla`).
- Add weakened-test detection under `--since REV`: when test files changed since `REV`, surviving mutants are replayed against the old tests and regressions are flagged as `weakened` (and as `weakened-test` in SARIF).
- Add impossible-value reachability filtering (`%`, `&`, `<<`, `.length`, and non-negative 0-based `for (let i = 0; ...; i++)` loop counters) and strict enclosing-site duplicate suppression.
- Add automatic witness rules `composite-key-omit/v1` (template literal and `[...].join(...)` composite keys) and `divide-before-multiply/v1` (`Math.floor`/`Math.trunc` integer rounding order).
- Add project configuration support (`targeted-mutation.config.json`, `targeted-mutation.config.mjs`, `package.json#targetedMutation`), glob expansion for `--test` and source paths, `--copy-exclude-gitignore`, `--exclude-rule`, `--no-config`, and `--progress`.
- Improve real-world ergonomics and accuracy: validate `--test`, `--config`, `--spec`, and source paths before temporary project copy; classify `Object.create(null)` in `copy-dropped/v1` as `nonPlain` (`spreadCoercion` advice); skip `nullish-equality/v1` for `typeof x === "object" && x !== null`; classify post-hit unhandled runtime errors as `killed` (`killedBy: "unhandled-error"`); and report actionable baseline timeout diagnostics without redundant plain-baseline re-runs.

## 0.1.1

- Fix `--witnesses` automatic contract discovery on Windows by preserving OS-native relative paths instead of TypeScript's `/`-normalized `fileName`, and canonicalize `importMatches` against 8.3 short paths and symlinks.
- Add a Windows (`windows-latest`) portable-package CI job and `--portable` mode in `scripts/test-package.mjs` to verify the pure-JS/TypeScript fallback runtime end-to-end on Windows.

## 0.1.0

First public release.

- `targeted-mutation` command with the alias `tmts`: `analyze`, `extract` and `prototype`.
- Default `--mutators targeted` profile combining comparison boundaries (`<`, `<=`, `>`, `>=`), constant-RHS integer thresholds (`comparison-threshold/v1`), Lean-verified variable-RHS comparison margins (`comparison-margin/v1`), and twenty value-aware semantic rules (constant equality, ignored logical operand, `??`/`||` fallback, strict/loose nullish equality, arithmetic swap, `Math.min`/`Math.max`, rounding swap, clamp bound drop, sequence ends, numeric sort without comparator, `every`/`some` quantifier swap, literal-set element pruning, `startsWith`/`endsWith` to `includes`, `replace`/`replaceAll` multiplicity, regex anchor slack, defensive spread copy drop, spread-update individual property drop, merge precedence swap, dropped `await`, and dropped `finally` cleanup call).
- Observation-guided survivor diagnostics on Vitest separating `INPUT GAP` (exact missing input or boundary witness) from `ASSERTION GAP` (exact test that observed a difference and passed), plus newly reached / no-longer-reached expression `effects`.
- `--suggest-assertions`: runs unpinned calls in a warm Vitest session with and without the surviving edit, printing the exact assertion and narrowing multi-key plain objects to the single changed sibling property path (`expect(res.fee).toBe(600)`).
- `--undo-changes` with `--since REV`: reverts each changed Git hunk and independent AST sub-hunk (added `&&`/`||` terms and added object properties) to report `UNTESTED CHANGE`, with dynamic whole-file fallback when a single hunk fails to parse or load.
- `--mutators full`: the complete StrykerJS-compatible mutation set, built in, with no external instrumenter package.
- `--witnesses`: parallel witness search (`--concurrency N`, up to 8 by default), including paired round-trip and public-state contract checks.
- `// Stryker disable` and `// Stryker restore` comments are honoured by both `targeted` and `full` profiles.
- `--since` and `--lines` select a comparison when any of its lines is in scope, and `--since` leaves files that Git ignores out of discovery.
- Vitest 4 sessions decide mutations inside running workers, with an immediate post-trial control run and automatic fallback to a fresh Vitest run when worker state leaks. `--concurrency N`, `--verify-trials N`, `--isolated-trials`, `--timeout SECONDS`, and `--test FILE` control execution.
- Text report on a terminal, JSON report (`schemaVersion: 1`) when piped, `--format` to choose; runner breakdown marks evaluation `incomplete` and exits with status 1.
- Prebuilt native parser and Lean 4 decision executable (`tmt-decide`) for macOS and Linux (glibc) on arm64 and x64, with automatic TypeScript/JavaScript fallback on other platforms.
