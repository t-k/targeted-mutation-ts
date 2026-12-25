# Analyzing a project

Install `targeted-mutation` in the project as described in the [README](../README.md). The examples below use files from this repository's `fixtures/`. In a checkout of this repository, build with `npm ci`, `npm run build:native` and `npm run build:lean`, and run `npx targeted-mutation` in place of `targeted-mutation`.

```sh
npx targeted-mutation analyze fixtures/eligibility src/eligibility.ts --spec spec.json --deterministic --audit
npx targeted-mutation analyze . --lines src/eligibility.ts:1-8 --audit
npx targeted-mutation analyze . --since "$(git merge-base origin/main HEAD)"
```

Arguments after the project root select source files. Without files, the CLI discovers TypeScript and TSX sources. The scope comes from explicit line ranges and added or changed lines relative to a Git commit. The CLI parses each selected file before filtering candidate operator positions. The JSON report has a schema version, extraction outcomes, candidate IDs, trial verdicts and diagnostics. A terminal shows a text summary of the same report; a pipe or `--format json` receives the JSON. Pass `--json-out FILE` and/or `--sarif-out FILE` to write machine-readable report files alongside terminal text output (all output paths, including `--write-baseline` and `--checkpoint`, must be distinct). If one of these files or the baseline cannot be written, the command exits with status 1 and writes no JSON report, so a report never names another exit code than the command's. SARIF locations are relative to the top of the Git repository that contains the project (`packages/app/src/cart.ts` for a project in `packages/app`), with `uriBaseId` `%SRCROOT%`, which is how GitHub code scanning resolves them; outside Git they are relative to the project root. The JSON report keeps project-relative paths. Under `--mutators full`, the summary distinguishes targeted test gaps from non-targeted survivors (`N targeted gap(s) (M other survivor(s))`). `--lines FILE:N` selects a single line. A failed baseline lists the failed tests and their messages under `baseline.failedTests`. An extraction diagnostic or a baseline failure exits with status 1. A successful analysis exits with status 2 when test gaps remain, unless `--no-fail-on-gaps` is given, and with 0 when there are none ([all exit codes](#project-configuration)).

With `--mutators full`, `equality-constant/v1` suppresses duplicate `ConditionalExpression` edits (`true` or `false`) only for equality comparisons with pure operands such as identifiers and literals. Calls and property reads keep both edits because replacing the condition skips their evaluation. Use `--exclude-rule equality-constant/v1` to keep the built-in condition edits alone.

### Look at a project first

```sh
npx targeted-mutation doctor packages/example
npx targeted-mutation doctor packages/example --since origin/main --format json
```

`doctor` prints which test runner and configuration it found and why, the number of source and test files, the size of the copy a run would make, the approximate number of edits in scope, warnings about likely problems, and an `analyze` command to start with. It takes `--runner` and the scope and copy options of `analyze`. It reads files as text and starts neither the tests nor the configuration, so settings that are computed at run time are not seen. The number of edits is an estimate from a sample when the project is large.

### Limit a dogfood or CI run

```sh
npx targeted-mutation analyze . packages/example/src/ranges.ts --since HEAD^ \
  --config vitest.config.ts --test packages/example/test/ranges.test.ts \
  --copy-exclude benchmarks --audit
```

Use `--project main` to select a named Vitest project, or repeat `--project` to include several. Only selected projects determine warm session eligibility. A browser project alongside `main` does not force source rewrites when only `main` runs.

`--config` selects a project-relative Vitest, e2e or Playwright config. Repeat `--test FILE` to run specific, project-relative test files in every phase, including witness runs. `--test '!PATTERN'` leaves files out of that selection. Exclusions need something to select from: another `--test`, the configured `tests`, or `--related`. For Vitest projects, `--related` (or `related: true` in project configuration) discovers only the test files and Vitest projects related to the scoped source files via Vitest's dependency graph inside a supervised temporary copy, failing with a clear `--test <FILE>` hint if no related tests exist. `--type-check` is enabled automatically when a nearest (or Project References) `tsconfig.json` has `strictNullChecks` enabled, lazily creating a TypeScript program only when a file contains `nullish-fallback/v1` or `nullish-equality/v1` candidates (use `--no-type-check` or `"typeCheck": false` to disable, or pass `--type-check` / `--tsconfig <FILE>` explicitly to warn if inactive). It skips statically equivalent `nullish-fallback/v1` and `nullish-equality/v1` edits (while preserving unsound cases such as `number | null` with `?? 0`, indexed access without `noUncheckedIndexedAccess`, `{}`, `void`, and shadowed `undefined`). With Playwright the files are passed to `playwright test` as path filters, so a suite with several browsers and many specs can start with the one spec that covers the source. The report records the selection and errors if the config collects missing or additional test files, naming them. On Playwright, files whose tests all belong to projects named in another project's `dependencies` (or `teardown`), such as a login setup project, are expected to run beside the selection and do not count as additional. Any conclusions from a selected suite apply to that suite. Repeat `--copy-exclude PATH` to omit local assets or build caches from every temporary copy while leaving the original checkout intact. Missing exclusion paths emit a single warning to `stderr` and are skipped so fixed scripts work on clean checkouts before build artifacts exist. A selected suite should retain the files and build outputs it needs. The runner already omits `.worktree` and `.worktrees`. Source discovery skips excluded paths. Provide exclusions inside the project without traversing symbolic links, and keep `node_modules` available for the test runner.

Automatic scope includes JavaScript and TypeScript source, including JSX and module-specific extensions. It skips conventional test, spec, type-test (`*.test-d.ts`, `*.spec-d.ts`), declaration and runner configuration filenames, everything under `__tests__`, and `test`, `tests` and `e2e` directories directly under the project root or beside a `package.json`. Test files selected with `--test` are left out too. Directory and glob arguments skip the same test files, and one that matches nothing else is an error; a file named exactly is always analyzed, so a file with in-source tests can be both the source and the `--test` file. With `--since`, Git supplies tracked and changed paths in bulk. Only changed tracked files in scope need a line diff. A new, untracked file counts as changed unless Git ignores it: generated clients and build output under `.gitignore` are left out of discovery, and naming such a file on the command line still selects it.

On Vitest, `--since` first runs only the test files related to the changed sources, found as with `--related`. All edits run again with every test file when the related ones leave an edit unreached or without a verdict, or when the baseline fails with them. All test files also run from the start when no related test file is found, or when every test file is related. An edit that the related tests reach and do not detect is reported as a gap, even if a test file that Vitest's dependency graph does not connect to the source (for example one that starts the code in a child process, or loads it by a computed path) would detect it. Pass `--no-related`, or set `"related": false` in the project configuration, to run every test file from the start. The report's `relatedTests` gives the number of selected test files (`files`), the size of the suite (`total`), and the reason if the whole suite ran after them (`wholeSuite`). The selection does not apply with `--test`, `--related`, `--audit`, `--witnesses`, `--checkpoint` or `--undo-changes`.

When `--since` selects no changed lines, JSON reports `noSitesReason: "no-changed-lines"`. If extraction succeeds but no expression on the changed lines matches the current `--mutators` profile, the reason is `"no-editable-expressions-in-changed-lines"`. For example, the default `targeted` profile can skip changes that only add function calls. Try `--mutators full` for broader coverage. Comments, whitespace and type declarations alone offer no edit sites.

With `--since`, a change to SQL-like text in a template literal can produce a warning even if the line has no JavaScript mutation candidates. Each `uncheckedSql` entry in JSON gives the file and the first selected line of changed text in a matching template. Detection is heuristic and covers common queries, including tagged templates. JavaScript expressions inside interpolations remain in the usual analysis. The warning leaves the gap count and exit status unchanged. Check SQL predicates separately, for example by changing a comparison in an integration test fixture.

Some directory names are reserved by where they sit, not by the name alone. `node_modules`, `.git`, `.worktree`, `.worktrees` and `.stryker-tmp` are left out of trial copies at any depth. So is a git worktree checked out below the project root, wherever it is and whatever it is called (a directory whose `.git` file points into a repository's `worktrees` directory, such as `.claude/worktrees/feature`): it is a second checkout of the repository with its own dependencies and build output, and a source file inside one cannot be analyzed from the outer project. `--copy-include PATH` naming the worktree copies it. A submodule is copied as before, and a project that is itself a worktree is copied as a whole. `reports` and `docs.local` are left out only directly under the project root, so `src/reports/` is ordinary source. Discovery without file arguments also skips dot directories, and `build`, `dist` and `coverage` where a package keeps its output: directly under the project root or beside a `package.json`. `src/build/` is discovered. Naming a file on the command line selects it wherever it is.

A file or `--test` argument, or an `--exclude` entry, that names an existing path is taken as written, even when it contains `[`, `]`, `{` or `}` (`src/app/[id]/page.tsx`). It is read as a pattern only when no such path exists.

A checkpoint is reused only for the same campaign context. Copied fixtures whose names start with `.tmt-` count as inputs. The current run’s checkpoint and declared report outputs are excluded. Playwright retries timeouts from source rewrites when it could not confirm that the edits reached the app. The context covers the tool version, the options that decide outcomes, and every file a trial copy holds, `src/build/` and dot directories such as `.fixtures/` included. Directories in which tools keep their own state (`.claude`, `.vscode`, `.github`, `.next`, `.turbo`, `.cache` and the like) and `coverage` at a package root are not part of it; name a file under them with `--checkpoint-file` when a test reads it. A symbolic link counts by its target: the link text, and the content of a file it points to (a linked directory is not walked). Nothing outside the project root is read: installed packages under `node_modules`, sibling packages of a workspace, and a lockfile in a parent directory can change without invalidating the checkpoint, so name such files with `--checkpoint-file` when they decide outcomes. Each stored outcome carries the context it was produced under, and only outcomes of the current context are reused, so two runs that share one checkpoint file never reuse each other's results; they do overwrite each other's progress, so give concurrent runs separate files.

A baseline finding ID ends in the position of the finding among the findings with the same file, rule and code. A run over part of a file's findings cannot see the other positions: one with `--since`, `--lines`, `--shard`, `--test`, `--related`, `--project`, `--spec`, `--exclude-rule`, `--copy-exclude` or `--config` on the command line, where a different selection of candidates or tests can leave a different set of findings (`--config` names another suite, which may find a gap at only some of the places the usual suite does). Full runs and selections using only `--config`, `--test`, `--project`, `--spec`, `--copy-exclude`, `--lines`, `--since`, `--shard` or `--exclude-rule` record a `scopeDigest` so a later partial run can recognize repeated code if the suite, copy filters, source contents, line and column match. In other cases, a partial run applies an entry for repeated code only when every place the code occurs in the file is recorded. The recorded line does not decide: a new occurrence inserted above an old one takes over its line. Otherwise the finding is reported, with a warning that names the entry and the options; a run without those options, or a baseline refreshed by such a run, settles it. An entry is applied as in a full run when there is nothing to count: the finding carries no code (`UNTESTED CHANGE`), the entry is a bare ID, or the code is not found in the file as recorded. The same selections set in the project configuration (`tests`, `projects`, `related`, `spec`, `excludeRules`, `copyExclude`, `config`) are the project's full run: a baseline written with them numbers findings the same way, so they do not make a run partial.

`--write-baseline` from such a partial run keeps the entries it does not see (except that `--config` alone does not: a run of the whole suite under another configuration still drops the entries of gaps it no longer finds). When a finding it sees takes the ID of a recorded entry and the file holds more places with that code than are recorded, the finding may be a different one, so the run leaves every entry with that code as it was, does not record the new findings with it, and prints a warning; record them with a run without those options.

A comparison belongs to a line scope, from `--since` or `--lines`, when any line from its left operand to its right operand is in it. Changing only a threshold that sits on the line after its operator selects that comparison.

Older baseline IDs omitted the comparison expression. When applying or rewriting them, the CLI verifies historical IDs and indexes the matching entries by file and expression. The lookup preserves baseline order and uses each justification once. A partial baseline can omit earlier occurrences, so the search includes a bounded allowance for missing positions. If an old ID cannot be verified, the finding stays visible. Review it and refresh the baseline with a full run.

Vitest and Node source rewrites reuse one project copy per worker. Between edits the worker restores the source bytes and clears its scratch files. A timeout, runner error or unexpected workspace change retires the copy. Runs with `--after-failed-trial` keep using fresh copies.

The initial e2e estimate adds 2.5 seconds per edit for assertion waits. Later estimates use observed trial times.

`--timeout SECONDS` sets the time limit for one run of the suite (default 60). With `--runner node`, a trial without an explicit `--timeout` gets 10 times the measured baseline instead, at least 5 and at most 60 seconds. When every test file selected by reachability has a measured duration, the trial uses five times their summed duration plus one second, rounded up to whole seconds and bounded by five seconds and the suite limit. An explicit `--timeout` always takes precedence. (Where the instrumented baseline could not be used, `--after-failed-trial` keeps the general limit.) It applies to each Vitest or Playwright start of the focused analysis and of `--witnesses`, and to the baseline and each fresh run of a session. A Vitest in-worker trial or control run that gives no answer within three baselines plus 15 seconds, or within `--timeout` if that is shorter, is replaced by a fresh run. A whole session runs under an overall limit estimated from these values and the number of edits; the session extends it by the managed server restarts and `--after-failed-trial` hooks it measures and by the trials it adds later (derived threshold edits, `--verify-trials` re-runs and fresh runs after a warm attempt), so only a session that stops making progress reaches it.

A trial in which the runner itself breaks down, so that there is neither a passing nor a failing suite to read, gets the status `error`. Such a trial is not a kill: the report's `evaluation` becomes `incomplete` and the command exits with 3, also when it found gaps. (A failed baseline exits with 1.) The same applies when every evaluated edit in the run is `unstable` and none reaches a definitive verdict (`killed`, `survived`, `timeout`, or `ignored`). In a session, an error raised outside any test while a mutation is active (for example in `afterAll`) is also reported as `error` for that mutation, and there the evaluation stays `evaluated`, because the suite did react to the mutation.

Every surviving targeted edit has a diagnostic, so the exit code covers all of them. A missing input is named only from complete recordings of safe integers. When a comparison also saw fractions, `NaN`, `BigInt`, strings or dates, or was evaluated where nothing was recorded, a survivor is an `ASSERTION GAP` if some recorded pair of integers tells the edit apart, and `SURVIVED` otherwise. A boundary that the left operand can never reach is `ignored` with a `statusReason` and `sourceVerdict: "survived"`; with `--audit` on `--runner node` nothing is recorded, and such an edit is reported as `SURVIVED`.

The JSON report gives elapsed times in milliseconds under `timings`. `totalMs` covers the whole analysis. Depending on the runner and phases used, the report also includes `extractMs` (candidate extraction), `copyMs` (sum of workspace copy times across all runs that copy workspaces, including parallel trials; omitted on instrumented Node runs without extra copies), `serverStartupMs` (Playwright’s `runGlobalSetup`, including webServer startup and globalSetup), `baselineMs` (baseline tests, including the copy on Node), `recordingMs` (trace recording), `trialsMs` (mutation trials), `suggestAssertionsMs` (assertion suggestions) and `undoChangesMs` (undoing changes for comparison). A warm Playwright session records traces during the baseline pass, so `baselineMs` and `recordingMs` report the same elapsed time. Its `trialsMs` includes both session trials and any additional focused trials. Phases can run concurrently, so their sum can exceed `totalMs`.

`mutants[].durationMs` records elapsed milliseconds for an executed mutation, including both warm and isolated attempts on fallback. It is absent for unexecuted mutations, including edits skipped by coverage and verdicts reused from prior reports or checkpoints.

If an edit survived a source rewrite but remains `unevaluated`, the evaluation is `incomplete` (exit 3) even with no gaps. Edits in files known to be unloaded by the baseline tests are exempt.

In a Playwright session, a managed web server that does not stop or start for an isolated trial is such a breakdown: the trial is `error`, the session is reported with `sessionFailure`, and the evaluation is `incomplete`. When each trial is one source rewrite (`--runner playwright --audit`, or a session that fell back), the run does not record which edits the tests reached, so `--require-exercised` counts only kills there. A survivor that `--spec` does not name is reported like any other. A server that does not stop after a trial makes the trial an `error` unless a test had already failed; the kill is then checked without the edit like any other isolated kill, and the session is still reported incomplete.

With `--runner node`, an empty edit selection skips the baseline. A timed-out instrumented baseline stops the analysis. Increase `--baseline-timeout` or select fewer files with `--test`. The runner warns once and ignores `--deterministic`. Each completed reusable trial is appended to `--checkpoint` before progress is reported.

A failed Node test can prevent registration of its subtests. Missing descendants of a previously passing test that now fails are allowed within the same test file. Other missing tests still make the inventory unstable. When Node reports an exception after a test ends, the runner matches the diagnostic to the failed file and checks the individual tests against the baseline.

On `--runner node`, a trial that fails through an `uncaughtException`, an `unhandledRejection` or a failed hook is a kill: the baseline passed, so the suite reacted to the edit. A recognized runtime exception such as a `TypeError` during loading or a nonzero exit from a file-only test also counts as a kill. Signals, syntax errors, missing modules and environment failures remain errors. These failures in the baseline are baseline errors.

When an unstable trial has a different test inventory, `statusReason` shows up to three missing, extra or renamed tests and counts any remaining differences. A rename requires a matching test ID.

With `--runner node`, the full test name is part of the test ID. If an edit changes a test name, the verdict can be `unstable` even when a test fails and the test count in each file stays the same. Equal counts cannot distinguish a renamed test from a replacement. Keep names independent of the code under test and check computed values in assertions.

An instrumented `--runner node` trial runs only the test files that reached the edit in the baseline, fastest first, and stops after the first file that fails, so `tests` of a kill names the failing tests of that file only. Files that started a child process or `Worker` always take part, since a child can end without recording what it covered. Where the recording is incomplete, a trial runs every selected test file. Test files therefore have to pass on their own and in any order: a file that depends on what another one left behind can fail without the edit being the cause. Most trials run in processes that stay alive; see [How mutations run on `--runner node`](#how-mutations-run-on---runner-node).

On `--runner node`, a child process that a test stops with `SIGTERM`, `SIGINT` or `SIGHUP` still writes what it covered. Windows ends such a process without running any of its code, so there the edits only it reached are reported `unreached`; let the child exit on its own (a shutdown request, `server.close()`) to have them counted.

Child processes and `Worker` threads that a test starts record their coverage too. Only the selected test files start a `node:test` harness. A `Worker` marks new observations as pending before the first hit after each snapshot, even when it communicates through shared memory. It saves the record before sending a message or on normal exit. During a burst of messages it can defer the write until the end of the burst. The pending marker remains until the snapshot is saved.

If a `Worker` is terminated with pending observations, the run treats the recording as incomplete. The same applies to children or Workers without the preload, such as a Worker launched with `env: {}`, a custom `execArgv` that omits the preload, or `eval: true`. The runner tries edits even without recorded hits. It reports `capabilities.reachability` and `capabilities.thresholdSynthesis` as false and avoids inferring missing inputs or generating threshold and margin edits from partial records. An observed difference still supports an assertion gap, including one recorded outside any named test. Other surviving targeted edits are reported as `SURVIVED` and count as test gaps for the exit code. In this case `--require-exercised` counts only kills. The same holds for a source file whose code the tests run in a `vm` context, where nothing can be recorded: when a test process uses such a context and the baseline recorded no load of a target, one more run of the suite, with that target stalled, tells whether the tests run it.

On the first `SIGINT` or `SIGTERM`, the CLI stops the active runner or reset command and starts no further trials, trace retries or witness checks. This includes signals sent to the CLI process alone during `--audit`, `--undo-changes` and source-rewrite fallbacks. The partial report keeps settled verdicts. An unfinished trial is `unevaluated` and is left out of the checkpoint. An interrupted audit probe is inconclusive. The CLI exits with status 130 for `SIGINT` and 143 for `SIGTERM`. A second signal ends it at once, with the status of the first.

Project-internal symbolic links resolve inside each trial copy. Installed dependency directories remain available at their original positions relative to the project root, including workspace package directories. A copy exclusion can omit an entire package-local dependency directory. External links and installed dependencies are shared inputs. On POSIX, Vitest watchdog timeouts terminate the runner's process group.

Install Vitest, `e2e` or `@playwright/test` in the target project or its workspace before running the corresponding profile. TMT uses that runner's installed version and the target project's configuration. If the suite imports other dependencies hoisted above the target directory, analyze from the workspace root and scope the source and tests to the package.

The Vitest comparison path runs a baseline, a disabled-instrumentation trace, and switched or isolated source trials. Instrumentation passes both evaluated operands to a comparison with the original operator and records JavaScript safe-integer pairs for prediction. The report identifies a Vitest test by project, relative file and task ID. Unattributed, unsupported or inconsistent observations keep a trial on the full-suite execution path. Across all four comparison operators (`<`, `<=`, `>`, `>=`), the analyzer generates `comparison-threshold/v1` replacements for any comparison whose right-hand side evaluates to a constant safe integer across all observations — whether written as a literal (`18`) or a constant expression (`LIMIT`) — and `comparison-margin/v1` replacements for varying right-hand sides whose integer differences `lhs - rhs` leave an unpinned safe-integer margin (verified by `tmt-decide margins` via Lean 4 `Margin` theorems). Adjacent integer-literal alternatives that agree on the safe-integer domain with the boundary toggle are annotated with `equivalentOnSafeIntegers` instead of duplicated. For exported unary arrow functions (expression or block body) and exported unary `function` declarations, the report also generates a ready `suggestedTest` assertion; a matching specification entry with a rationale can supply the expected result and domain.

With `--audit`, every eligible edit runs against rewritten source. This can take much longer than a warm session. Use `--progress` to follow the run. The text summary and JSON field `audit.reexecuted` count edits checked by source rewrite, excluding additional probes and witness runs. When combined with `--checkpoint`, `--audit` emits a warning to `stderr` and does not skip trials using saved checkpoint outcomes (`checkpoint.resumed` is `false` and `checkpoint.reused` is `0`), though newly executed outcomes are still recorded to the checkpoint file.

`--deterministic` declares that tests run from the same initial state and external inputs, and that a comparison influences execution only through its outcome. Tests that inspect source text or compare elapsed time are outside that contract. The runner compares two disabled traces. If only some tests reach a comparison, an independent counter in the second run must account for every entry to that comparison and match the observation count for each reaching test. Static, unknown and mismatched hits require a real execution. The compiled Lean 4 executable (`tmt-decide`) validates each replay batch across boundary flips and all four literal-threshold operators (`<`, `<=`, `>`, `>=`); missing tools, malformed data, retries, overlapping test options, or any rejected decision fall back to a real run. `evidence: "predicted"` is a Lean-checked replay decision. `evidence: "reexecuted"` describes an executed trial. The `--audit` option runs a full source rewrite and, where available, an independently activated probe, recording `agreed` for matching independent results, `mismatch` for a definitive disagreement, and `inconclusive` when an evaluation or its evidence is unavailable. For a callable threshold witness, audit also runs the generated Vitest assertion against original and rewritten source and checks both test inventories. In the trusted computing base (TCB), the Lean 4 proof covers the mathematical equivalence of the replay/threshold interval model and its extremal summary reduction, while JavaScript instrumentation, observation collection, extremal summary extraction, IPC serialization, and test/run identity remain in the trusted runtime boundary.

The [recorded eligibility and shipping reports](../evidence/m2) show the standard boundary mutation and the generated threshold-shift rule. `npm test` also checks the distinction between reaching the boundary and asserting the returned value.

Threshold suggestions use a batch call to the compiled Lean evaluator when available. Its theorems identify the closed interval of observationally feasible integer thresholds for all four operators (`<`, `<=`, `>`, `>=`) and prove that the reported adjacent witness separates every feasible alternative on its side. The JavaScript calculation provides the same report when the compiled evaluator is unavailable (for example on platforms without a prebuilt platform package).

Before reporting a threshold or boundary edit, the analyzer drops witnesses the left side cannot produce: a remainder by a positive literal, a bitmask, a left shift, a non-negative loop counter (`for (let i = 0; ...; i++)` that the body neither assigns nor redeclares in a scope around the comparison), and a `.length`, `.size` or `.byteLength` whose receiver is a built-in value written in place (a string, template or array literal, `new Map`/`Set`/`ArrayBuffer`/typed array, `Object.keys`/`values`/`entries`, `Array.from`/`of`, `Reflect.ownKeys`, or `String(...)`). A `.length` of a variable or of any other call result can come from an object of the program's own, so it is not taken to be non-negative. A constraint is dropped when any recorded value breaks it.

The comparison probe preserves the execution format of CommonJS files and supports native `createRequire` calls. An activated probe must record the requested replacement at the selected comparison before its test verdict counts as audit evidence.

With `--deterministic` and complete, stable observations, the compiled replay decision can also skip reexecuting a generated integer-literal threshold alternative across `<`, `<=`, `>`, `>=`. `--audit` still runs the source rewrite and checks the result against the prediction.

Pass `--displace-thresholds` to try tightening strict comparisons by one integer step (for example `offset < source.length` to `offset < source.length - 1`). Shifts already covered by `comparison-threshold/v1` are deduplicated rather than run twice. The rule requires complete safe-integer observations with a representable shifted bound and complements constant-RHS threshold gaps on variable right-hand sides and observed-boundary assertion gaps. When the comparison is a directly callable exported unary function with an integer literal, an input gap includes a suggested assertion and `--audit` verifies it. Use an application-level test to confirm reachability and expected behavior for other comparisons.

### The value an assertion should compare with

A test can make the very call that tells an edit from your code and still pass, because its assertion does not pin the result down: `expect(fee(200, 3)).toBeGreaterThan(0)`, `expect(bucket(3)).not.toBe('none')`, a call whose result is not looked at. With `--suggest-assertions`, each finding that names such tests gets up to four of their calls run where the test makes them, once as they are and once with the edit:

```text
ASSERTION GAP src/fees.ts:1:53  arithmetic-swap/v1
  `cents * rate` passes every test as `(cents + rate)`
  the edit gives another value in: test/fees.test.ts > charges (operands 200, 3)
  add an assertion on what this value decides
  test/fees.test.ts > charges calls `fee(200, 3)` without pinning its result: it gives 600, and 203 with the edit
  suggested test: expect(fee(200, 3)).toBe(600)
```

- A call is taken when it calls a function the test file imports from the edited file (named, default, or namespace import `ns.fn(...)`, directly or through `tsconfig.json` `paths`/`baseUrl` aliases and barrel re-exports, without being shadowed by a local binding), optionally preceded by `await`, all its arguments are written values (numbers, text, `true`, `null`, arrays and objects of those), it stands on one line in a statement of the test itself (not in a loop, a branch or a callback), and its result is unused, bound to a variable, or checked by a matcher other than `toBe`, `toEqual`, `toStrictEqual`, `toBeNull`, `toBeUndefined`, `toBeNaN`, `toBeCloseTo`, `toMatchObject` and the snapshot matchers. A negated matcher pins nothing.
- The call (including any surrounding `await`) is wrapped in the test file of a project copy, so it is evaluated where the test makes it, after everything the test did before. Only that test file runs. On Vitest 4 and 5 (without `--isolated-trials`), all recordings share one temporary copy and one warm Vitest instance (`isolate: true` per run); otherwise candidate findings run concurrently in deterministic batches. Primitives (numbers, strings, booleans, `null`, `undefined`, bigints) suggest `toBe(...)`, and plain, acyclic, bounded same-realm arrays and objects (canonicalized by key order, inspected without invoking getters or Proxy traps) suggest `toStrictEqual(...)`. Exotic values (functions, class instances, Proxies, getters, null-prototype objects, cross-realm objects, array subclasses, sparse arrays, or oversized structures) are skipped.
- Each call's original value is recorded once and shared across findings. Each finding costs at most four edit runs, and at most 24 edit runs are made in all. Before the first suggestion from a call (or end-of-test state), its original value is recorded once more; a value that differs between the two runs as they are (`Math.random()`, a counter outside the test) is not suggested. A value that contains a UUID, a date with a time of day (`2026-12-06T09:15`), or a whole number of milliseconds within ten years of now is not suggested either, even when the two runs agree.
- The suggestion stands for the weak assertion or the bare call, at its place. Where the test keeps the result in a variable, the variable is compared (`expect(id).toBe(2)`), since calling again may give another value. When a multi-key plain object return value differs along a single sibling property path (present in both original and edited values), the suggestion narrows to that path (`expect(res.fee).toBe(600)` or `expect(res["net-fee"]).toBe(400)`) and records `path` on `strengthens`; multi-field diffs and missing-key diffs fall back to full `toStrictEqual(...)`. Where the edit keeps the test from making the call at all, or produces an unformattable value, nothing is suggested.
- The option applies to the `targeted` and `full` profiles on Vitest. In JSON the finding has `suggestedTest` and `strengthens` (`file`, `test`, `line`, `column`, `call`, `original`, `edited`).

If `--suggest-assertions` leaves a finding without a suggestion, its JSON diagnostic includes `unsuggestedReason`. For example, `needs-new-input` means a confirmed input gap needs another input, even when the runner recorded the operands without naming the test.

### A change put back

With `--since REV`, `--undo-changes` also treats the code as it was as an edit. Each change in the selected source files is put back alone as it was at `REV`, and the suite runs against it in a fresh copy of the project. When every test passes, the tests do not tell the change from what was there before:

```text
src/session.ts:9:1  survived  change-undone/v1: return now - used < 30 && created <= used; as it was at 91e1dc927360

Test gaps:
UNTESTED CHANGE src/session.ts:9:1  change-undone/v1
  the tests pass with this change put back as it was at 91e1dc927360
  add a test that fails without the change
```

- A change is what Git reports as one hunk without context: changed lines next to each other are one change, and lines that were only removed are a change at the place they stood. Within a parseable hunk that adds multiple `&&`/`||` terms to a logical chain or multiple static properties to an object literal, the planner also emits independent sub-hunk trials (`subhunk: "logical-term"` or `"object-property"`) that revert one added term or property at a time without deleting pre-existing items. When the hunk only adds lines, only a term or property that lies wholly in the added lines counts as added: adding an element to a multi-line array or an argument to an existing call does not make the property or term around it a trial.
- A change that leaves the code as it is (comments, spacing, blank lines, the indentation of text between JSX tags) is not tried: the tokens and the syntax tree of the file are compared, so a line end that ends a statement counts. A file that is new since `REV` has nothing to put back, and a renamed or deleted file is not followed.
- In a TypeScript file, a change of types alone (`type`, `interface`, `import type`, annotations, type arguments, `declare`) is not tried either: the JavaScript left without the types is compared. An enum, a parameter property, a class field and an import or export that does not say `type` stay in, also when nothing uses the import. So does a type beside a decorator, which `emitDecoratorMetadata` can write into the program. A class field without an initializer (`name: string;`) stays in because `useDefineForClassFields` defines it as `undefined`, which in a subclass overwrites the inherited value; in a project without that setting, such a finding can be expected. `declare name: string;` and a change of a field's annotation alone are not tried.
- A change that does not parse when it is put back alone (one of two braces) is listed as `unsupported` and not run. When a file has such a change and others, the file's changes in scope are also put back together, as one more edit.
- A change that parses but fails to load a test module when put back alone (for example removing a helper or export referenced at module load time) is reported as `load_error` rather than falsely counted as `killed`. When a multi-hunk file hits `load_error` on a single hunk and has no combined trial yet, the analyzer dynamically runs one `together: true` trial reverting all in-scope hunks of that file together. Post-load unhandled errors or runner failures are reported as `error` and mark `evaluation: "incomplete"`. Nothing here checks types.
- The tests stay as they are: a changed file that the suite runs as a test is not put back. `--lines` limits the changes to those that touch the given lines; a removal belongs to the lines around it. Files marked `-diff` in `.gitattributes` are compared as text, as the `--since` line selection does. With `--related`, a file whose diff only removes lines is also used to find related tests, so putting the removed lines back runs the tests that import it.
- When the surrounding analysis already ran an uninstrumented passing baseline (as in `--audit` or source-rewrite Playwright runs), `--undo-changes` reuses it instead of running a duplicate baseline; otherwise it runs its own plain baseline first. Instrumented warm Playwright sessions require this separate plain baseline. Each change then costs one run of the suite. A Vitest run ends at its first failing test (`--bail=1`), so `tests` of a killed change names the tests that failed until then and not every test that would. `--progress` reports each completed change. A refactoring passes with the old code by design; such a finding is expected.
- The option works with `targeted` and `full` (not `--witnesses`), and with Playwright. In JSON the edits have the rule `change-undone/v1` and `since`, the report has `changesSince`, and a finding is a `diagnostics` entry of kind `UNTESTED CHANGE`.

With `--since REV` on Vitest, surviving mutants (up to 32) are also run against the test files that changed since `REV`, as they were at `REV`. When more than 32 replayable survivors exist, the check stops at 32 and reports `weakened.checked`, `weakened.totalSurvivors`, and `weakened.unchecked` in JSON along with a warning in text, Markdown, and `stderr` (even when none of the first 32 were killed by the old tests). A survivor that those old tests kill is marked `weakened` only when the same selection of current test files lets it survive, so a kill that comes from running a different set of tests is not reported as a weakened test. With `--related`, the old baseline, replay, fresh confirmation and current control run only the selected project and file pairs. This also applies when several projects include the same test file. A deleted test file is omitted from the current control. The project may be a subdirectory of its Git repository.

### How mutations run on Vitest

Every profile on Vitest 4 and 5 with its default runner uses a test session. The session copies the project, rewrites each mutation into a runtime switch, and runs the suite once with every switch off to record which tests reach which switch. It then decides the mutations inside Vitest workers instead of starting one Vitest run per mutation.

For each test file, one worker takes that file's mutations in turn. A trial resets the module graph, restores timers, mocks and stubbed globals, loads the test file again, and runs only the tests that reach the mutation with its switch on. A mutation that the file reaches while loading is active from the load and runs all the file's tests. Directly after each trial the worker runs the same tests with every switch off. This control run must pass, with the same number of hits on the switch as in the baseline.

- When the control run differs, the worker itself has changed: a global, a counter inside a dependency, or anything else a module reset does not undo. That mutation gets a fresh Vitest run, and the test file's remaining mutations continue in a new worker. After eight such restarts the rest of that file's mutations get fresh runs too. A trial with an unhandled error or an error outside a test also gets a fresh run.
- A test may reach a switch a different number of times in every run, such as a property test with random input. When only the hit count differs, the next new worker first runs the whole test file with every switch off. A test whose counts differ from the baseline in that run varies by itself: from then on its control run must still pass and reach the switch, but not repeat the count, and the mutation goes back to a worker. All other tests of the file are still compared exactly. After three such runs that show no difference, the file's further count changes are taken as a changed worker without asking again.
- A mutation that turns a loop endless stops at the hit limit, and one that leaves a promise unsettled stops at the test timeout. Both are `timeout`. A worker that stops answering altogether is replaced; its mutation is `timeout` with the reason `The worker stopped answering`, and the rest continue.
- A mutation is `killed` when any test file that reaches it fails, and `survived` when every such file passes with the switch on. Each mutation runs first in the test file where the baseline was cheapest for it, and test files whose per-trial cost is more than 4× slower than the fastest remaining file wait for a later stage; once any test file kills a mutation, later rounds and stages skip it, so a killed mutation usually lists the failing test of one file.
- A trial whose test file registers other tests than in the baseline is left to a fresh run. A worker that hangs in the control run, after a trial that finished, also leaves that mutation to a fresh run.

A mutation that a worker left to a fresh run carries the reason in `fallback`: `control-differs`, `worker-stopped` (the test file used up its restarts), `control-hung`, `unhandled-error`, `error-outside-tests`, `tests-changed`, `inconclusive` or `not-answered`.

The report's `trials` summary tracks the current session's mutation dispatches (including synthesized threshold-shift `extras`): `trials.inWorker` counts distinct session mutations settled in-worker regardless of how many test files or worker restarts they ran through, `trials.isolated` counts non-verified (`--verify-trials` excluded) session mutations dispatched to fresh isolated runs, `trials.fallbackReasons` breaks down those isolated dispatches by reason, and `trials.workerStopReasons` breaks down the `worker-stopped` portion by sub-reason. In contrast, `mutants[].fallback` is per reported edit row: when multiple reported edits share one session trial (for example via `sharedWith` or when a focused comparison trial reuses a session switch trial), each row inherits the shared trial's `fallback`, and checkpoint-restored edits keep their cached `fallback` without incrementing the current session's `trials.fallbackReasons`. Use `trials.fallbackReasons` for the current session's isolated fallback dispatches and `mutants[].fallback` for per-edit reporting. When one or more workers emit a stop event on a control check or runner error, `trials.workerStops` records up to the top 10 offending locations sorted by frequency (`detail`, `file`, `test` or sample `tests`/`testCount`, `count`, up to 5 sample triggering `mutants`, and for `control-hits-changed`, `expectedHits`/`actualHits`); here `count` is the number of worker stop events at that location, not the number of mutants routed to isolated fallback (a single worker stop routes all remaining mutants in that worker's batch to isolated fallback, which are counted per mutant in `trials.workerStopReasons` and `trials.fallbackReasons`). Control hangs that exceed the worker deadline are tracked separately under `fallbackReasons["control-hung"]`. Text output prints the top 3 recorded locations by default and all recorded entries (up to 10) with `--verbose`.

fast-check properties do not shrink their counterexample in a worker, neither in a trial nor in its control run: tmt sets `endOnFailure` in fast-check's global parameters, because the first failure already decides the mutation. The number of runs is unchanged, and global parameters or property options set by the project take precedence. Fresh runs shrink as usual. Set `TMT_FAST_CHECK_SHRINK=1` to shrink in workers too. `TMT_FAST_CHECK_SEED=N` (an integer) gives every property without a seed the same one, in every run of the session. It is not set by default, since a fixed seed also makes repeated `fc.sample` calls return the same values.

Test files run beside each other, each in its own worker, unless the project sets `fileParallelism: false`. `--concurrency N` sets the number of workers over all Vitest instances of the session (default: the CPU count minus one). The focused recording run starts beside the session in its own copy; with `--concurrency 1` it runs first and the session after it, so only one suite runs at a time. Tests can tell concurrently running copies apart by `TMT_WORKER_INDEX` (and use `TMT_WORKER_TMPDIR`, a directory of the copy's own), and `--worker-env NAME=VALUE` sets further variables per copy, such as `TMPDIR={tmpdir}` (see the README). The session starts with one Vitest instance. Its first timed round begins only the test files whose workers can start before the initial deadline (two seconds plus the largest measured worker startup), and opens extra Vitest instances only when splitting long test files across lanes finishes sooner after accounting for per-worker environment startup and `--concurrency`. A project with `isolate: false` keeps it in the baseline, so test files share workers and their environment there; only the module graph, mocks, timers and stubs are reset between files, because each file needs its own record of what it reaches. Every trial then runs its test file in a worker of its own, as with `isolate: true`. A test file that passes only because of state another file left behind, such as a global, therefore cannot judge a mutation: before a fresh run, its tests run once without the mutation, and a mutation that no other test file kills is `unstable` with that reason. A value that one file caches in a global or in a dependency can also hide from the baseline that another file reaches the same code; set `isolate: true` for the analysis if the suite works that way. `--isolated-trials` gives every mutation a fresh Vitest run from the start; use it for a suite whose tests depend on state from earlier tests in ways a control run would not show. `--verify-trials N` runs N of the worker-decided mutations again in fresh runs, keeps the fresh verdict and lists any difference. The report's `trials` field counts these: `{ "workers": 1, "inWorker": 180, "isolated": 10, "verified": { "sampled": 5, "mismatches": [] } }`.

Two limits come with runtime switches, here as in StrykerJS. A test that reads source text or positions (`Function.prototype.toString`, stack frames, snapshot of an error's line, the message of a `TypeError` that quotes the expression) sees the switched code and not the mutated file. A Vite plugin that rewrites the project's source at build time receives the switched expression, so a compile-time transform may treat it differently from the mutation written out. `--audit` in the default profile runs the edit as plain source instead.

The default profile uses the same session. Its comparison boundaries, `>=` with `>` and `<=` with `<`, are decided in a worker. So are its threshold edits and the tightened comparisons of `--displace-thresholds`: every comparison gets one more switch that moves its right side by an integer chosen at run time, and once the recorded comparisons show which thresholds to try, the session runs them through that switch. `n >= 100` with a shift of 3 behaves as `n >= 103`. The profile starts Vitest once on its own, for the run that records the comparisons; that run also serves as its baseline when it passes, because the session runs the suite beside it. When the recording run does not pass, the plain baseline runs and is reported as before. `--audit` runs every edit against the rewritten source instead.

### How mutations run on `--runner node`

An instrumented `--runner node` run (`operatorExecution: "instrumented-baseline"`) decides mutations in Node processes that stay alive, up to one per `--concurrency`. Each process has one copy of the project in which every mutation is a runtime switch. For a trial it loads the test files that reach the mutation again, together with the project's own modules, and runs them with the switch on. Modules in `node_modules` and Node's own modules are loaded once per process. Directly after the trial the same files run once more with every switch off. This control run must pass, with the same tests and the same number of hits on every switch as in the baseline, apart from switches whose count already varies between runs without a mutation.

A process answers only in two cases: every test passed, or a test failed through its own error or a subtest's. Everything else is run again in processes of its own, as before:

- The control run differs or fails: the trial or the test file changed something that loading the modules again does not undo.
- The trial ends in any other way: a test timeout, a time or hit limit, `process.exit`, a file that does not load, a failed hook, an error outside a test, a timer or server left open, an exit listener, or a changed global or built-in object.
- The test file started a child process or a `Worker`, or ran code in a `vm` context, in the baseline. The switch cannot be relied on there.
- Without a mutation, the test file does not pass twice in one process, listens on a port, or leaves a global or a built-in object (such as `Array.prototype`) changed. Each file is checked for this before its first trial. A file whose control run fails three times in a row is no longer run in a shared process.

When only some of the files that reach a mutation can run in the shared process, these run first. The rest follow in processes of their own if the mutation survives.

When a test file uses modules that stay loaded, something that an earlier run left in them could hide a mutation. A survivor of such a file counts only from the first run of a new process. A process is replaced after 40 trials, when its heap passes 512 MB, and after every trial it could not answer.

The report's `trials` has `workers` (the most processes alive at once), `inWorker` and `isolated` (trials decided each way), and `fallbackReasons`, which counts the isolated ones:

| Reason | Meaning |
|--------|---------|
| `control-failed` | the control run failed, or differed from the baseline |
| `own-process` | a file that reaches the mutation starts child processes or `Worker` threads, or uses a `vm` context |
| `cannot-run-again` | a file does not pass twice in one process, or listens on a port |
| `changes-globals` | a file, or the trial, leaves a changed global or built-in object behind |
| `too-many-failures` | a file's control run failed three times in a row |
| `hits-vary` | the baseline and an unmutated run hit this switch a different number of times |
| `tests-differ`, `runtime-failure`, `edit-not-reached` | the trial ran other tests than the baseline, failed outside a test's own code, or never reached the mutation |
| `reach-unknown`, `no-switch` | the recording is incomplete, or the edit has no switch |
| `isolated-trials`, `after-failed-trial`, `worker-env`, `unsupported-node` | no trial of this run shares a process: because of the option, or because this Node has no `module.registerHooks` |

The other reasons name what the run or its process did: `timeout`, `hit-limit`, `load-error`, `child-process`, `port`, `vm-context`, `exit-listener`, `exit-code`, `late-error`, `open-handles`, `test-outside-run`, `worker-ended` and `worker-unavailable`.

`--isolated-trials` runs every trial in processes of its own. Use it for suites that keep state outside the process, such as a database, a fixed port or files in the project directory. The control run notices such state only when it makes a test fail or changes what the tests reach. `--after-failed-trial` and `--worker-env` declare such state, so they turn shared processes off too, and `--audit` runs every edit as plain source in processes of its own.

An endless loop costs the time limit twice, once in the shared process (5 times what the files normally take, at least one second) and once in a process of its own. Where most mutations of a file end that way, `--isolated-trials` can be faster.

### Targeted edits (default)

`--mutators targeted` is the default profile. It combines comparison boundaries (`<`, `<=`, `>`, `>=`) and constant-RHS integer thresholds with 25 value-aware rules, which `--help` lists too. Each rule replaces one expression by another that gives the same value for some operands and a different one for others, and still evaluates what the original evaluates.

| Rule | Code | Edit | Differs when |
|------|------|------|--------------|
| `equality-constant/v1` | `a === b`, `!==`, `==`, `!=` | `(a, b, true)`, `(a, b, false)` | the comparison gives the other value |
| `ignored-operand/v1` | `a && b`, `a \|\| b`, `a ?? b` | `(a, b)`: the left side decides nothing | the original would not have evaluated `b` |
| | | `a && (b, true)`, `a \|\| (b, false)`, `a ?? (b, undefined)`: the right side's value is not used | `b` is evaluated and gives another value |
| `nullish-fallback/v1` | `a ?? b`, and `a \|\| b` where its value is used | `a \|\| b`, `a ?? b` | `a` is `0`, `0n`, `''`, `false` or `NaN` |
| `nullish-equality/v1` | `a === null`, `a !== undefined` | `a == null`, `a != undefined` | `a` is the other of `null` and `undefined` |
| | `a == null`, `a != null` | `a === null` and `a === undefined` | `a` is the one the edit leaves out |
| `arithmetic-swap/v1` | `a + b`, `-`, `*`, `/`, `%` | two other operators each: `+` to `-` and `*`, `-` to `+` and `/`, `*` to `/` and `+`, `/` to `*` and `%`, `%` to `/` and `+` | the two operators give different results (`fee` is not 0, `factor` is not 1) |
| `extreme-swap/v1` | `Math.max(a, b)`, `Math.min(a, b)` | the other of the two | the arguments differ |
| `rounding-swap/v1` | `Math.floor(x)`, `ceil`, `round`, `trunc` | `floor` to `ceil`, `round` and `trunc`; the others to `floor` and one more | `x` is not whole (for `floor` and `trunc`: negative and not whole) |
| `sequence-end/v1` | `list[0]`, `list.at(0)`, `list.at(-1)`, `list[list.length - 1]` | the other end | the first element is not the last |
| | `find` and `findLast`, `findIndex` and `findLastIndex`, `indexOf` and `lastIndexOf` (not where the result is only compared to see whether there is a match, as in `=== -1`, `< 0` or `>= 0`) | the other of the two | more than one element matches |
| `sort-order/v1` | `list.sort((a, b) => a - b)`, `list.toSorted((a, b) => a - b)` | `list.sort()`, `list.toSorted()` | numbers are in another order as text (9 and 10) |
| `await-dropped/v1` | `await save(x);` as a statement | `void save(x);` | the tests look at what the call has done before what follows it goes on |
| `copy-dropped/v1` | `[...list]`, `{ ...record }` as the whole literal | `(list)`, `(record)` | the tests change the copy and look at the original, compare the two objects, or rely on converting a non-array iterable / non-plain object |
| `spread-property-drop/v1` | `{ ...base, k1: v1, k2: v2 }` (single leading spread, static non-`__proto__` keys) | drop one explicit property at a time | `base[k]` is missing or differs from `v` under `Object.is` (impure same-value initializers are reported as uncertain) |
| `prefix-to-substring/v1` | `s.startsWith(p)`, `s.endsWith(p)` | `s.includes(p)` | `s` contains `p` somewhere other than the start or end |
| `replace-multiplicity/v1` | `s.replace(a, b)`, `s.replaceAll(a, b)` where `a` is text | the other of the two | `s` contains the searched text more than once |
| `clamp-bound/v1` | `Math.min(Math.max(x, lo), hi)`, `Math.max(Math.min(x, hi), lo)` | drop the outer (or literal inner) clamp bound | `x` above the dropped upper bound or below the dropped lower bound |
| `literal-set-prune/v1` | `[v1, v2, ...].includes(x)` (2–16 primitive literals) | remove the last literal that is unique under SameValueZero; one edit stands for the whole list | `x` matches the removed element |
| `merge-precedence/v1` | `{ ...a, ...b }` | `{ ...b, ...a }` | `a` and `b` share an own key (string or Symbol) with different values |
| `quantifier-swap/v1` | `arr.every(fn)`, `arr.some(fn)` | the other of the two | `arr` is empty or has elements where `fn` gives both true and false |
| `regex-anchor-slack/v1` | `/^...$/.test(s)` | drop leading `^` or trailing `$` | `s` matches without the removed anchor |
| `cleanup-dropped/v1` | expression-statement call directly inside `try { ... } finally { ... }` | `;` | the tests assert on the cleanup side effect after `try` finishes or throws |
| `guard-outcome/v1` | `if (cond) return`, `throw` or `continue` without an `else`, where `cond` is not a comparison or a logical expression | `if ((cond, false))`: the early exit never runs | `cond` is truthy |
| `catch-path/v1` | `try { ... } catch (e) { ... }` in a function, `promise.catch(handler)` | throw the error again before the block or handler runs; swallow it where the original only throws it again | the protected code throws, or the promise rejects |
| `own-key/v1` | `key in object` | `Object.hasOwn(object, key)` | `object` inherits `key` (such as `constructor`) |
| | `map.get(k)` where only its truth is used | `map.has(k)` | the entry is there and its value is falsy |
| `comparison-value-threshold/v1` | `x < c`, `x <= c`, `x > c`, `x >= c` where `c` is a constant and the operands are fractions, `BigInt`, strings or `Date`s | the same comparison with the farthest threshold that agrees with every recorded evaluation | `x` lies between the two thresholds |
| `option-drop/v1` | `f({ a: 1, b: 2 })`, `new C({ ... })` | the object without one property that its type makes optional | the option has a value other than `undefined`, and `f` does something with it |

With Vitest 4 and 5 each such expression becomes a probe in the test session. While the baseline runs, the probe notes for every edit of the expression and for every test whether the edit would have given the same value after evaluating the same operands. The edits then run like any other switch, against the tests that reach them. A survivor is reported with what the recording says about it:

```text
INPUT GAP src/cart.ts:12:10  nullish-fallback/v1
  `count ?? 10` passes every test as `(count || 10)` (3 tests reach it)
  add a test in which `count` is 0, '', false or NaN
ASSERTION GAP src/form.ts:31:20  ignored-operand/v1
  `!saving && valid` passes every test as `(!saving, valid)`
  the edit gives another value in: test/form.test.ts > submits (operands false)
  add an assertion on what this value decides
```

An `INPUT GAP` means the edit agreed with the original at every evaluation in every passing test: no test has the input that tells them apart, and `missing` names it. An `ASSERTION GAP` lists the tests in which the edit went another way and that passed all the same, with the operands of the first such evaluation. In JSON the entries are in `diagnostics`, with `expression`, `missing`, `reachedBy`, `tests` and `example`.

#### Thresholds that are no integers

`comparison-value-threshold/v1` does for fractions, `BigInt`, strings and `Date`s what `comparison-threshold/v1` does for integers. From the recorded operands it works out the interval of thresholds that every test passes, tries one of them, and names the inputs that are missing:

```
INPUT GAP src/retry.ts:4:18
  `elapsed >= 0.25`
  no test has `elapsed` in [0.25, 0.4); every threshold there passes
```

In JSON this is `untestedInputs`, with the sentence in `text` and the two intervals in `inputs` and `thresholds`. The threshold has to be constant by its text: a literal, a `const` or an upper-case name, `new Date(...)`, `Date.UTC(...)` or `BigInt(...)` of constants, or arithmetic on these. Only primitive values and genuine `Date` objects are recorded, so `valueOf` never runs a second time. A comparison that only ever saw `NaN` asks for a number instead. Where the operand is computed (`price * 1.1`) or read from a clock, a test may not reach one exact value, so the finding is `uncertain`. Text longer than 256 characters and other objects are not looked into.

#### Options no test looks at

`option-drop/v1` needs type information (a `tsconfig.json` with `strictNullChecks`), because only the type says which properties may be left out. It offers at most two options per call, the telling ones first (`httpOnly`, `secure`, `sameSite`, `signal`, `redirect`, `credentials` and the like), and leaves out properties written as `undefined`. Object literals with a spread belong to `spread-property-drop/v1`. The finding names the test: `"sets a session cookie" passes without `httpOnly: true``. The values of options are not recorded, only whether they had one.

#### Confidence of a finding

Every entry of `diagnostics` has a `confidence` and a `confidenceReason`:

| Confidence | When |
|---|---|
| `high` | the function around the edit returned another value and every test passed; a value `--suggest-assertions` compared differs; or every evaluation was recorded and none has the named input |
| `medium` | the edit survives, and nothing more is known |
| `low` | the function returned the same value with the edit; the edit is `likely-equivalent`; or the finding is `uncertain` |

On Vitest, the value that the function around a targeted edit returns or throws is recorded in each test that reaches the edit, once with the edit and once in the run without it that follows. The function is the nearest one with a name, as a callback returns to the code around it. The result is in `returnValue`: `status` is `changed`, with `function`, `test`, `original` and `edited`, or `same`. Nothing is said (there is no `returnValue`) where the run without the edit does not repeat the baseline (a clock, a random number), the function returned a different number of times, it returns nothing, or a value cannot be read without running code of your program: a promise that is not awaited, a function, a class instance, a getter or a Proxy. Of an error only its name is reported.

`same` does not mean that the edit is equivalent. The function may have written to a file, called a callback or changed an object, and none of that is compared. With `--isolated-trials` there is no run without the edit beside the trial, so only `same` is reported. Playwright, `--runner node`, comparison edits and the edits that only `--mutators full` adds have a `confidence` but no `returnValue`.

An exported function whose arguments were all primitive also gives `returnValue.call`, such as `total(100, 0)`. `--suggest-assertions` turns it into an assertion when no expression of the test shows the difference. The call is written from the recorded one: if the function depends on state the test sets up, put the assertion in that test.

For an edit that survived, the session also compares what each of its tests reached with the edit and without it. Where a test now evaluates an expression it did not reach before, or no longer evaluates one, the finding says so, for up to three expressions each way: `with the edit, \`rejects\` also evaluates \`value + 0\` (src/store.ts:5)`. Only expressions that carry a switch of the profile are seen. In JSON this is `effects`, with `nowRuns` and `noLongerRuns`.

- Where only the truth of the value is used (a condition, under `!`, or an operand of `&&` or `||` used that way), an ignored right operand counts as agreeing when the truth is the same. Elsewhere the values must be the same, and `0` is not `-0`.
- Beside a written literal on the right (`retries ?? 0`), an edit that evaluates the literal where the original does not agrees whenever the values are the same. Any other right side is not evaluated to compare.
- The probe works an edit out again only where that has no effect: arithmetic on numbers, text and other plain values, the functions of `Math` on numbers, and the ends of arrays and of text (requiring plain search arguments and native `String.prototype.indexOf`/`lastIndexOf` so non-plain arguments cannot trigger side effects twice). If a non-logical expression throws during the baseline, or receives an object among arithmetic operands, a non-array/non-string target, or `find` on more than one element, the recording records `unsure` rather than `differ`. A survivor is then an `INPUT GAP` marked `uncertain`, with the tests in which that happened: they may already have the input and only lack the assertion.
- `await-dropped/v1` changes timing rather than a direct return value, so a survivor is an `ASSERTION GAP` with `advice` on observing the awaited effect. `copy-dropped/v1` safely inspects the spread operand at runtime (without triggering Proxy traps) to distinguish array copies, non-array iterable-to-array conversions (`[...set]`), plain object copies, and non-plain/nullish object spreads (`{ ...instance }`), tailoring its `advice` accordingly.
- A sort is edited only where its comparison is written as `(a, b) => a - b`. The probe sorts a copy of its own to compare, where the array is a built-in one with its own `sort` and every element is a number or text.
- `+` beside a string or template literal is left alone. `Math.max` and `Math.min` are edited with exactly two arguments. An element that is assigned, updated, deleted, called, or reached through `?.` is left alone, and `list[list.length - 1]` is taken for a last element only where `list` is a name or a chain of property names. When every baseline observation of `expr[0]` succeeds on a non-sequence object lacking `.at` (such as `Record<number, T>` or `arguments`), the `sequence-end/v1` edit is listed as `ignored` and not run.
- `guard-outcome/v1` leaves out checks of where the code runs (`process`, `window`, `import.meta`, `isBrowser`, `__DEV__`), and exhaustiveness checks (a `never` type or an `assertNever` call in the branch and, with type information, a `throw` about a value of type `never`). In the `full` profile, a finding for the `ConditionalExpression` edit of the same condition to `false` is left out (`coveredBy` on the edit in JSON).
- `catch-path/v1` leaves out a `catch` or handler that does nothing and a `try` that runs while its module loads. The recording keeps the name of the first error (`SyntaxError`), never its message.
- `own-key/v1` leaves out keys written in the code and, with type information, keys whose type lists its values, indexes, receivers that are not a `Map`, and maps whose values are never falsy.
- `ignored-operand/v1` and `guard-outcome/v1` leave out a search whose regular expression matches every text (`input.match(/x*/) || []`), and `ignored-operand/v1` is `ignored`, with the reason, where the tests took a falsy fallback and the edit only replaced it by a falsy value of another type (`|| ''` by `|| false`). A fallback that no test takes is still reported.
- `replace-multiplicity/v1` and `own-key/v1` are listed as `ignored`, with the reason, when no evaluation had what the rule is about: every searched value was a regular expression (with the `g` flag `replace` and `replaceAll` do the same, without it `replaceAll` always throws), every object had no prototype or was asked for an index, or no receiver was a `Map`. Vitest and Playwright sessions do not run such an edit. `--runner node` runs it first, so one that fails the tests there is listed as `killed`. Without a recording (`--audit`), such an edit is reported like any other.
- `??` and `||` give the same for `null`, `undefined` and every object. When no test gave the left side a number, a string or a boolean and the two never differed, the edit is listed as `ignored` and not run. `||` is not taken for `??` where only the truth of its value is used.
- The strict and loose comparison edits are offered only beside a written `null` or `undefined`.
- A logical expression whose right side contains `await` or `yield` gets no probe and no targeted edit.
- The proof in `proof/lean/Main.lean` (`Agreement.agreeing_edit_replays`) states the claim behind an input gap: an edit that gives the original's outcome at every probe of a run leaves that run as it is. It assumes what `--deterministic` declares, so every targeted edit is still run and the recording decides only what the report says about a survivor.
- On `--runner node` (without `--audit`), TMT runs an instrumented baseline via `--import` preload to record per-test reachability, comparison operands, and value-aware rule agreement, synthesizes `comparison-threshold/v1` / `comparison-margin/v1`, skips `unreached` edits, runs only the test files that reach an edit (stopping at the first that fails), and classifies reached survivors under `--require-exercised` the same way as Vitest. When instrumentation or observation capture cannot complete (for example, missing child-process observation records or `--audit`), `--runner node` checks whether selected tests actually load each target source file (requiring one to two extra baseline runs when files are not marked loaded), reports unloaded targets as `unreached` with `unloadedFiles` instead of false `survived` gaps, and falls back to uninstrumented source rewrites (`operatorExecution: "source-rewrite"`, `capabilities.operandRecording: false`) for loaded targets, reporting a capability note and counting only current-run kills under `--require-exercised`. The first time a selection of files does not pass, the same files run once without an edit. If they fail there too (a file needs what an earlier, unselected one leaves behind), the trial and later ones with that selection run every test file. A hook failure, `uncaughtException` or `unhandledRejection` with the code `EADDRINUSE`, `EMFILE`, `ENFILE`, `ENOSPC`, `ENOMEM` or `EAGAIN` makes a trial `error`, not `killed`.
- When a Vitest or Playwright session cannot start (or with `--audit`), the edits are source rewrites with one run of the suite each, and nothing is recorded: a survivor is listed without an operand-level gap. The Vitest session runs tests in worker threads. When tests fail in its baseline and no plain run has passed yet, the failed files run once more in the pool the project configures: if a test fails there too, the result is `baseline_error`; if they pass, the analysis continues with source rewrites.
- `// Stryker disable all` and its other forms apply; the rule names contain a slash and cannot be named in such a comment.

### Complete built-in mutation set

`--mutators full` combines comparison boundaries and constant-RHS integer thresholds with every StrykerJS mutator without requiring any StrykerJS package: ArithmeticOperator, ArrayDeclaration, ArrowFunction, AssignmentOperator, BlockStatement, BooleanLiteral, CallExpression (removal of a call or `throw new` statement), ConditionalExpression, EqualityOperator, LogicalOperator, MethodExpression, ObjectLiteral, OptionalChaining, Regex, StringLiteral, UnaryOperator and UpdateOperator. The mutations are found in the TypeScript syntax tree and reported with the StrykerJS mutator names, the original text and the replacement. The repository's tests compare the set with the StrykerJS instrumenter's on TypeScript, TSX and JavaScript sources.

With Vitest 4 and 5 (default runner) and with Playwright, the tool rewrites mutations into runtime switches and drives one switched test session with per-test coverage (`operatorExecution: "session"`). Source-equivalent built-in mutations (`ArithmeticOperator` `+`↔`-` and `*`↔`/`, `MethodExpression` `Math.min`↔`Math.max` and `every`↔`some`, and `Regex` `.test()` anchor drops) share their trial execution with the matching targeted probe while keeping both candidate IDs in the report, and surviving `OptionalChaining`, complementary safe-integer `EqualityOperator` (`>=`→`<`, `<=`→`>`, `>`→`<=`, `<`→`>=`), and `ConditionalExpression` (`true`/`false`) edits receive `INPUT GAP` or `ASSERTION GAP` diagnostics from the baseline observations. With `--audit`, `--runner node`, or when a session cannot start (another Vitest major, a custom runner, `experimental.viteModuleRunner: false`, Vitest browser mode, Vitest type checking, or a Playwright server without runtime switch activity), each mutation is a source rewrite followed by one run of the suite (`operatorExecution: "source-rewrite"`). A comparison boundary such as `>=` to `>` is reported once, with its missing input.

`// Stryker disable all`, `// Stryker disable next-line EqualityOperator: reason`, `// Stryker restore all` and their other forms are read as StrykerJS reads them. A comment counts when it leads a statement or expression, so one placed directly before a closing brace has no effect. An ignored mutation is listed with the status `ignored` and its reason in `statusReason`, and gets no switch. A comparison boundary under such a comment is left out of the default `targeted` profile too, and the file's `extraction` entry counts it in `ignored`.

Differences from a StrykerJS run: a `for (;;)` loop directly under a label keeps its missing condition; a `case` clause that declares a `let`, `const`, class or function is not emptied, because later clauses can see that declaration; and like StrykerJS the set leaves types, imports, enums, ambient declarations, decorators, directives, property names and the inside of `x as T` alone.

## Playwright projects

```sh
npx playwright install --only-shell chromium
npx targeted-mutation analyze . src/button.tsx --runner playwright --project chromium
npx targeted-mutation analyze . src/button.tsx --runner playwright --project chromium --audit
```

Use `--config` for a nonstandard Playwright config path. Without `--audit`, `--runner playwright` drives a warm targeted session (`operatorExecution: "session"`):

- Target sources are instrumented once with pure JavaScript runtime switches and safe-integer comparison probes (`globalThis.__stryker__`), requiring no Node-only imports inside client bundles or SSR modules.
- Playwright's programmatic runner starts the managed `webServer` once (and keeps a warm headless browser server when all selected projects share a standard browser). A preload on Node `webServer` processes and an automatic Playwright fixture (`context.exposeBinding` + `context.addInitScript` with `pagehide` and end-of-test frame flushes) collect per-test reachability, comparison operands, and value-aware rule agreement across both SSR/API handlers and browser pages, including across multiple `page.goto()` navigations. Playwright runs `beforeAll` hooks as part of the test they precede, so coverage that a page reports while those hooks run (for example after `page.goto()` in `beforeAll`) is recorded as reached by that test, and a surviving edit it reaches is reported as a gap naming that test. Coverage a page reports in `afterAll`, after the test that hook follows has been recorded, is not recorded and is never credited to a test of another spec file. A managed `webServer` on loopback HTTPS with a self-signed certificate is still harvested: when certificate verification is the reason the harvest request fails, the request is repeated for that loopback origin without verification.
- From the recorded baseline, the analyzer synthesizes `comparison-threshold/v1`, `comparison-margin/v1`, and (when requested) `--displace-thresholds`, marks zero-hit edits as `unreached`, skips eligible comparison trials via `tmt-decide` under `--deterministic`, and separates surviving edits into `INPUT GAP` and `ASSERTION GAP` naming the exact Playwright E2E test.
- Playwright matches selected files by exact path, including letter case. For pages reused across tests, a nested `beforeAll` records hits for the following test and `afterAll` cannot pass hits to the next file. Each warm trial runs only the Playwright tests that reached the switch (stopping at the first failure) and is immediately followed by a switch-off control run of those tests. Each selected test must pass and reach the target switch if and only if it reached it in the baseline. Hit counts may vary, and skipped dependency tests outside the selection are allowed. If the control fails these checks (for example because an edit mutated persistent server state), or if a switch executed during `webServer` startup before any test (`server-static`), the session restarts the server cleanly and evaluates that mutation in an isolated fresh `webServer` run. After four warm server restarts, a further restart request sends subsequent warm candidates to isolated runs with fallback reason `server-restart-limit`. An isolated run executes every test in the spec files of the reaching tests, so a test keeps the earlier tests of its file that it may depend on; a test that depends on another spec file having run first is outside this guarantee. An isolated kill is kept only when the tests that ran also pass on another fresh server without the edit. If they fail there too, the edit is reported as `unstable`: something outside the server, such as a database row an earlier edit left behind, made them fail. A failure only of tests that never ran the edit, in the baseline or in the trial, is not a kill either. The fallback depends on the control run seeing the leak: state that the control run cannot observe, such as a server-side cache filled while the edit was active and served unchanged afterwards, can hide a mutation in a warm session. Such a cache can also answer with a page the original code rendered earlier, even though the edit ran in the trial. The session therefore marks every warm `survived` verdict on an edit that the `webServer` process ran during the baseline with `"warmServer": true`, and the text report counts these survivors. `--verify-trials N` re-runs those survivors on a fresh server before it samples other warm verdicts, and keeps the fresh verdict. The sample covers both edits planned up front and threshold edits derived from recorded values. A derived warm server survivor takes priority over other warm verdicts even with a budget of one. Pass `--verify-trials` with at least the reported count to confirm every marked survivor, or `--isolated-trials` to run every mutation in a fresh server from the start (recommended for servers that cache rendered pages or computed results across requests).
- Because warm sessions run trials and control passes repeatedly, E2E tests that mutate external persistent state (such as a database or external API) should be idempotent (for example using unique names/IDs per run) so a failed trial does not leave state that breaks the control run. When external cleanup is needed, pass `--after-failed-trial <cmd>` (or `"afterFailedTrial"` in config) to run a reset command after any failed, timed-out, or errored trial before the control run, and after a control run that failed (`TMT_FAILED_TRIAL_REASON=control-failed`), which is then repeated once. A test that failed before the reset may have failed because of what an earlier edit left behind, so the session runs the trial again from the reset state and only a second failure counts as a kill (in the source-rewrite path of `--audit` and session fallbacks, after each trial or witness run that did not pass; receiving `TMT_FAILED_TRIAL_REASON`, `TMT_MUTANT_ID`, `TMT_WORKSPACE`, and `TMT_ORIGINAL` in the environment; note that if you use Testcontainers, session labels tied to the parent `targeted-mutation` process remain alive mid-run and cannot be reaped by session ID alone). The hook runs for at most 60 seconds, and no hook starts once the run has been interrupted. On POSIX a small supervisor in tmt's process group runs the hook in a process group of its own: when the hook times out, when the supervisor receives `SIGINT`, `SIGTERM`, or `SIGHUP` (a terminal `Ctrl-C` or `timeout` sent to tmt's group), or when tmt itself exits, every process the hook started is stopped with it, while background processes a hook that finished in time left behind are kept. A `SIGKILL` sent to tmt's whole group also ends the supervisor before it can act, so send `SIGTERM` first (as `timeout -k` does). On Windows only the shell is stopped at the timeout. Warm Vitest workers use the same supervisor. The trial, reset command and control each have an independent time limit. The reset limit is `--timeout` clamped to 1–60 seconds. The report counts completed resets in `trials.afterFailedTrialRuns` and failures in `trials.afterFailedTrialFailures`, including resets before a fresh retry. On POSIX the supervisor discards standard output, captures up to 64 KiB of standard error and returns when the shell exits. Redirect a background service's logs to a file so it can keep writing after the reset ends.
- Warm trials and their control runs wait less for a failing assertion: `expect.timeout` becomes three times the longest assertion of the baseline, at least one second and never more than the configured value (reported as `trials.expectTimeoutCapMs`). They also record no trace, video or screenshot. A timeout passed to a single assertion is not changed. An edit whose assertion used to outlast the limit of its test is therefore reported as `killed` instead of `timeout`. The baseline, isolated runs and `--audit` keep the project's settings, so `--verify-trials` checks the shortened runs against full waits. Set `TMT_PLAYWRIGHT_TRIAL_SHORTCUTS=0` to turn both off, for example when an edit is expected to make a page slower without breaking it.
- For long E2E runs, pass `--progress` and `--checkpoint <file>`, and use `--skip-killed-from <vitest-report.json>` to skip mutations already killed by fast unit tests. If `SIGINT` or `SIGTERM` (such as `timeout`) stops a run mid-way, the CLI flushes a partial report with `"evaluation": "incomplete"`, `"interrupted": true`, and `"unevaluatedCount"` (and saves completed outcomes to `--checkpoint` if configured); when invoking `node` through a version-manager shim (such as Volta or asdf), invoke the resolved `node` binary directly (for example `$(volta which node)`) or wait for the output file to finish writing, because the shim can exit before `node` completes flushing. When a Playwright session trial times out, `statusReason` leads with the limit that actually triggered (the per-test timeout or the trial test-execution budget) and breaks down where time was spent (`trial limit`, `server stop`, `webServer start`, `tests`, `test` / `active test`, `completed`, `cleanup`).

Playwright `--audit` runs each edit directly as a single source rewrite. A definitive verdict has `audit.status: "reexecuted"` and counts toward the report’s `audit.reexecuted` total. There is no independent comparison to report as `agreed`.

With `--audit` (or when a session falls back to `source-rewrite`), each trial launches a separate Playwright CLI run in a temporary checkout with one worker, `--retries=0` and `reuseExistingServer: false`, and a trial of an edit stops at its first failing test (`--max-failures=1`). These trials have no control run without the edit: external state that a passing trial leaves behind can fail the next one, which then counts as a kill. Both session runs and `--audit` accept an optional `playwright` array in `--spec`: each entry identifies a `file`, `rule`, `operator`, and optional `line`, records an independent `requirement`, and points to a `witness` test relative to the root, verifying the added test against both original and edited source. Git scope (`--since`) and `--lines` limit runs to candidates in scope.

Every run sets `CI=true`. When the configuration starts a different `webServer` under `CI` (another command, address, working directory or set of environment variables, for example `vite preview` instead of `vite`), a warning on standard error names the difference before the baseline starts: the analysis measures the `CI` server, which may serve a prebuilt bundle that does not contain the edits. To find out, tmt evaluates the configuration once with `CI` and once without it.

The fixture accepts a loopback port from `PORT`. The integration tests and the evidence script start their own instances of that fixture. Playwright's global timeout reserves time for orderly shutdown before the runner's process-group deadline.

Playwright needs a loopback `webServer` command (`url` or `port` on `localhost`, `127.0.0.1`, or `[::1]`) rooted in each trial copy. If `use.baseURL` is set, its port and protocol must match a managed loopback server. Monorepo subpackages without a local `node_modules` automatically inherit hoisted ancestor `node_modules` in trial copies. Trial copies link installed packages, but `node_modules/.vite` and `node_modules/.cache` start empty in each copy, so a dev server in a copy does not rewrite the dependency cache of your checkout. The tool resolves Playwright from the target workspace. Server commands and tests must exercise the copied sources, including any paths they construct dynamically. A witness can set `witnessDirectory` when the relevant project collects tests outside the directory of the first passing baseline test.

### External daemons and embedded UI bundles

When an application embeds a prebuilt frontend bundle inside an external backend daemon (for example a Rust or Go binary launched from `globalSetup`), the Playwright baseline can still pass while executing the prebuilt assets instead of the instrumented files in the temporary trial copy.

When a Playwright warm session falls back to `source-rewrite` because no runtime switch observations were recorded (`no-runtime-switch-observations`), tmt warns on standard error before starting trials and runs one reachability probe per multi-mutant source file by inserting a top-level `throw` right after leading directives and `import` declarations. If the test suite still passes with that probe, tmt skips the remaining edits in that file as `unevaluated` and marks the report `evaluation: "incomplete"` rather than spending a full run on every edit. Note that if the application catches dynamic `import()` or module-load errors and falls back without failing the tests, the probe can also pass even when the file is loaded.

Check these report fields to verify that Playwright exercised the mutated sources in a warm session:

- `operatorExecution`: should be `"session"`. If it falls back to `"source-rewrite"` after a passing baseline, the browser and managed `webServer` observed no runtime switch activity from the copied sources. In this fallback, a fresh kill or a `timeout` with an individual test reported as `timedOut` confirms that edits reached the file and mutation site. A runner timeout alone provides no such confirmation.
- `trials`: `trials.inWorker + trials.isolated` should be greater than `0`.
- `mutants[*].status` and `mutants[*].reachedTests`: if every selected edit is `unreached` (zero hits) despite tests exercising that screen, Playwright is likely talking to prebuilt assets or an already-running server outside the trial copy.

To run mutations against an app backed by an external daemon, use a managed `webServer` script inside the repository that starts the external backend on a local port, serves (or rebuilds) the trial copy's UI sources through a dev server such as Vite, proxies API/WebSocket routes to the backend, and terminates the backend cleanly on exit:

```js
// scripts/playwright-mutation-server.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'vite';

const uiPort = Number(process.env.PORT ?? 4173);
const apiPort = Number(process.env.BACKEND_PORT ?? 4174);
const daemon = spawn(process.env.APP_DAEMON_BIN, ['--listen', `127.0.0.1:${apiPort}`], {
  stdio: 'inherit',
});

const stopDaemon = () => new Promise(resolveStop => {
  if (daemon.exitCode !== null || daemon.signalCode !== null) return resolveStop();
  const forceTimer = setTimeout(() => {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL');
    resolveStop();
  }, 3000);
  daemon.once('exit', () => {
    clearTimeout(forceTimer);
    resolveStop();
  });
  daemon.kill('SIGTERM');
});

let vite;
let shuttingDown = false;
const shutdown = async (code = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  await vite?.close().catch(() => {});
  await stopDaemon();
  process.exit(code);
};
process.once('SIGINT', () => { void shutdown(0); });
process.once('SIGTERM', () => { void shutdown(0); });
daemon.once('exit', code => {
  if (!shuttingDown) void shutdown(code ?? 1);
});

try {
  // Wait for the external daemon to accept connections before exposing Vite to Playwright's webServer readiness check.
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${apiPort}/health`);
      if (res.ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  vite = await createServer({
    server: {
      host: '127.0.0.1',
      port: uiPort,
      strictPort: true,
      proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, ws: true } },
    },
  });
  await vite.listen();
} catch (error) {
  console.error(error);
  await shutdown(1);
}
```

Point a mutation-specific Playwright config's `webServer` at that wrapper (`command: 'node scripts/playwright-mutation-server.mjs'`, `url: 'http://127.0.0.1:' + port`, `reuseExistingServer: false`, `gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 }`) and pass it with `--config`. Keep the wrapper under the project root so it runs inside each temporary trial copy and compiles the mutated UI sources directly.

## Suppressing equivalent edits with `tmt:ignore`

When an edit is intentionally equivalent (for example a non-negative rounding or a defensive clamp), place a `tmt:ignore` directive directly above the line, trailing on the line, or as an inline block comment immediately before the expression:

```ts
// tmt:ignore[rounding-swap:Math.ceil] input is always a non-negative integer half
const half = Math.round(n / 2);

const ok = a && /* tmt:ignore[ignored-operand:right] guarded by prior check */ b;
```

Selector syntax:

- `// tmt:ignore <reason>` — ignores all mutations on the target line.
- `// tmt:ignore[rule1, rule2] <reason>` — matches by rule name (with or without `/v1`, e.g. `rounding-swap` or `rounding-swap/v1`).
- `// tmt:ignore[rule@col] <reason>` — narrows to the single mutation site at 1-based column `col`.
- `// tmt:ignore[rule:form] <reason>` — narrows to a specific mutation form or diff-facing replacement alias (for example `rounding-swap:Math.ceil`, `rounding-swap:Math.trunc`, `nullish-fallback:||`, `nullish-fallback:??`, `ignored-operand:left`, `ignored-operand:right`, `ConditionalExpression:true`, `ConditionalExpression:false`).
- `// tmt:ignore[rule@col:form] <reason>` — combines column and form selectors.

Unused or misspelled `tmt:ignore` selectors emit a warning to `stderr` with closest-rule suggestions and candidate selectors for that line. Run `targeted-mutation explain <id> --from report.json` to print a ready-to-paste `// tmt:ignore[...]` comment for any survivor.

## Project configuration

Project defaults can be stored in `targeted-mutation.config.json`, `targeted-mutation.config.mjs` (default export), or the `"targetedMutation"` field of `package.json` (pass `--no-config` to ignore them; CLI flags always take precedence):

```json
{
  "runner": "playwright",
  "files": ["src"],
  "tests": ["e2e/**/*.spec.ts"],
  "projects": ["chromium"],
  "mutators": "targeted",
  "deterministic": true,
  "displaceThresholds": true,
  "copyExcludeGitignore": true,
  "excludeRules": [],
  "timeout": 60,
  "baselineTimeout": 90
}
```

`analyze` exits with `2` when test gaps remain. `"failOnGaps": false` (or `--no-fail-on-gaps`) turns only that off. The first of these that applies is the exit code:

1. `130` or `143`: `SIGINT` or `SIGTERM` interrupted the run. If several signals arrive, the first one counts.
2. `1`: an error, such as a wrong configuration, a failing baseline, a source file that does not parse, or `--require-exercised` not met.
3. `3`: the run is `incomplete`.
4. `2`: test gaps remain.
5. `0`: none of the above.

In a JSON report, `gate.exitCode` is this code and `gate.reason` says what decided it: `interrupted:SIGINT` or `interrupted:SIGTERM`; `baseline_error`, `analysis_error` (a source file could not be analyzed), `require-exercised:no-sites` or `require-exercised:none-exercised`; `incomplete`; `fail-on-gaps`; or `passed`. Every analysis except `--list` includes `gate`. With `--no-fail-on-gaps` (`"failOnGaps": false`), if no other gate fails, `gate.passed` is `true` (meaning `exitCode === 0`) and `gate.reason` is `"fail-on-gaps-disabled"`.

Supported keys: `runner`, `files` (files, directories, or globs), `exclude`, `tests`, `projects`, `mutators`, `timeout`, `baselineTimeout`, `baselineWorkers`, `concurrency`, `config` (Vitest/Playwright config path), `tsconfig`, `spec`, `baseline`, `related`, `copyExclude`, `copyInclude`, `copyExcludeGitignore`, `excludeRules`, `typeCheck`, `deterministic`, `displaceThresholds`, `isolatedTrials`, `verifyTrials`, `progress`, `failOnGaps`, `requireExercised`, `verbose`, `onlyGaps`, `afterFailedTrial`, `auditIgnores`, `skipKilledFrom`, `checkpointFiles`, `checkpointEnv`, `workerEnv` (an object of `NAME: VALUE` strings or numbers, as `--worker-env`), and runner-specific override sections `"vitest"`, `"playwright"`, and `"node"`. Runner-specific sections override top-level keys when that runner is active, and CLI flags always override both. When CLI `--runner` overrides the config's top-level `runner`, runner-scoped top-level keys (`config`, `projects`, `tests`, `related`, `concurrency`) and runner-inapplicable config-file options emit a warning to `stderr` and are ignored (while explicit CLI flags still error). `related: true` under the `node` or `playwright` runner is ignored with a warning, and the configured `tests` still apply. An unknown key or a value of the wrong type (such as `"mutators": ["full"]` or `"tests": "a.test.ts"`) is an error: the command names every such key, also in the section of another runner, and exits with 1 before it runs anything. A top-level `"$schema"` string, which editors use for completion, is allowed and has no effect. A wrong `workerEnv` entry is reported by its name and type only, never with a value. The type is checked for every key, but the range of a number (such as a `timeout` that is too large) only for the settings in effect.

A configuration written as code must export a plain object, and each section and `workerEnv` in it must be a plain object too: a `Promise`, `Map`, `Date` or class instance is an error (use `export default await ...` for a configuration that loads asynchronously). A supported key set to `undefined` counts as left out, also for the warnings above; an unknown key is an error whatever its value, and so is an entry of `workerEnv` that is `undefined`.

Paths in the configuration are relative to the project root, where the configuration file is: `files`, `exclude`, `tests`, `config`, `tsconfig`, `spec`, `baseline`, `copyExclude`, `copyInclude`, `skipKilledFrom` and `checkpointFiles`. So `analyze packages/foo` from the repository root reads `packages/foo/tmt-baseline.json` for `"baseline": "tmt-baseline.json"`. On the command line, `--baseline`, `--skip-killed-from` and the output paths (`--write-baseline`, `--json-out`, `--sarif-out`, `--checkpoint`, `--emit-todos`) are relative to the current directory, and the other path options to the project root.

For the pending Save fixture, StrykerJS 10.1.1's command runner killed its five generated mutants with both suites. Its replacement list did not include dropping the saving operand to get `!valid`. TMT ran that source rewrite against both suites, and the added pending-request test killed it. This comparison uses the StrykerJS command runner with coverage disabled, so it does not establish a relative runtime for StrykerJS with per-test runner coverage. The [JSON evidence](../evidence/m3) records both experiments.

## Distinguishing witnesses

`--witnesses` runs the Vitest witness profile. It searches for a source rewrite that survives the selected tests, then checks an input edit or assertion that distinguishes it. It runs each trial in a fresh copy and reports a confirmed gap when the original passes and the attributed assertion fails with the expected alternate value. Source and fixture edit offsets are half-open UTF-8 byte ranges.

Every candidate is tried in its own copy of the project, and so is each run that verifies a proposed test. The copies are independent, so the profile runs several at once: up to eight by default, or the number given with `--concurrency N`. The report lists the candidates in the order they were planned, whatever order they finished in. The profile neither splits its candidates into shards nor keeps a checkpoint, so it rejects `--shard` and `--checkpoint`.

```sh
npx targeted-mutation analyze fixtures/witnesses src/queries.ts --witnesses --test test/queries.test.ts
npx targeted-mutation analyze fixtures/witnesses src/text-order.ts --witnesses --test test/text-order.test.ts --spec order-spec.json
npx targeted-mutation analyze fixtures/witnesses src/contracts.ts --witnesses --test test/contracts.test.ts
```

The automatic rules handle same-type safe integer arguments and numeric fields of an inline object type in an ordered comparison, `indexOf` versus `lastIndexOf` on numeric arrays, any versus all bits in a nonnegative 31-bit mask, one extra element in a `slice(0, count).reduce(...)` sum, integer rounding-order bugs (`Math.floor((a * b) / c)` / `Math.trunc((a * b) / c)` vs dividing before multiplying), and omitted parameters in composite keys (template literals and `[...].join(...)`). They use direct Vitest calls with literal arguments and a scalar `toBe` assertion as seeds. Calls may appear inside nested `describe` or `suite` blocks with literal titles. JavaScript named exports can use JSDoc parameter annotations, and the numeric-array `indexOf` rule can use an unannotated function with literal numeric fixtures. A finding includes a minimized single-literal edit where the observed assertion still holds for the original implementation. Otherwise it can verify a separate assertion in the selected test file. Automatic expectations come from the original implementation. The automatic search evaluates up to 32 eligible rewrites and four one-edit proposals per surviving rewrite.

`witnessSearch` reports scoped single-rule source candidates, how many matched passing test seeds, how many were evaluated, and how many hit the evaluation cap. `unmatched` is null when a diagnostic or a failed baseline prevented matching. A matched seed can lack a supported distinguishing edit. Paired and public-state witness plans have separate evaluation results.

For string-length functions, ASCII assertions can seed a one-character witness. The profile compares `Array.from(text).length` with UTF-8 byte length and `text.length` with code-point length. For example, `é` distinguishes one code point from two bytes, and `😀` distinguishes two UTF-16 code units from one code point.

For sorts with inline record types, the profile supports `toSorted((a, b) => a.key - b.key)` and `[...rows].sort(...)` when the test observes order through a scalar `.map(row => row.id).join(...)` assertion. It changes one alternate-key value to reverse a pair's relative order. In `--spec`, each `sortConstraints` entry identifies a `file`, exported `function`, numeric `before` field, and numeric `after` field. The seed and proposal must satisfy `before <= after` on every row. Entries for selected files must resolve to a supported sort.

The profile discovers up to 32 additional state and pair plans. It can link matching 16- or 32-bit `DataView` byte-order edits when a selected passing test passes an encoder result to the decoder through a nested call or one immutable binding. For a rejected batch with an upfront `.some(...)` guard, it can borrow a map-backed public reader from a passing test for the same class in the same test module and use a key from the rejected batch. The report records both the donor's argument and the generated argument. These observations preserve the original behavior. Use an explicit plan when the expectation comes from an external contract.

With `--spec`, `witnessPlans` adds up to 32 explicit plans. Each plan supplies a name, requirement, project-relative test file, uniquely named existing seed test, one or two source edits, and a public observation. Each edit includes a project-relative source file, a one-based line, and exact original and replacement text. Paths may use `/` on every platform. Every edit must be in scope and match exactly once on its line. The `observe` expression runs in the seed test module and can use its local imports. Supply distinct scalar `expected` and `alternate` values from a specification. A paired finding requires the same seed test to fail on each source edit alone, the original suite to pass with both edits applied, and the new assertion to distinguish the pair.

The [explicit witness fixture](../fixtures/witnesses/witness-spec.json) checks an atomic batch through a public read and a little-endian wire format through a fixed byte assertion. The runner executes project test code and the supplied witness expression. Reports can include fixture values, paths, and the supplied expression. The witness profile uses project scope and Vitest test/config selection. Use its reexecuted verdicts to inspect candidate source edits and the separately confirmed diagnostics to identify executable tests.

## Running e2e

Install [e2e](https://github.com/e2e-inc/e2e) in the project or its workspace. Run `npx targeted-mutation doctor .` to check the setup, then `npx targeted-mutation analyze . src --runner e2e --test checkout.e2e.ts --project desktop`. Repeat `--project` for additional e2e targets. Use `--config` to select a config explicitly.

Both `targeted` (default) and `full` rewrite source in a fresh copy per trial. Trials run one at a time with `CI=1`, JSON reporting, `--strict-cache` and zero retries. Mutant trials stop at the first failure. Configure services to start the app from the copied sources. A survivor can indicate either missing coverage or a weak assertion because this runner records neither reachability nor operands.

Prefer deterministic locators. For replayable `agent.act` steps, run `npx e2e run` and commit the refreshed `.e2e/cache/`. Keep it in trial copies. Live `agent.assert`, `agent.waitFor` and `agent.extract` calls can vary across runs. Use `--since` with optional `--undo-changes` to narrow edits, or `--write-baseline` and `--baseline` to track known findings. Explicit test selection uses `--test`. Both `--related` and `--suggest-assertions` require Vitest.
