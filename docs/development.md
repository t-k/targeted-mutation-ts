# Development

This page covers building from a checkout, the recorded experiments and the verification toolchain. See the [README](../README.md) for installation and use.

## Shipping threshold experiment

Use Node.js 22.18 or later in the 22 line, or 24.11 or later and run `npm ci`, then `npm test` or `npm run evidence:m0`. The experiment runs Vitest against original, instrumented, and actually rewritten source in temporary project copies. It also reproduces the comparison with StrykerJS 10.1.1 and Vitest 4.0.18.

```sh
node bin/tmt.mjs prototype fixtures/shipping src/shipping.ts --spec spec.json
npm run evidence:m0
```

The [recorded runs](../evidence/m0) used Node.js 24.14.0 on macOS arm64. Both StrykerJS reports contain five killed mutants. In both reports the generated replacements are `true`, `false`, `yen > 5000`, `yen < 5000`, and `() => undefined`. TMT observed orders of ¥4,800 and ¥5,000. The existing tests passed against the original and the nearest alternative, `yen >= 4999`. The added ¥4,999 case passed against the original and failed against the alternative. Within the stated whole-yen domain it detects every feasible alternative threshold from ¥4,801 through ¥4,999.

The prototype accepts exported unary arrow functions (expression or block body) and exported unary `function` declarations of the form `parameter >= integer` (`analyze` extends threshold analysis to all four operators `<`, `<=`, `>`, and `>=`). A report without a matching specification uses the current implementation as the source of an expected value. The generated witness runs in the project's `test` directory. The report marks its outcome unconfirmed when the runner does not execute that test alongside the original suite. The runner executes the project's test code and configuration locally.

## Extract comparison candidates

```sh
npm run build:native
npm run build:typescript-syntax
node bin/tmt.mjs extract source.tsx
npm run verify:fstar
npm run audit:extraction -- /path/to/vite /path/to/preact /path/to/typescript
```

The native build uses a C compiler, the checked-in KaRaMeL C files, and Node-API headers. Set `TMT_NODE_INCLUDE` if Node's headers are outside the standard paths. On Windows, use x64 Node.js, LLVM Clang, and Visual Studio C++ Build Tools with the Windows SDK. Run `npm run build:native` to fetch the matching Node SDK through npm's bundled node-gyp. For an existing SDK, set `TMT_NODE_INCLUDE` and `TMT_NODE_LIB` to the headers directory and the x64 `node.lib` file. The verification command uses F★ 2026.11.15 with Pulse and the KaRaMeL executable from the same release. Set `FSTAR_EXE` and `KARAMEL_EXE` to their paths. It verifies the parser and reference proofs, rejects admitted obligations, regenerates C, and compares both generated files with the checked-in copies. The F* proofs and generated C check runs this command on pull requests and on pushes to `main` when proof and native extraction files change, and on every release before the packages are published.

The [L1 grammar and trust boundary](l1.md) describe the AST-free Pulse parser and TypeScript compatibility path. `build:typescript-syntax` prepares the smaller compatibility parser for local runs. The [performance measurements](performance.md) cover the prior corpora and nine additional pinned JavaScript and TypeScript projects.

To build the standalone comparison extractor, run `npm run build:native -- --low-only` and then `node bin/tmt.mjs extract source.ts`. This build uses Node and a C compiler and writes `build/tmt.node`. Supported files use the generated Pulse parser directly, including typed modules, nested functions, exception handling, switch clauses, generic calls, async callbacks, nested bindings, computed object members, tagged templates, bounded class declarations, and nested TSX. Outside its grammar or resource limits, the standalone CLI exits with a diagnostic and no candidates. Run `npm run build:native` to restore the normal build with TypeScript compatibility parsing.

## Verify the handwritten C

The F★ proofs cover the generated parser only. The C written by hand around it, and the SIMD fast paths that `scripts/native-simd-source.mts` patches into the generated C at build time, are checked separately:

```sh
npm run verify:smt    # Z3: the NEON and SSE2 kernels equal their scalar specification, every input
npm run verify:cbmc   # CBMC: patched scans, positions.c, addon.c (needs cbmc; kissat or cadical speeds it up)
npm run verify:pal    # C with PAL + F★: scalar tmt_locate_positions is memory safe for every input
```

- `verify:smt` (`verification/smt/simd_equiv.smt2`) proves in QF_BV that `tmt_simd_scan`, `tmt_comment_run`, and the `plain_ascii_block` test of `native/positions.c` return the same value in their NEON form, their SSE2 form, and a scalar specification, for every 16-byte window (17 for `tmt_comment_run`) and every delimiter and line state.
- `verify:cbmc` runs the patched `line_comment`, `block_comment`, and `string_end` from the real `simdSource`/`coldSource` output (`verification/cbmc/prepare-sources.mts` also checks that the transformation changes nothing else). CBMC cannot read NEON or SSE2 builtins, so `verification/cbmc/simd-model/` gives lane-by-lane C models of the intrinsics used, and each check runs once for NEON and once for SSE2 on any host. Claims about sources of any length come from step lemmas rather than large bounds: one fast-path call of each scanner skips exactly the bytes that as many extracted iterations would skip, for any source length, start, fuel, and state; and in `positions.c`, after any 3 prefix bytes, a 16-byte block the kernel accepts moves both builds by 16 columns on the same line. Bounded end-to-end runs back them up: the patched and extracted scanners agree on every source up to 18 bytes (bytes drawn from the classes the code branches on, `verification/cbmc/byte_classes.h`; `string_end` with non-extended escapes), and REACH runs show both a full and a partial 16-byte step occur within that bound. Hand-checked `positions.c` vectors cover CR, LF, CRLF split across two offsets, U+2028/U+2029, multi-byte UTF-8, rejected offsets, and 15 versus 16 remaining bytes. `native/parser.c`, which sets up the tape the extracted parser runs on, is checked against the F★ precondition of `TmtPulseParser_parse` and `TmtPulseParser_lexical_duplicate` (`heap input`): stubs in `verification/cbmc/verify_parser.c` require the caller's source, size, and output, a capacity clamped to 4096, a bindings array of exactly `binding_capacity` cells (read from `proof/fstar/TmtPulseMemory.fst`, so the two cannot drift apart), zeroed marks, and `private_possible` set exactly when the source holds `#`, for every capacity and for sources of up to 4 bytes (the glue passes the source pointer and size through unchanged, so the bound only limits the `#` search); a source above the size limit never reaches the parser, for every 32-bit size. `addon.c` runs with stubbed Node-API calls (which may fail) and a `tmt_parse` stub that follows its contract: the 64/128 reserve, a single heap retry, the size limit, no overflow, leak, or double free. Every check also has bounds, pointer, and overflow checks. Before each run the script builds the formula alone and stops if it exceeds 3M clauses or 30 seconds; it prints the bounds, formula size, time, and peak memory of every check. Checks run in parallel (up to 8), and results are cached in `build/verify-cache/cbmc/` by preprocessed source, tool version, and flags; pass `--no-cache` to rerun everything, or `--only <name>` to pick checks. A cold run takes about 2 minutes on an 18-core machine.
- `verify:pal` adds contracts and loop invariants to a build copy of `native/positions.c` (`verification/pal/positions-overlay.mts`), checks that the copy preprocesses to the same tokens as the original, and has PAL and F★ prove the scalar build (`TMT_DISABLE_SIMD`) free of out-of-bounds access for every size below 2³² − 1 (the add-on refuses larger sources before calling the locator) and every offset list. The SIMD block test is outside this proof and covered by the checks above; the extracted `TmtPulseScan_unicode_line_separator` is assumed to meet its F★-proved contract. Set `PAL_EXE`, `PAL_HOME`, and `FSTAR_EXE` if they are not on the standard paths.

Each script takes `--sanity`, which runs its checks against scratch copies with small bugs put in and fails unless every one of them is caught. The C verification workflow runs `verify:smt` and `verify:cbmc` (and the sanitizer checks below) on pull requests and pushes to `main` that touch the native C, the generated C, the SIMD patching, or the verification files.

## Sanitizers and fuzzing of the native extractor

The proofs above are bounded or cover kernels in isolation. `scripts/fuzz-native.sh` runs the whole native extractor on real-size inputs under AddressSanitizer and UndefinedBehaviorSanitizer:

```sh
npm run test:native-sanitize   # build with ASan+UBSan and replay test/fuzz/corpus (about 15 s); on macOS also `leaks`
npm run fuzz:native -- 60      # libFuzzer, 60 s per target (macOS: brew install llvm, or set FUZZ_CC)
bash scripts/fuzz-native.sh sanity   # put known bugs into copies of the native sources; every one must be caught
```

`test/native/fuzz_targets.c` has two targets, and each links the shipped build and the scalar build into one binary (the scalar build's symbols carry the prefix `scalar_`):

- `parse` runs `tmt_parse` on any bytes with every combination of the TSX and module flags. It checks the status, that the count fits the capacity, and that every candidate's spans lie in the source, in order, with the operator text in the edit span. It requires the SIMD-patched and the extracted parser to return identical results, and it replays the capacity sequence of `native/addon.c` (a reserve of 64, or 128 from 16 KiB, then one retry with `min(size / 3, 4096)`). A run below the candidate limit must equal the run with the largest capacity. A run at the limit may hide a later reason to decline, since the parser stops at the first one. That changes only the recorded reason: both statuses fall back to TypeScript.
- `positions` runs `tmt_locate_positions` on valid UTF-8 with up to 15 offsets, sorted or not. The SIMD build, the scalar build, and a reference written from the specification (CR, LF, CR LF, U+2028 and U+2029 end lines; columns count UTF-16 code units) must agree on the locations, and all three must reject the same offsets.

Inputs are read into buffers of exactly their size, so a read one byte past the end is reported. On Linux the replay runs with leak detection. On macOS, where AddressSanitizer has no leak checker, the corpus is replayed again under `leaks --atExit` with an uninstrumented build. Fuzzing writes new inputs to `build/fuzz/corpus/<target>` and crashes to `build/fuzz/artifacts/<target>`. After fixing a crash, add the input as a seed in `test/fuzz/make-corpus.mts` and run `node test/fuzz/make-corpus.mts`. The C verification workflow replays the corpus with LeakSanitizer, runs `sanity`, and fuzzes each target for 60 seconds on x86-64. That covers the SSE2 paths; the NEON paths are covered by runs on Apple silicon.

## Analyze a Vitest project

See the [analysis guide](analysis.md) for project scope, Lean-backed replay, and source rewrite auditing.

The `--witnesses` profile finds source edits that survive the current suite and verifies a distinguishing test. Run `node bin/tmt.mjs analyze fixtures/witnesses src/queries.ts --witnesses` to see a first-versus-last index gap and the one-literal edit that exposes it.

```sh
npm run build:lean
node bin/tmt.mjs analyze fixtures/eligibility src/eligibility.ts --spec spec.json --deterministic --audit
```

## Analyze a Playwright project

```sh
node bin/tmt.mjs analyze . src/button.tsx --runner playwright --project chromium --audit
```

The [Playwright guide](analysis.md#playwright-projects) describes runner isolation, witness specifications, and Git scope.

## Build the npm packages

```sh
npm ci
npm run pack:runtime
npm run test:package
```

`pack:runtime` writes two archives to `build/packages/`: the platform-independent `targeted-mutation` package and the optional accelerator `@targeted-mutation/tmt-<os>-<cpu>` for the build machine, which holds the native parser and the Lean decision executable. `--only main` or `--only platform` builds one of them. `test:package` installs both into an empty project to run `targeted`, `full`, and `--witnesses`, and also verifies portable fallback (`targeted-mutation` without any platform package). Building another platform's package requires its C and pinned Lean toolchains. The checkout's `package.json` stays `private`; only the generated manifests are published. See [releasing](releasing.md).

The main archive bundles the TypeScript 6.0.3 installation that produces the syntax parser. Use the locked dependencies for packaging. To check the main package alone, run `node scripts/pack-runtime.mts --only main` followed by `node scripts/test-package.mts --portable`. The installed-package tests check the project's `tsc` version, npm overrides, TypeScript 7.1 syntax, and mutation trials with the Node test runner.
