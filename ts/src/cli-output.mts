import { sanitizeText } from './config-schema.mjs';
import { stripVTControlCharacters } from 'node:util';
import { inventoryPrefix } from './test-inventory.mjs';
import { hasUnevaluatedSurvivor, onlyUnstableVerdicts, survivorReason } from './cli-gate.mjs';
import { annotateFindingIds, baselineSuppressedSymbol } from './baseline.mjs';
import { targetedRuleList } from './targeted-rules.mjs';
import type { FunctionSummaryRow, SourceLocation } from './types.mjs';

export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => []);
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[m][n];
}

export function formatRemainingEta(elapsedMs: number, done: number, total: number, rate?: number): string {
  if (done <= 0 || done >= total || elapsedMs <= 0) return '';
  const perSecond = rate ?? done * 1000 / elapsedMs;
  return `, ~${Math.max(1, Math.round((total - done) / perSecond))}s remaining`;
}

// Each scheduler owns its throughput history. Group bursts of concurrent completions into
// samples spanning at least a second, and include idle time in the next completion sample.
export function createRemainingEta() {
  let previousMs = 0;
  let previousDone = 0;
  let rate: number | undefined;
  return (elapsedMs: number, done: number, total: number): string => {
    const span = elapsedMs - previousMs;
    if (done > previousDone && span >= 1000) {
      const sample = (done - previousDone) * 1000 / span;
      rate = rate === undefined ? sample : 0.7 * rate + 0.3 * sample;
      previousMs = elapsedMs;
      previousDone = done;
    }
    return formatRemainingEta(elapsedMs, done, total, rate);
  };
}

function omissionNote(rows: FunctionSummaryRow[] & { omittedKilled?: number }): string {
  return rows.omittedKilled ? `${plural(rows.omittedKilled, 'function')} with all edits killed omitted.` : '';
}

export function formatTrialDetail(location: { file?: string; line?: number } | undefined, status: unknown, durationMs?: number): string {
  if (!location?.file || location.line === undefined || !status || durationMs === undefined) return '';
  return sanitizeText(` (${location.file}:${location.line} ${status} ${durationMs}ms)`);
}

export function latestTrialDetail(
  events: Array<{ id?: string; extra?: unknown; status?: string; durationMs?: number }>,
  byId: ReadonlyMap<string, Array<{ location?: Partial<SourceLocation> }>>,
  extras: unknown[],
): string {
  const last = events.findLast(event => event.durationMs !== undefined && event.status !== undefined);
  if (!last) return '';
  const location = typeof last.extra === 'number' ? extras[last.extra] as Partial<SourceLocation> : byId.get(last.id!)?.[0]?.location;
  return formatTrialDetail(location, last.status, last.durationMs);
}

// The report as the renderers read it. It may come from a JSON file or an earlier version, so every field is
// optional, and text fields are printed through `printable` whatever they hold.
interface ReportedTestCase {
  file?: unknown;
  name?: unknown;
  operands?: unknown;
}

export type ReportedTest = string | ReportedTestCase;

export interface ReportedMutation {
  rule?: string;
  edit?: readonly number[];
  original?: string;
  replacement?: string;
  [key: string]: unknown;
}

export interface ReportedMutant {
  id?: string;
  site?: string;
  sharedWith?: string;
  rule?: string;
  mutatorName?: string;
  operator?: string;
  operatorSwap?: unknown;
  original?: string;
  replacement?: string;
  edit?: readonly number[];
  location?: Partial<SourceLocation>;
  status?: string;
  statusReason?: string;
  durationMs?: number;
  errors?: unknown[];
  output?: string;
  evidence?: string;
  coveredBy?: { rule?: unknown; findingId?: unknown; site?: unknown };
  priorKilled?: unknown;
  warmServer?: boolean;
  tests?: unknown;
  killedBy?: unknown;
  reachedTests?: unknown;
  since?: string;
  together?: boolean;
  addedOnly?: boolean;
  snippet?: string;
  [baselineSuppressedSymbol]?: unknown;
  [key: string]: unknown;
}

interface ReachedCode {
  test?: string;
  expression?: string;
  location: { file?: string; line?: number; column?: number };
}

export interface ReportedGap {
  kind?: string;
  site?: string;
  rule?: string;
  findingId?: string;
  operator?: string;
  location?: Partial<SourceLocation>;
  expression?: string;
  comparison?: { expression?: string; left?: string; right?: string; [key: string]: unknown };
  mutations?: ReportedMutation[];
  witness?: {
    input?: unknown;
    arguments?: unknown[];
    operands?: unknown[];
    original?: unknown;
    mutant?: unknown;
    call?: unknown;
    expression?: string;
    [key: string]: unknown;
  };
  example?: { operands?: unknown[]; original?: unknown; mutant?: unknown };
  tests?: ReportedTest[];
  outsideTests?: boolean;
  concurrentTests?: boolean;
  reachedBy?: number | ReportedTest[];
  reachedTests?: ReportedTest[];
  observedInputs?: unknown[];
  feasibleThresholds?: unknown;
  // The inputs of a comparison no test has, and the thresholds that pass because of it.
  untestedInputs?: { text: string; inputs?: unknown; thresholds?: unknown };
  feasibleMargins?: unknown;
  missing?: string;
  uncertain?: boolean;
  confidence?: string;
  confidenceReason?: string;
  returnValue?: { status?: string; function?: string; test?: ReportedTest; original?: string; edited?: string; call?: string };
  advice?: string;
  note?: string;
  equivalenceHint?: string;
  equivalenceReason?: string;
  ignoreSelector?: string;
  suggestedTest?: string;
  suggestedTestFile?: string;
  exampleCall?: string;
  requirement?: string;
  verification?: { status?: string; baselineWithWitness?: string; rewriteWithWitness?: string };
  effects?: { nowRuns?: ReachedCode[]; noLongerRuns?: ReachedCode[] };
  strengthens?: { kind?: string; file?: string; test?: string; expression?: string; call?: string; original?: unknown; edited?: unknown };
  seed?: { file?: string; test?: string };
  uiDiffs?: Array<{ locator?: unknown; originalText?: unknown; editedText?: unknown }>;
  priorKilled?: { status?: string; tests?: ReportedTest[] };
  priorSurvived?: { source?: string };
  weakened?: { since?: unknown };
  since?: string;
  together?: boolean;
  addedOnly?: boolean;
  subhunk?: string;
  snippet?: string;
  [key: string]: unknown;
}

interface ReportedBaseline {
  startedTests?: number;
  statusReason?: string;
  status?: string;
  reason?: unknown;
  tests?: number | unknown[];
  timeoutSeconds?: number;
  suiteTimedOut?: boolean;
  output?: string;
  files?: unknown;
  failedTests?: Array<{ file?: unknown; name?: unknown; failures?: unknown[] }>;
  fileErrors?: Array<{ file?: unknown; message?: unknown }>;
  errors?: unknown[];
  hints?: unknown[];
}

interface ReportedWorkerStop {
  detail?: string;
  file?: string;
  test?: string;
  tests?: string[];
  testCount?: number;
  count?: number;
  mutants?: string[];
  error?: string;
  expectedHits?: number;
  actualHits?: number;
}

interface ReportedIsolatedReason {
  file?: string;
  reason?: string;
  detail?: string;
  count?: number;
}

interface ReportedTrials {
  workers?: number;
  inWorker?: number;
  isolated?: number;
  fallbackReasons?: Record<string, number>;
  workerStopReasons?: Record<string, number>;
  workerStops?: ReportedWorkerStop[];
  isolatedReasons?: ReportedIsolatedReason[];
  verified?: { sampled: number; mismatches?: unknown[] };
}

export interface RenderableReport {
  assertionSuggestions?: { suggested: number; summary: string };
  runner?: string;
  mutators?: string;
  profile?: unknown;
  evaluation?: string;
  extraction?: Array<{ file?: string; path?: string; reason?: string; diagnostics?: unknown[] }>;
  mutants?: ReportedMutant[];
  diagnostics?: ReportedGap[];
  baseline?: ReportedBaseline;
  trials?: ReportedTrials;
  timings?: { trialsMs?: number; baselineMs?: number; totalMs?: number; [key: string]: unknown };
  capabilities?: { operandRecording?: unknown; [key: string]: unknown };
  checkpoint?: { applied?: number; resumed?: unknown; reused?: number };
  functionSummary?: unknown;
  instrumented?: {
    status?: unknown;
    hint?: unknown;
    failedTests?: Array<{ file?: unknown; name?: unknown } | string>;
    failedTestCount?: number;
    [key: string]: unknown;
  };
  interrupted?: boolean;
  interruptedSignal?: unknown;
  unevaluatedCount?: number;
  unloadedFiles?: unknown;
  noSitesReason?: unknown;
  noSitesHint?: string;
  scannedFiles?: number;
  scannedFileList?: string[];
  sessionFailure?: { reason?: unknown; activeMutants?: Array<{ id?: string; file?: string; line?: number }>; [key: string]: unknown };
  shard?: { index: number; total: number; totalCandidates?: number; selectedCandidates?: number };
  audit?: { reexecuted: number; inconclusive?: number };
  sessionFallbackReason?: unknown;
  sourceApplication?: unknown;
  dynamicEditsPossible?: boolean;
  suppressed?: { baseline?: number; [key: string]: unknown };
  weakened?: { checked: number; totalSurvivors: number; unchecked: number; limit?: number };
  witnessSearch?: { candidates: number; matched?: number; [key: string]: unknown };
  [key: string]: unknown;
}

// Something a session wrote to its log; only the failure fields are read here.
interface SessionLogEvent {
  error?: unknown;
  activeMutants?: unknown;
  teardownOverran?: unknown;
  [key: string]: unknown;
}

interface SessionProcessResult {
  status?: number | null;
  signal?: string | null;
  error?: { message?: string };
  stderr?: unknown;
}

type AnnotatableGaps = Parameters<typeof annotateFindingIds>[0];

export function isLikelyEquivalentDiagnostic(diagnostic: Pick<ReportedGap, 'equivalenceHint' | 'weakened' | 'mutations'> | null | undefined): boolean {
  return diagnostic?.equivalenceHint === 'likely-equivalent' &&
    !diagnostic?.weakened &&
    (!Array.isArray(diagnostic?.mutations) || diagnostic!.mutations.length <= 1);
}

export function countGateGaps(diagnostics: unknown, { ignoreLikelyEquivalent = false }: { ignoreLikelyEquivalent?: boolean } = {}): number {
  const list = Array.isArray(diagnostics) ? diagnostics : [];
  if (!ignoreLikelyEquivalent) return list.length;
  return list.filter(d => !isLikelyEquivalentDiagnostic(d)).length;
}

export const usage = `Usage: targeted-mutation <command> [options]   (alias: tmts)

Commands:
  analyze [PROJECT] [FILE...]   Run the project's tests against targeted source edits and report test gaps.
                                FILE may be a file, directory, quoted glob (e.g. 'src/**/*.ts'), or negated
                                pattern (e.g. '!src/**/sample.ts'). If the first argument is a file, glob,
                                or non-project subdirectory inside ".", PROJECT defaults to ".".
                                Directories and globs skip test files; name a file exactly to analyze it anyway.
                                Several FILE arguments are analyzed together in one run (one copy, one baseline).
  doctor [PROJECT] [FILE...]    Look at a project before its first run: test runner, size, number of edits, likely
                                problems, and a command to start with. Runs none of the project's code.
                                Takes --format text|json, --runner and the scope and copy options of analyze.
  extract FILE                  Print the comparison candidates found in one source file as JSON.
  explain ID [--from FILE]      Inspect one mutant or finding from a JSON report (or stdin) with ignore selector.
  prototype PROJECT FILE        Run the original threshold experiment on one file.

Scope (analyze):
  --exclude PATTERN             Exclude source files, directories, or globs from mutation (files remain in
                                temporary copies so tests can import them). Repeatable.
                                Also configurable via "exclude" in targeted-mutation.config.json or "!PATTERN" in files.
  --lines FILE:FROM-TO          Limit to a line range. FILE:N selects one line. Repeatable.
  --since REV                   Limit to lines added or changed since a Git revision.
  --suggest-assertions          For a survivor whose tests had the input: run the calls those tests make
                                without pinning the result, or use a recorded call of the edited function,
                                and give the value to compare with (Vitest only).
  --undo-changes                With --since: also put each change back as it was at REV and run the suite.
                                A change the tests pass without is reported as UNTESTED CHANGE.
  --copy-exclude PATH           Leave a project path out of the temporary copies (warns and skips if missing). Repeatable.
                                Also configurable via "copyExclude" in targeted-mutation.config.json.
  --copy-include PATH           Keep a project path in temporary copies even if excluded by --copy-exclude or
                                --copy-exclude-gitignore (warns and skips if missing). Repeatable.
                                Also configurable via "copyInclude" in targeted-mutation.config.json.
  --copy-exclude-gitignore      Also exclude gitignored paths (except node_modules) from temporary copies.
                                Also configurable via "copyExcludeGitignore": true in targeted-mutation.config.json.
  --no-copy-exclude-gitignore   Disable gitignore copy exclusion even when enabled in project configuration.
  --exclude-rule RULE           Exclude a mutation rule (e.g. nullish-equality/v1). Repeatable.
  --type-check                  Force TypeScript type checking (warns if tsconfig.json or strictNullChecks is missing).
                                Enabled automatically when strictNullChecks is active; use --no-type-check to disable.
  --no-type-check               Disable automatic TypeScript type-based nullish suppression (or "typeCheck": false).
  --tsconfig FILE               Explicit tsconfig.json path for --type-check (defaults to nearest per file / references).
  --no-config                   Ignore tmt.toml, targeted-mutation.config.{json,mjs} and package.json#targetedMutation.
  --progress                    Print progress updates to stderr (automatic with --audit).
  --quiet, --no-progress        Suppress progress updates, including during --audit.

Profiles (analyze):
  --mutators targeted|full      targeted (default) edits comparison boundaries and integer thresholds
                                across <, <=, >, >=, plus ${targetedRuleList.length} value-aware targeted rules (listed below).
                                Each survivor names the missing input or what to assert.
                                full adds the complete built-in mutation set (the StrykerJS mutators)
                                without requiring any external instrumenter package.
  --witnesses                   Search for edits that survive and confirm a distinguishing test.
  --spec FILE                   Specification with expected thresholds or witness plans.
  --list                        Preview scoped mutation candidates without running tests.
  --shard K/N                   Run zero-based shard K of N total shards.
  --sharding slice|round-robin  Candidate distribution across shards (default: slice).
  --checkpoint FILE             Record and resume completed mutant outcomes via a JSONL checkpoint file.
  --checkpoint-file PATH        Include an additional file in the checkpoint fingerprint (repeatable).
  --checkpoint-env NAME         Include an environment variable in the checkpoint fingerprint without storing its value (repeatable).
  --audit-ignores               Evaluate tmt:ignore-matched mutants and warn if any are killed by tests.
  --skip-killed-from FILE       Skip mutants already killed in a prior JSON report (e.g. Vitest before Playwright;
                                with --list, keeps shard order and annotates matching rows). Repeatable.
                                Survivors of FILE that this run does not reach stay survivors, so the
                                report is the verdict per edit across both runs.
  --sample-prior-killed N       With --skip-killed-from: deterministically re-evaluate N unit-killed edits in the current runner.
  --playwright-locator-hints    Opt-in Playwright UI diff hints comparing [role="status"], [role="alert"],
                                and [data-testid] text between baseline and surviving trials.
  --deterministic               Declare a deterministic suite so recorded comparisons can decide a trial.
  --audit                       Re-run predicted trials against the rewritten source
                                (with --runner node: forces uninstrumented source rewrites).
  --displace-thresholds         Also try displaced thresholds (Vitest and Playwright).
  --concurrency N               Vitest workers that share the mutations (default: CPU count minus one).
                                --concurrency 1 runs one suite at a time (also the focused recording run).
                                With --runner node: concurrent mutant processes (default: half the CPUs, or up to 4 on small machines).
                                With --witnesses: suite runs side by side (default: up to 8).
  --verify-trials N             Run N of the mutations decided inside sessions again in fresh runs and
                                report any verdict that differs (Vitest and Playwright).
  --isolated-trials             Start a fresh run for every mutation instead of switching mutations
                                inside a warm session (Vitest, Playwright, and --runner node). Slower; for stateful suites.

Runner (analyze):
  --runner vitest|playwright|node|e2e
                                Test runner (default: vitest). e2e uses serial source rewrites and --strict-cache.
  --config FILE                 Vitest, e2e or Playwright config file inside the project (e.g. playwright.config.ts).
  --test FILE                   Run only this test file or glob. Repeatable. With --related, narrows related tests.
                                '!PATTERN' leaves test files out of the selection (e.g. --test 'test/**/*.test.ts' --test '!test/slow/**').
  --related                     Select only Vitest test files related to the target source files (Vitest only).
                                --since does this by itself, and runs every test file when the related ones do
                                not reach an edit (not with --test, --checkpoint, --undo-changes or --audit).
  --no-related                  With --since: run every test file from the start ("related": false in the config).
  --timeout SECONDS             Time limit for one run of the suite (default: 60). With --runner node, a trial
                                without this option gets 10 times the baseline, within 5 to 60 seconds.
  --baseline-timeout SECONDS    Time limit for the baseline suite run (defaults to --timeout).
  --baseline-workers N          Vitest workers for the baseline run (default: 1 for focused trace; --concurrency for session).
  --after-failed-trial CMD      Shell command run after a failed/timed-out/errored trial (before control) to reset external state.
  --project NAME                Vitest or Playwright project or e2e target. Repeatable.
  --worker-env NAME=VALUE       Set NAME for the tests in every temporary copy. {worker} is the copy's worker
                                index, {worker*STEP+BASE} a value from it (e.g. PORT={worker*10+19900}), and
                                {tmpdir} the copy's own temporary directory (e.g. TMPDIR={tmpdir}).
                                Repeatable. Also "workerEnv": { "NAME": "VALUE" } in targeted-mutation.config.json.
                                Tests in each copy also get TMT_WORKER_INDEX (0-based, distinct among copies
                                running at the same time) and TMT_WORKER_TMPDIR. With --worker-env, each copy
                                keeps one Vitest instance open at a time; VITEST_POOL_ID tells its workers apart.
  --temp-dir DIR                Make the temporary project copies under DIR (default: TMT_TMPDIR, else TMPDIR
                                or the system temporary directory).

Targeted rules (names for --exclude-rule and tmt:ignore):
${targetedRuleList.map(({ id, summary }) => `  ${id.padEnd(28)}  ${summary}`).join('\n')}

Output & Baselines:
  --format text|json|jsonl|sarif|markdown
                                Output format (analyze defaults to text on a terminal and json otherwise).
  --markdown-summary            With --format markdown: collapse per-gap details inside a <details> block for compact PR summaries.
  --verbose                     Include killed edits in text output (hidden by default).
  --only-gaps                   Show only test gaps and summary in text output.
                                A test gap is an edit that no test detected, with the missing input or assertion.
  --summary by-function         Count survivors, gaps, timeouts, and unreached edits per file and enclosing function
                                (text and markdown table; "functionSummary" in JSON).
  --fail-on-gaps                Exit with code 2 when one or more test gaps are reported (default).
  --no-fail-on-gaps             Do not exit with code 2 for test gaps ("failOnGaps": false in the config).
                                Errors, incomplete runs and signals keep their exit codes.
  --ignore-likely-equivalent    Do not exit with code 2 for likely-equivalent gaps alone (still reported in tally).
  --require-exercised           Exit with code 1 when the selected scope has no edit sites or no edit is exercised by tests.
  --compact-json                Minify JSON and share reached tests through a test catalog.
  --json-out FILE               Also write the JSON report to FILE (can be combined with --format text).
  --sarif-out FILE              Also write the SARIF report to FILE (can be combined with --format text).
  --emit-todos FILE             Write a test-todo scaffold (it.todo / test.fixme) from reported gaps to FILE.
  --from FILE                   explain: read the JSON report from FILE (defaults to stdin when piped).
  --baseline FILE               Suppress findings already recorded in FILE.
  --write-baseline FILE         Write this run's findings to FILE for future --baseline runs (preserves out-of-scope entries).
  --replace-baseline            With --write-baseline: replace an existing baseline file even on partial or empty scopes.
  --mode script|module          extract: parse goal.
  --dialect ts|tsx              extract: source dialect.
  -h, --help                    Show this help.
  -v, --version                 Show the version.

Exit codes of analyze (the first that applies):
  130, 143                      Interrupted by SIGINT or SIGTERM (the first signal counts).
  1                             Error: wrong arguments or configuration, a failing baseline, a source file that does
                                not parse, or --require-exercised not met.
  3                             The run is incomplete: some edit could not be judged.
  2                             Test gaps remain (see --no-fail-on-gaps).
  0                             None of the above.`;

export function chooseFormat(requested: string | undefined, terminal: boolean): string {
  if (requested === undefined) return terminal ? 'text' : 'json';
  if (!['text', 'json', 'jsonl', 'sarif', 'markdown'].includes(requested)) {
    throw new Error('Expected --format text|json|jsonl|sarif|markdown');
  }
  return requested;
}

// Test names and runner output come from the analyzed project and can carry terminal control sequences.
const printable = (value: unknown): string => stripVTControlCharacters(String(value)).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
const oneLine = (value: unknown): string => printable(stripVTControlCharacters(String(value)).replace(/[\r\n\t\u2028\u2029]+/g, ' '));
const noEditableLines = (profile = 'targeted') =>
  `The changed lines contain no editable expressions for --mutators ${profile}.` +
  (profile === 'full' ? '' : ' To check other expressions on these lines, use --mutators full.');
export function runnerFailureReason({ statusReason, errors, output }: { statusReason?: unknown; errors?: readonly unknown[]; output?: unknown }): string {
  const detail = String(statusReason ?? '').trim() || String(errors?.[0] ?? '').trim();
  if (detail) return detail.split(/\r?\n/, 1)[0].trim();
  const log = String(output ?? '').trim();
  return log.slice(log.lastIndexOf('\n') + 1).trim();
}

const firstLine = (value: unknown): string => printable(value).split('\n').find(line => line.trim())?.trim() ?? '';
const compactSnippet = (value: unknown, maxLength = 48): string => {
  const flat = printable(value).replace(/\s+/g, ' ').trim();
  return flat.length > maxLength ? flat.slice(0, maxLength - 3) + '...' : flat;
};
const STUB_REPLACEMENTS = new Set(['() => undefined', '{}', '[]', '""', "''", '``', 'true', 'false']);

function countLeadingChar(text: string, ch: string): number {
  let i = 0;
  while (i < text.length && text[i] === ch) i++;
  return i;
}

function countTrailingChar(text: string, ch: string): number {
  let i = 0;
  while (i < text.length && text[text.length - 1 - i] === ch) i++;
  return i;
}

function commonPrefixLength(a: string, aOffset: number, b: string, bOffset: number): number {
  const limit = Math.min(a.length - aOffset, b.length - bOffset);
  let i = 0;
  while (i < limit && a[aOffset + i] === b[bOffset + i]) i++;
  return i;
}

function commonSuffixLength(a: string, aMin: number, aEnd: number, b: string, bMin: number, bEnd: number): number {
  const limit = Math.min(aEnd - aMin, bEnd - bMin);
  let i = 0;
  while (i < limit && a[aEnd - 1 - i] === b[bEnd - 1 - i]) i++;
  return i;
}

function middleClip(text: string, maxLength = 68): string {
  if (text.length <= maxLength) return text;
  const keepEnd = Math.max(12, Math.floor((maxLength - 3) * 0.45));
  const keepStart = Math.max(12, maxLength - 3 - keepEnd);
  return text.slice(0, keepStart).trimEnd() + '...' + text.slice(text.length - keepEnd).trimStart();
}

const flattenLines = (value: unknown): string => printable(value).replace(/\s*(?:\r\n|[\n\r\u2028\u2029])\s*/g, ' ').trim();

function windowAroundDiff(a: string, b: string, maxLength = 68): [string, string] {
  const p = commonPrefixLength(a, 0, b, 0);
  const lead = Math.max(0, p - Math.floor((maxLength - 12) / 2));
  const sliceOne = (text: string): string => {
    const start = Math.min(lead, Math.max(0, text.length - (maxLength - 6)));
    const prefix = start > 0 ? '...' : '';
    const budget = maxLength - prefix.length;
    if (text.length - start <= budget) return prefix + text.slice(start);
    return prefix + text.slice(start, start + budget - 3) + '...';
  };
  return [sliceOne(a), sliceOne(b)];
}

function formatEditPair(original: unknown, replacement: unknown, maxLength = 68): [string, string] {
  const origStr = String(original ?? '');
  const replStr = String(replacement ?? '');
  const origFirst = firstLine(origStr);
  const replFirst = firstLine(replStr);
  const rawOrig = flattenLines(origStr);
  const rawRepl = flattenLines(replStr);

  if (origFirst === replFirst && rawOrig !== rawRepl && /:\s*$/.test(rawRepl) && rawOrig.length > rawRepl.length) {
    const origFlat = compactSnippet(origStr);
    const shownRepl = `${compactSnippet(replStr, 40)} (empty)`;
    if (origFlat !== shownRepl) return [origFlat, shownRepl];
  }

  const multiline = origStr.includes('\n') || replStr.includes('\n');
  if (multiline && origFirst !== replFirst && STUB_REPLACEMENTS.has(rawRepl)) {
    return [origFirst, replFirst];
  }

  if (rawOrig === rawRepl) return [origFirst, replFirst];
  if (rawOrig.length <= maxLength && rawRepl.length <= maxLength) {
    return [rawOrig, rawRepl];
  }

  let aStart = 0;
  let bStart = 0;
  let prefixLen = commonPrefixLength(rawOrig, 0, rawRepl, 0);
  const openOrig = countLeadingChar(rawOrig, '(');
  const openRepl = countLeadingChar(rawRepl, '(');
  if (openRepl > openOrig) {
    const extra = openRepl - openOrig;
    const shifted = commonPrefixLength(rawOrig, 0, rawRepl, extra);
    if (shifted > prefixLen) {
      bStart = extra;
      prefixLen = shifted;
    }
  } else if (openOrig > openRepl) {
    const extra = openOrig - openRepl;
    const shifted = commonPrefixLength(rawOrig, extra, rawRepl, 0);
    if (shifted > prefixLen) {
      aStart = extra;
      prefixLen = shifted;
    }
  }

  let cutHead = 0;
  if (prefixLen > 20) {
    const target = Math.max(8, prefixLen - 16);
    const beforeSpace = rawOrig.lastIndexOf(' ', aStart + target);
    if (beforeSpace > aStart + 6) {
      cutHead = beforeSpace + 1 - aStart;
    } else {
      const afterSpace = rawOrig.indexOf(' ', aStart + target);
      if (afterSpace !== -1 && afterSpace < aStart + prefixLen - 4) {
        cutHead = afterSpace + 1 - aStart;
      } else {
        cutHead = prefixLen - 12;
      }
    }
  }

  let aEnd = rawOrig.length;
  let bEnd = rawRepl.length;
  let suffixLen = commonSuffixLength(rawOrig, aStart + prefixLen, aEnd, rawRepl, bStart + prefixLen, bEnd);
  const closeOrig = countTrailingChar(rawOrig, ')');
  const closeRepl = countTrailingChar(rawRepl, ')');
  if (closeRepl > closeOrig) {
    const extra = closeRepl - closeOrig;
    if (bEnd - extra >= bStart + prefixLen) {
      const shifted = commonSuffixLength(rawOrig, aStart + prefixLen, aEnd, rawRepl, bStart + prefixLen, bEnd - extra);
      if (shifted > suffixLen) {
        bEnd -= extra;
        suffixLen = shifted;
      }
    }
  } else if (closeOrig > closeRepl) {
    const extra = closeOrig - closeRepl;
    if (aEnd - extra >= aStart + prefixLen) {
      const shifted = commonSuffixLength(rawOrig, aStart + prefixLen, aEnd - extra, rawRepl, bStart + prefixLen, bEnd);
      if (shifted > suffixLen) {
        aEnd -= extra;
        suffixLen = shifted;
      }
    }
  }

  const buildWithHead = (headCut: number): [string, string] => [
    headCut > 0 ? `${rawOrig.slice(0, aStart)}...${rawOrig.slice(aStart + headCut)}` : rawOrig,
    headCut > 0 ? `${rawRepl.slice(0, bStart)}...${rawRepl.slice(bStart + headCut)}` : rawRepl,
  ];

  let [shownOrig, shownRepl] = buildWithHead(cutHead);
  if ((shownOrig.length > maxLength || shownRepl.length > maxLength) && suffixLen > 20) {
    const keepSuffix = 12;
    const spaceOffset = rawOrig.indexOf(' ', aEnd - suffixLen + keepSuffix);
    const dropTail = (spaceOffset !== -1 && spaceOffset < aEnd - 6)
      ? (aEnd - spaceOffset)
      : (suffixLen - keepSuffix);
    if (dropTail > 4) {
      const origCore = headCutSlice(rawOrig, aStart, cutHead, aEnd - dropTail);
      const replCore = headCutSlice(rawRepl, bStart, cutHead, bEnd - dropTail);
      shownOrig = `${origCore}...${rawOrig.slice(aEnd)}`;
      shownRepl = `${replCore}...${rawRepl.slice(bEnd)}`;
    }
  }

  const clippedOrig = middleClip(shownOrig, maxLength);
  const clippedRepl = middleClip(shownRepl, maxLength);
  if (clippedOrig === clippedRepl && shownOrig !== shownRepl) {
    return windowAroundDiff(shownOrig, shownRepl, maxLength);
  }
  return [clippedOrig, clippedRepl];
}

function headCutSlice(text: string, wrapperStart: number, cutHead: number, end: number): string {
  if (cutHead > 0) return `${text.slice(0, wrapperStart)}...${text.slice(wrapperStart + cutHead, end)}`;
  return text.slice(0, end);
}

const at = (location: Partial<SourceLocation> | null | undefined): string => {
  if (!location) return '(unknown location)';
  const file = printable(location.file);
  if (location.line !== undefined && location.column !== undefined) return `${file}:${location.line}:${location.column}`;
  if (location.line !== undefined) return `${file}:${location.line}`;
  return file;
};

function describeEdit(mutant: ReportedMutant): string {
  const name = mutant.mutatorName ?? mutant.rule ?? 'edit';
  if (mutant.since !== undefined) {
    const rev = printable(mutant.since.slice(0, 12));
    if (mutant.together) return `${name}: the changes of the file together as it was at ${rev}`;
    const shown = mutant.snippet ? printable(mutant.snippet) : (firstLine(mutant.original) || '(removed lines)');
    if (mutant.addedOnly) return `${name}: without \`${shown}\` (added since ${rev})`;
    return `${name}: ${shown} as it was at ${rev}`;
  }
  if (mutant.original !== undefined) {
    const [shownOrig, shownRepl] = formatEditPair(mutant.original, mutant.replacement);
    return `${name}: ${shownOrig} -> ${shownRepl}`;
  }
  const operator = String(mutant.replacement).trim();
  if (mutant.operator !== undefined && /^[<>=!&|?+*\/%-]+$/.test(operator)) return `${name}: ${printable(mutant.operator)} -> ${operator}`;
  return `${name}: replace with ${firstLine(mutant.replacement)}`;
}

function formatCollectedFiles(files: unknown, limit = 10): string | null {
  if (!Array.isArray(files) || !files.length) return null;
  const shown = files.slice(0, limit).map(printable);
  const more = files.length - shown.length;
  return `  Collected test files (${files.length}): ${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
}

function baselineTestCount(report: RenderableReport) {
  const tests = report.baseline?.tests;
  if (!Array.isArray(tests)) return tests;
  return report.runner === 'e2e' ? tests.filter(test => (test as { status?: string } | null)?.status !== 'skipped').length : tests.length;
}

export function browserBaselineSummary(baseline: ReportedBaseline = {}): string {
  const failed = baseline.status === 'failed' ? baseline.failedTests?.[0] : undefined;
  const reason = (firstLine(failed?.failures?.[0] ?? baseline.errors?.[0] ?? baseline.statusReason ?? baseline.output ?? '') || baseline.status || 'unknown error').slice(0, 500);
  if (failed) return `Baseline failed: ${firstLine(failed.name)} — ${reason}`;
  const detail = firstLine(baseline.output?.split('\n').findLast(line => /[\p{L}\p{N}]/u.test(line)) ?? '');
  const hints = [...new Set((baseline.hints ?? []).map(hint => firstLine(hint)))];
  if (baseline.status === 'timeout' && !hints.some(hint => hint.includes('--baseline-timeout'))) hints.push('Try --baseline-timeout <seconds>.');
  return [`Baseline failed: ${reason}`, ...(detail && !reason.endsWith(detail) ? [detail.slice(-500)] : []), ...hints].join(' ');
}

export interface GroupedBaselineError {
  message: string;
  firstFile?: string;
  extraCount: number;
  sampleFiles: string[];
}

export function groupBaselineErrors(
  entries: ReadonlyArray<{ file?: unknown; message?: unknown }>,
  normalizeMessage: (value: unknown) => string = (value: unknown) => printable(String(value).replace(/\r\n/g, '\n')).trim().split('\n')
    .map(line => line.trim()).filter(line => line && !/^at\s/.test(line)).join('\n    '),
): GroupedBaselineError[] {
  const groups: GroupedBaselineError[] = [];
  const byMessage = new Map<string, GroupedBaselineError>();
  for (const entry of entries) {
    const msg = normalizeMessage(entry.message);
    const file = entry.file !== undefined ? oneLine(entry.file) : undefined;
    const existing = byMessage.get(msg);
    if (existing) {
      existing.extraCount++;
      if (file !== undefined && existing.sampleFiles.length < 2) existing.sampleFiles.push(file);
    } else {
      const group: GroupedBaselineError = { message: msg, ...(file !== undefined ? { firstFile: file } : {}), extraCount: 0, sampleFiles: [] };
      byMessage.set(msg, group);
      groups.push(group);
    }
  }
  return groups;
}

export function changedScopeHints(scope: Pick<import('./scope.mjs').ScopeEntry, 'file' | 'changed'>[], advice: readonly string[] = []): string[] {
  const hints = scope.slice(0, 10).map(({ file, changed }) => {
    const lines = changed?.slice(0, 8).map(([start, end]) => start === end ? String(start) : `${start}-${end}`).join(',');
    const summary = lines ? ':' + lines : changed ? ' (deletions only)' : ' (all lines)';
    const omitted = changed && changed.length > 8 ? ` (+${changed.length - 8} more)` : '';
    const path = oneLine(file).replaceAll('\\', '/').replace(/[\u2028\u2029]/g, ' ');
    return `Changed since the selected revision: ${path}${summary}${omitted}`;
  });
  const more = scope.length - hints.length;
  if (more) hints.push(`+${more} more changed file${more === 1 ? '' : 's'}`);
  return [...advice, ...hints];
}

function describeBaseline(baseline: ReportedBaseline = {}, runner?: string): string[] {
  const collectedLine = formatCollectedFiles(baseline.files);
  if (baseline.status === 'timeout' && baseline.suiteTimedOut !== false) {
    const limit = baseline.timeoutSeconds !== undefined ? ` after ${baseline.timeoutSeconds}s` : '';
    const errors = baseline.errors?.length ? baseline.errors : baseline.statusReason ? [baseline.statusReason] : [];
    const startup = baseline.startedTests === 0 || /before any tests ran|No tests ran/i.test(String(errors[0]));
    const lines = [
      `The baseline test suite timed out${limit} before any edit.`,
      ...(collectedLine ? [collectedLine] : []),
      ...(runner === 'e2e' || runner === 'playwright' || runner === 'node'
        ? [...errors.map(error => `  ${firstLine(error)}`),
          '  Try increasing the limit with --baseline-timeout <seconds> (or --timeout <seconds>).' +
          (startup ? '' : ' You can also narrow the suite with --test <file|glob>.')]
        : ['  Try increasing the limit with --baseline-timeout <seconds> (or --timeout <seconds>), enabling --baseline-workers <N>, or narrowing the suite with --test <file|glob>.']),
    ];
    if (baseline.output?.trim()) {
      lines.push(...printable(baseline.output.replace(/\r\n/g, '\n')).trim().split('\n').slice(runner === 'e2e' ? -15 : -10).map(line => `  ${line}`).filter(line => runner !== 'e2e' || !lines.includes(line)));
    }
    for (const hint of new Set(baseline.hints)) {
      if (!String(hint).includes('--baseline-timeout')) lines.push(`  Hint: ${printable(hint)}`);
    }
    return lines;
  }
  const lines = [`The test suite did not pass before any edit (baseline ${baseline.status ?? 'unknown'}). Fix it and run again.`];
  if (collectedLine) lines.push(collectedLine);
  for (const failed of baseline.failedTests ?? []) {
    lines.push(`  FAILED ${printable(failed.file)} > ${printable(failed.name)}`);
    for (const failure of failed.failures ?? []) lines.push(`    ${firstLine(failure)}`);
  }
  const errorMessage = (value: unknown): string => printable(String(value).replace(/\r\n/g, '\n')).trim().split('\n')
    .map(line => line.trim()).filter(line => line && !/^at\s/.test(line)).join('\n    ');
  const displayError = (message: string): string => {
    const parts = message.split('\n');
    const omitted = parts.length - 20;
    return omitted > 0 ? parts.slice(0, 20).join('\n') + `\n    ... ${omitted} line${omitted === 1 ? '' : 's'} omitted` : message;
  };
  const seenFileErrorMessages = new Set<string>();
  const seenErrorTextLines = new Set<string>();
  const recordSeenLines = (message: string): void => {
    for (const part of message.split('\n')) {
      const trimmed = part.trim();
      if (trimmed) seenErrorTextLines.add(trimmed);
    }
  };
  for (const group of groupBaselineErrors(baseline.fileErrors ?? [], errorMessage)) {
    seenFileErrorMessages.add(group.message);
    recordSeenLines(group.message);
    const more = group.extraCount > 0 ? ` (+${group.extraCount} more similar ${group.extraCount === 1 ? 'error' : 'errors'})` : '';
    lines.push(`  ERROR ${group.firstFile ?? '<unknown>'}: ${displayError(group.message)}${more}`);
  }
  const unshownErrors = (baseline.errors ?? [])
    .map(error => ({ message: error }))
    .filter(({ message }) => !seenFileErrorMessages.has(errorMessage(message)));
  for (const group of groupBaselineErrors(unshownErrors, errorMessage)) {
    recordSeenLines(group.message);
    const more = group.extraCount > 0 ? ` (+${group.extraCount} more similar ${group.extraCount === 1 ? 'error' : 'errors'})` : '';
    lines.push(`  ERROR ${displayError(group.message)}${more}`);
  }
  const hasOpaqueWebServerError = Boolean(baseline.errors?.length) &&
    baseline.errors!.every(error => /config\.webServer/i.test(firstLine(error)));
  const hasVitestExit = baseline.status === 'error' && /^Vitest .* \(exit code /m.test(baseline.output ?? '');
  if (baseline.output?.trim() && (hasVitestExit ||
      (!baseline.failedTests?.length && !baseline.fileErrors?.length && (!baseline.errors?.length || hasOpaqueWebServerError)))) {
    const outputLines = printable(baseline.output.replace(/\r\n/g, '\n')).trim().split('\n')
      .map(line => line.trimEnd())
      .filter(line => !hasOpaqueWebServerError || (line.trim() && !seenErrorTextLines.has(line.trim())));
    if (outputLines.length) {
      lines.push(...outputLines.slice(-20).map(line => `  ${line}`));
    }
  }
  for (const hint of baseline.hints ?? []) {
    lines.push(`  Hint: ${printable(hint)}`);
  }
  return lines;
}

function formatAssertionDetails(gap: ReportedGap): string[] {
  const lines: string[] = [];
  const shown = ((gap.tests ?? []) as ReportedTestCase[]).slice(0, 3).map(test => `${printable(test.file)} > ${printable(test.name)}`);
  const more = (gap.tests?.length ?? 0) - shown.length;
  const where = [...shown, ...(more > 0 ? [`${more} more`] : []), ...(gap.outsideTests ? ['code outside the tests'] : []), ...(gap.concurrentTests ? ['concurrent tests'] : [])].join('; ');
  const operands = gap.example?.operands ? ` (operands ${gap.example.operands.map(printable).join(', ')})` : '';
  if (where || operands) {
    lines.push(`  the edit gives another value in: ${where || '(unknown test)'}${operands}`);
  }
  if (!gap.equivalenceHint) {
    lines.push(gap.returnValue?.status === 'same' && !gap.strengthens && !gap.uiDiffs?.length
      ? '  add a test input where this difference reaches the return value or a side effect'
      : '  add an assertion on what this value decides');
  }
  return lines;
}

function describeGap(gap: ReportedGap, { grouped = false }: { grouped?: boolean } = {}): string[] {
  const ruleLabel = gap.rule ?? (gap.comparison ? gap.mutations?.[0]?.rule : undefined);
  const idTag = gap.findingId ? `  [${printable(gap.findingId)}]` : '';
  const header = grouped
    ? `  ${gap.kind ?? 'GAP'}${ruleLabel ? `  ${ruleLabel}` : ''}${idTag}`
    : `${gap.kind ?? 'GAP'} ${at(gap.location)}${ruleLabel ? `  ${ruleLabel}` : ''}${idTag}`;
  const indent = grouped ? '    ' : '  ';
  const lines = [header];
  const witness = gap.witness;
  const inputs = witness?.arguments ?? witness?.operands;
  if (gap.comparison && gap.expression === undefined) {
    lines.push(`${indent}\`${printable(gap.comparison.expression)}\``);
    const cmpLabel = gap.exampleCall ? 'comparison: ' : '';
    if (inputs && !witness!.arguments && inputs.length === 2) {
      const rightVal = printable(inputs[1]);
      const rightLabel = printable(gap.comparison.right) === rightVal
        ? ''
        : `, ${printable(gap.comparison.right)} = ${rightVal}`;
      lines.push(`${indent}this comparison never saw ${printable(gap.comparison.left)} = ${printable(inputs[0])}${rightLabel} ` +
        `(${cmpLabel}original ${printable(witness!.original)}, edited ${printable(witness!.mutant)})`);
    } else if (inputs) {
      lines.push(`${indent}${witness!.arguments ? 'arguments' : 'operands'} (${inputs.map(printable).join(', ')}): ` +
        `${cmpLabel}original ${printable(witness!.original)}, edited ${printable(witness!.mutant)}`);
    }
    if (gap.untestedInputs) lines.push(`${indent}${printable(gap.untestedInputs.text)}`);
    if (gap.kind === 'INPUT GAP' && gap.missing && !inputs) lines.push(`${indent}add ${printable(gap.missing)}`);
  } else if (inputs) {
    lines.push(`${indent}${witness!.arguments ? 'arguments' : 'operands'} (${inputs.map(printable).join(', ')}): ` +
      `original ${printable(witness!.original)}, edited ${printable(witness!.mutant)}`);
  }
  if (gap.expression !== undefined) {
    const edit = gap.mutations?.[0]?.replacement;
    const [shownExpr, shownEdit] = edit !== undefined
      ? formatEditPair(gap.expression, edit)
      : [firstLine(gap.expression), ''];
    lines.push(`${indent}\`${shownExpr}\` passes every test as \`${shownEdit}\`` +
      (gap.reachedBy === undefined ? '' : ` (${gap.reachedBy} ${gap.reachedBy === 1 ? 'test reaches' : 'tests reach'} it)`));
    if (gap.advice) lines.push(`${indent}${printable(gap.advice)}`);
    else if (gap.missing && gap.uncertain) {
      lines.push(`${indent}add ${printable(gap.missing)}, or an assertion that tells them apart: the recording cannot tell whether a test has such an input`);
    } else if (gap.missing) lines.push(`${indent}add ${printable(gap.missing)}`);
    else if (gap.kind !== 'SURVIVED') lines.push(...formatAssertionDetails(gap).map(l => grouped ? `  ${l}` : l));
  } else if (gap.kind === 'ASSERTION GAP') {
    const edit = gap.mutations?.[0];
    if (edit) {
      const replacement = String(edit.replacement ?? '').trim();
      let detail;
      if (gap.operator !== undefined && /^[<>=!&|?+*\/%-]+$/.test(replacement)) {
        detail = `\`${printable(gap.operator)} -> ${printable(replacement)}\``;
      } else if (edit.original !== undefined) {
        const [shownOrig, shownRepl] = formatEditPair(edit.original, edit.replacement);
        detail = `\`${shownOrig}\` -> \`${shownRepl}\``;
      } else {
        detail = `replace with \`${firstLine(edit.replacement)}\``;
      }
      lines.push(`${indent}edit ${detail} survived`);
    }
    if (gap.advice) lines.push(`${indent}${printable(gap.advice)}`);
    else lines.push(...formatAssertionDetails(gap).map(l => grouped ? `  ${l}` : l));
  }
  if (gap.kind === 'UNTESTED CHANGE') {
    const rev = printable(String(gap.since).slice(0, 12));
    if (gap.together) {
      lines.push(`${indent}the tests pass with these changes of the file put back together as they were at ${rev}`,
        `${indent}add a test that fails without the change`);
    } else if (gap.addedOnly && gap.snippet) {
      lines.push(`${indent}the tests pass without added \`${printable(gap.snippet)}\` (since ${rev})`,
        `${indent}add a test that fails without the change`);
    } else if (gap.snippet) {
      lines.push(`${indent}the tests pass with \`${printable(gap.snippet)}\` put back as it was at ${rev}`,
        `${indent}add a test that fails without the change`);
    } else {
      lines.push(`${indent}the tests pass with this change put back as it was at ${rev}`,
        `${indent}add a test that fails without the change`);
    }
  }
  for (const [label, list] of [['also evaluates', gap.effects?.nowRuns], ['no longer evaluates', gap.effects?.noLongerRuns]] as Array<[string, ReachedCode[] | undefined]>) {
    for (const entry of list ?? []) {
      lines.push(`${indent}with the edit, ${entry.test === undefined ? 'loading the file' : `\`${printable(entry.test)}\``} ${label} ` +
        `\`${firstLine(entry.expression)}\` (${printable(entry.location.file)}:${entry.location.line})`);
    }
  }
  const { returnValue } = gap;
  if (returnValue?.status === 'changed' && !gap.strengthens) {
    const [original, edited] = windowAroundDiff(flattenLines(returnValue.original), flattenLines(returnValue.edited));
    const outcome = (text: string) => text.startsWith('throws ') ? text : `returns ${text}`;
    const test = typeof returnValue.test === 'string' ? returnValue.test : returnValue.test?.name;
    lines.push(`${indent}in \`${printable(test)}\`, ${returnValue.function === undefined ? 'the callback' : `\`${firstLine(returnValue.function)}\``} ` +
      `${outcome(edited)} instead of ${original}, and the test passes`);
  }
  if (gap.strengthens) {
    if (gap.strengthens.kind === 'state') {
      lines.push(`${indent}${printable(gap.strengthens.file)} > ${printable(gap.strengthens.test)} leaves \`${printable(gap.strengthens.expression)}\` unasserted: ` +
        `it is ${printable(gap.strengthens.original)}, and ${printable(gap.strengthens.edited)} with the edit`);
    } else {
      lines.push(`${indent}${printable(gap.strengthens.file)} > ${printable(gap.strengthens.test)} calls \`${printable(gap.strengthens.call)}\` without pinning its result: ` +
        `it gives ${printable(gap.strengthens.original)}, and ${printable(gap.strengthens.edited)} with the edit`);
    }
  }
  for (const ui of gap.uiDiffs ?? []) {
    lines.push(`${indent}UI diff (${printable(ui.locator)}): "${printable(ui.originalText)}" -> "${printable(ui.editedText)}"`);
  }
  if (gap.kind === 'INPUT GAP' && gap.reachedTests?.length) {
    const names = gap.reachedTests.slice(0, 3).map(t => (typeof t === 'string' ? printable(t) : `${printable(t.file)} > ${printable(t.name)}`));
    const extra = gap.reachedTests.length > 3 ? ` (+${gap.reachedTests.length - 3} more)` : '';
    lines.push(`${indent}reached by: ${names.join(', ')}${extra}`);
  }
  if (gap.priorKilled) {
    const priorTests = (gap.priorKilled.tests ?? []).slice(0, 2).map(t => (typeof t === 'string' ? printable(t) : `${printable(t.file)} > ${printable(t.name)}`));
    const suffix = priorTests.length ? ` (${priorTests.join(', ')})` : '';
    lines.push(`${indent}prior report: killed${suffix} (disagreed with current runner)`);
  }
  if (gap.priorSurvived) {
    lines.push(`${indent}prior report: survived in ${printable(gap.priorSurvived.source)}; this run did not reach it`);
  }
  if (gap.equivalenceHint) {
    lines.push(`${indent}note: ${printable(gap.equivalenceReason ?? gap.equivalenceHint)}`);
  } else if (gap.note) {
    lines.push(`${indent}note: ${printable(gap.note)}`);
  }
  if (gap.confidence === 'low' && gap.confidenceReason) lines.push(`${indent}low confidence: ${printable(gap.confidenceReason)}`);
  if (gap.ignoreSelector) {
    lines.push(`${indent}to ignore: // tmt:ignore[${printable(gap.ignoreSelector)}] <reason>`);
  }
  if (gap.suggestedTest) lines.push(`${indent}suggested test: ${printable(gap.suggestedTest)}`);
  else if (gap.exampleCall) lines.push(`${indent}example call: ${printable(gap.exampleCall)}`);
  if (gap.weakened) {
    lines.push(`${indent}the tests as they were at ${printable(String(gap.weakened.since).slice(0, 12))} caught this: a change to the tests lets it through`);
  }
  if (gap.seed) lines.push(`${indent}based on: ${printable(gap.seed.file)} > ${printable(gap.seed.test)}`);
  if (gap.requirement) lines.push(`${indent}requirement: ${firstLine(gap.requirement)}`);
  if (gap.suggestedTestFile) lines.push(`${indent}suggested test file: ${printable(gap.suggestedTestFile)}`);
  if (gap.verification?.status) lines.push(`${indent}verification: ${printable(gap.verification.status)}`);
  if (gap.verification?.baselineWithWitness) {
    lines.push(`${indent}verification: original ${printable(gap.verification.baselineWithWitness)}, edited ${printable(gap.verification.rewriteWithWitness)}`);
  }
  return lines;
}

function dedupeRenderedGaps(gaps: ReportedGap[]): ReportedGap[] {
  const seen = new Set<string>();
  const out: ReportedGap[] = [];
  for (const gap of gaps) {
    if (gap.kind === 'INPUT GAP' && gap.site && Array.isArray(gap.witness?.operands)) {
      const key = JSON.stringify([gap.site, gap.witness!.operands, gap.witness!.original, gap.witness!.mutant]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(gap);
  }
  return out;
}

function editSpanOf(gap: ReportedGap | null | undefined): readonly number[] | null {
  const edit = gap?.mutations?.[0]?.edit;
  if (Array.isArray(edit) && Number.isInteger(edit[0]) && Number.isInteger(edit[1]) && edit[1] >= edit[0]) {
    return edit;
  }
  if (Number.isInteger(gap?.location?.start) && Number.isInteger(gap?.location?.end) && gap!.location!.end! >= gap!.location!.start!) {
    return [gap!.location!.start!, gap!.location!.end!];
  }
  return null;
}

function groupGapsByLocation(gaps: ReportedGap[]): Array<{ loc: string; gaps: ReportedGap[] }> {
  const order: string[] = [];
  const byLoc = new Map<string, ReportedGap[]>();
  // Group overlapping sub-hunk UNTESTED CHANGE diagnostics under their enclosing whole-hunk location
  // while keeping every individual diagnostic intact in JSON output.
  const wholeHunkRanges: Array<{ file: string; start: number; end: number; loc: string }> = [];
  for (const gap of gaps) {
    if (gap.kind === 'UNTESTED CHANGE' && !gap.subhunk && gap.location?.file) {
      const span = editSpanOf(gap);
      if (span) wholeHunkRanges.push({ file: gap.location.file, start: span[0], end: span[1], loc: at(gap.location) });
    }
  }
  for (const gap of gaps) {
    let loc = at(gap.location);
    if (gap.kind === 'UNTESTED CHANGE' && gap.subhunk && gap.location?.file) {
      const span = editSpanOf(gap);
      if (span) {
        const parent = wholeHunkRanges.find(h => h.file === gap.location!.file && h.start <= span[0] && h.end >= span[1]);
        if (parent) loc = parent.loc;
      }
    }
    let list = byLoc.get(loc);
    if (!list) {
      list = [];
      byLoc.set(loc, list);
      order.push(loc);
    }
    list.push(gap);
  }
  return order.map(loc => ({ loc, gaps: byLoc.get(loc)! }));
}

interface FileSummaryRow {
  file: string;
  edits: number;
  killed: number;
  priorKilled: number;
  gaps: number;
  timeout: number;
  unreached: number;
  unevaluated: number;
  other: number;
}

function buildFileSummaryRows(mutants: ReportedMutant[], gaps: ReportedGap[], { extraction = [], scannedFileList = [], profile }: RenderableReport) {
  const rows = new Map<string, FileSummaryRow>();
  const getRow = (file: unknown): FileSummaryRow => {
    const key = String(file || '(unknown)');
    let row = rows.get(key);
    if (!row) {
      row = { file: oneLine(key).replace(/[\u2028\u2029]/g, ' '), edits: 0, killed: 0, priorKilled: 0, gaps: 0, timeout: 0, unreached: 0, unevaluated: 0, other: 0 };
      rows.set(key, row);
    }
    return row;
  };
  if (profile !== 'witnesses') {
    const files = new Set(scannedFileList);
    for (const source of extraction) {
      if (source.path !== 'diagnostic' && source.file) files.add(source.file);
    }
    if (files.size >= 2) files.forEach(getRow);
  }
  for (const m of mutants) {
    const row = getRow(m.location?.file);
    row.edits++;
    if (m.status === 'killed') {
      if (m.evidence === 'prior-report') row.priorKilled++;
      else row.killed++;
    } else if (m.status === 'timeout') {
      row.timeout++;
    } else if (m.status === 'unreached') {
      row.unreached++;
    } else if (m.status === 'unevaluated') {
      row.unevaluated++;
    } else if (m.status !== 'survived') {
      row.other++;
    }
  }
  for (const g of gaps) {
    getRow(g.location?.file).gaps++;
  }
  const all = [...rows.values()];
  const empty = all.filter(row => row.edits === 0);
  const omitted = empty.length - 10;
  return omitted > 0
    ? { fileRows: [...all.filter(row => row.edits > 0), ...empty.slice(0, 10)], more: `... and ${plural(omitted, 'more file')} with 0 edits` }
    : { fileRows: all, more: '' };
}

function suggestFull(report: RenderableReport): boolean {
  if (report.mutators !== 'targeted' || report.profile === 'witnesses' || report.noSitesReason || report.noSitesHint) return false;
  if ((report.shard?.totalCandidates ?? 0) > 0 && report.shard?.selectedCandidates === 0) return false;
  const { extraction = [], scannedFiles = 0 } = report;
  if (extraction.length) return extraction.some(source => source.path !== 'diagnostic');
  return scannedFiles > 0;
}

function formatTally(mutants: ReportedMutant[]): string {
  const counts = new Map<string | undefined, number>();
  for (const mutant of mutants) {
    const key = mutant.status === 'killed' && mutant.evidence === 'prior-report'
      ? 'skipped (prior report)'
      : mutant.status === 'survived' && mutant.evidence === 'prior-report'
        ? 'survived (prior report)'
        : mutant.status;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([status, count]) => `${count} ${status}`).join(', ') || 'none';
}

const plural = (count: number, singular: string, pluralForm = singular + 's'): string => `${count} ${count === 1 ? singular : pluralForm}`;

export function summarizeReport(report: RenderableReport | null | undefined): { edits: number; gaps: number; otherSurvivors: number } {
  const mutants = report?.mutants ?? [];
  const gaps = report?.diagnostics ?? [];
  const { otherSurvivors } = survivorCounts(report, annotateFindingIds(gaps as AnnotatableGaps) as ReportedGap[]);
  return { edits: mutants.length, gaps: gaps.length, otherSurvivors };
}

function survivorCounts(report: RenderableReport | null | undefined, gaps: ReportedGap[]) {
  const mutants = report?.mutants ?? [];
  const gapSites = new Set<unknown>(gaps.map(gap => gap.site).filter(Boolean));
  const findingIds = new Set<unknown>(gaps.map(gap => gap.findingId).filter(Boolean));
  const covered = new Set(mutants.filter(m => m.status === 'survived' && m.coveredBy &&
    (gapSites.has(m.coveredBy.site) || findingIds.has(m.coveredBy.findingId)))
    .map(m => m.id ?? m.site ?? m));
  const otherSurvivors = report?.mutators === 'full'
    ? mutants.filter(mutant =>
      mutant.status === 'survived' &&
      !covered.has(mutant.id ?? mutant.site ?? mutant) &&
      !gapSites.has(mutant.id ?? mutant.site) &&
      !(mutant.sharedWith && gapSites.has(mutant.sharedWith)) &&
      !String(mutant.mutatorName ?? mutant.rule ?? '').includes('/'))
      .length
    : 0;
  return { covered: covered.size, otherSurvivors };
}

export function formatSessionFailure({ runnerLabel = 'Session', events = [], run = {} }: { runnerLabel?: string; events?: readonly SessionLogEvent[]; run?: SessionProcessResult } = {}) {
  const lastErrorEvent = events.findLast(event => event.error);
  const explicitError = lastErrorEvent?.error;
  const fallbackReason = `${runnerLabel} session stopped (exit ${run.status ?? run.signal ?? 'unknown'})`;
  const rawReason = explicitError ?? run.error?.message ?? fallbackReason;
  const reason = firstLine(rawReason).slice(0, 240) || fallbackReason;
  const rawStderr = typeof run.stderr === 'string' ? run.stderr.trim() : '';
  const maxStderrChars = 8192;
  const stderr = rawStderr.length > maxStderrChars
    ? `...(truncated)...\n${rawStderr.slice(-maxStderrChars)}`
    : rawStderr;
  const activeMutants = Array.isArray(lastErrorEvent?.activeMutants) && lastErrorEvent!.activeMutants.length
    ? lastErrorEvent!.activeMutants
    : undefined;
  const teardownOverran = Boolean(lastErrorEvent?.teardownOverran);
  return {
    reason,
    ...(run.status !== null && run.status !== undefined ? { exitCode: run.status } : {}),
    ...(run.signal ? { signal: run.signal } : {}),
    ...(activeMutants ? { activeMutants } : {}),
    ...(teardownOverran ? { teardownOverran: true } : {}),
    ...(stderr ? { stderr } : {}),
  };
}

export function formatDurationEstimate(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return '<1s';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `~${totalSec}s`;
  if (totalSec < 3600) {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return seconds === 0 ? `~${minutes}m` : `~${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  return minutes === 0 ? `~${hours}h` : `~${hours}h ${minutes}m`;
}

// `reachedMs` is the time the tests that reach the edits took in the baseline, summed over the edits. Warm trials run
// only those tests, so they cost that time plus loading the suite about once more. Without it (one full suite run per
// edit) and as the upper bound, every edit counts as a whole baseline.
export function formatInitialEta(baselineMs: number, runnableCount: number, concurrency = 1, reachedMs?: number): string {
  if (!Number.isFinite(baselineMs) || baselineMs < 0) return '';
  if (!Number.isFinite(runnableCount) || runnableCount <= 0) return '';
  const requestedWorkers = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 1;
  const effectiveWorkers = Math.min(requestedWorkers, Math.max(1, Math.ceil(runnableCount)));
  const waves = Math.ceil(runnableCount / effectiveWorkers);
  const wholeSuiteMs = baselineMs * waves;
  const hasReached = reachedMs !== undefined && reachedMs >= 0;
  const est = formatDurationEstimate(hasReached ? Math.min(wholeSuiteMs, baselineMs + reachedMs / effectiveWorkers) : wholeSuiteMs);
  if (!est) return '';
  return effectiveWorkers > 1 ? ` (est. ${est} with ${effectiveWorkers} workers)` : ` (est. ${est})`;
}

export function formatBaselineElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  return `, ${(ms / 1000).toFixed(1)}s`;
}

export const instrumentedLine = (value: unknown): string =>
  stripVTControlCharacters(String(value)).split(/[\r\n\u2028\u2029]/, 1)[0].replace(/\p{Cc}/gu, '?').trim();

const instrumentedMarkdown = (value: string): string =>
  value.replace(/[\\`*_{}[\]<>|~!&]/g, '\\$&');

export function formatInstrumentedFailure(instrumented: RenderableReport['instrumented']): string | null {
  const failed = instrumented?.failedTests;
  if (!Array.isArray(failed) || !failed.length) return null;
  const shown = failed
    .slice(0, 5)
    .map(entry => typeof entry === 'string'
      ? instrumentedLine(entry)
      : [entry?.file, entry?.name].filter(v => v != null).map(instrumentedLine).filter(Boolean).join(' > '))
    .filter(Boolean);
  const rawCount = instrumented?.failedTestCount;
  const total = Math.max(failed.length, Number.isInteger(rawCount) ? rawCount! : 0);
  const omitted = total - shown.length;
  const more = omitted > 0 ? ` (+${omitted} more)` : '';
  return shown.length
    ? `Instrumented recording failed (${plural(total, 'test')}): ${shown.join('; ')}${more}.`
    : `Instrumented recording failed (${plural(total, 'test')}).`;
}

export function formatProgressSummary(report: RenderableReport): string {
  const { edits, gaps, otherSurvivors } = summarizeReport(report);
  const gapPart = otherSurvivors > 0
    ? `${plural(gaps, 'targeted gap')}, ${plural(otherSurvivors, 'other survivor')}`
    : plural(gaps, 'gap');
  const tally = edits > 0 ? ` (${formatTally(report.mutants!)})` : '';
  return `Completed (${report.evaluation}, ${plural(edits, 'edit')}${tally}, ${gapPart}).`;
}

function formatReachedHint(reachedTests: unknown): string {
  if (!Array.isArray(reachedTests) || !reachedTests.length) return '';
  const shown = (reachedTests as ReportedTestCase[]).slice(0, 2).map(test => `${printable(test.file)} > ${printable(test.name)}`);
  const more = reachedTests.length - shown.length;
  return `  (reached by: ${shown.join('; ')}${more > 0 ? `, +${more} more` : ''})`;
}

const unloadedAdvice = (runner?: string): string => runner === 'node'
  ? 'The selected tests did not load any target file. Check --test or whether tests import built output instead of source files.'
  : 'The selected tests did not load any target file. Check --test and --config.';

function allTargetsUnloaded(report: RenderableReport): boolean {
  if (!report.mutants?.length || !Array.isArray(report.unloadedFiles)) return false;
  const unloaded = new Set(report.unloadedFiles);
  return report.mutants.every(m => m.status === 'unreached' && unloaded.has(m.location?.file));
}

export function renderText(report: RenderableReport, { verbose = false, onlyGaps = false }: { verbose?: boolean; onlyGaps?: boolean } = {}): string {
  const lines: string[] = [];
  if (report.audit) {
    const { reexecuted, inconclusive } = report.audit;
    const suffix = inconclusive ? `, ${inconclusive} inconclusive` : report.runner === 'playwright' ? '' : ' with source-rewrite';
    lines.push(`Audit: ${plural(reexecuted, 'edit')} reexecuted${suffix}.`);
  }
  if (report.assertionSuggestions?.suggested === 0) lines.push(report.assertionSuggestions.summary);
  for (const file of report.extraction ?? []) {
    if (file.path !== 'diagnostic') continue;
    lines.push(`SKIPPED ${printable(file.file)}: ${file.reason ?? 'not analyzed'}`);
    for (const diagnostic of (file.diagnostics ?? []) as Array<{ message?: unknown }>) lines.push(`  ${firstLine(diagnostic.message)}`);
  }
  if (report.evaluation === 'baseline_error') {
    lines.push(...describeBaseline(report.baseline, report.runner));
    return lines.join('\n');
  }
  const mutants = report.mutants ?? [];
  const gaps = annotateFindingIds((report.diagnostics ?? []) as AnnotatableGaps) as ReportedGap[];
  const diagnosedSites = new Set(gaps.map(gap => gap.site).filter(Boolean));
  const isListed = report.evaluation === 'listed';
  const unloadedSet = new Set<string>(!verbose && !isListed && Array.isArray(report.unloadedFiles) ? report.unloadedFiles : []);
  const unloadedCounts = new Map<string, number>();
  if (!onlyGaps || isListed) {
    for (const mutant of mutants) {
      const isBaselineSuppressed = Boolean(mutant[baselineSuppressedSymbol]);
      if (!verbose && !isListed && (mutant.status === 'killed' || isBaselineSuppressed)) continue;
      if (mutant.status === 'unreached' && mutant.location?.file && unloadedSet.has(mutant.location.file)) {
        unloadedCounts.set(mutant.location.file, (unloadedCounts.get(mutant.location.file) ?? 0) + 1);
        continue;
      }
      const hasRicherGap = diagnosedSites.has(mutant.id) ||
        diagnosedSites.has(mutant.site) ||
        Boolean(mutant.sharedWith && diagnosedSites.has(mutant.sharedWith)) ||
        Boolean(mutant.coveredBy);
      if (!verbose && !isListed && mutant.status === 'survived' && hasRicherGap) continue;
      const shownStatus = isBaselineSuppressed ? 'suppressed' : mutant.status;
      const detail = mutant.status === 'error' ? runnerFailureReason(mutant) : mutant.statusReason;
      const reason = detail && ['timeout', 'error', 'unstable', 'ignored', 'load_error', 'unsupported', 'unevaluated'].includes(mutant.status!)
        ? `  (${firstLine(detail)})`
        : '';
      const coveredNote = verbose && mutant.coveredBy
        ? `  (covered by ${printable(mutant.coveredBy.rule)})`
        : '';
      const priorNote = (verbose && mutant.status === 'killed' && mutant.evidence === 'prior-report') ||
        (isListed && mutant.priorKilled)
        ? '  (prior report)'
        : '';
      const reachedHint = !isListed && !isBaselineSuppressed && mutant.status === 'survived' && !hasRicherGap
        ? formatReachedHint(mutant.reachedTests)
        : '';
      lines.push(`${at(mutant.location)}  ${shownStatus}  ${describeEdit(mutant)}${reason}${coveredNote}${priorNote}${reachedHint}`);
    }
  }
  const renderedGaps = dedupeRenderedGaps(gaps);
  if (renderedGaps.length) {
    if (lines.length) lines.push('');
    lines.push('Test gaps:');
    for (const group of groupGapsByLocation(renderedGaps)) {
      if (group.gaps.length > 1) {
        lines.push(`${group.loc} (${group.gaps.length} gaps):`);
        for (const gap of group.gaps) lines.push(...describeGap(gap, { grouped: true }));
      } else {
        lines.push(...describeGap(group.gaps[0]));
      }
    }
  }
  if (unloadedCounts.size > 0) {
    if (lines.length) lines.push('');
    const parts = [...unloadedCounts].map(([file, count]) => `${printable(file)} (${plural(count, 'unreached edit')}; consider --exclude)`);
    lines.push(`Unloaded by tests: ${parts.join(', ')}`);
  }
  const { fileRows, more } = !isListed ? buildFileSummaryRows(mutants, renderedGaps, report) : { fileRows: [], more: '' };
  if (fileRows.length >= 2) {
    if (lines.length) lines.push('');
    lines.push('Files:');
    const maxFileLen = Math.max(...fileRows.map(r => r.file.length));
    for (const r of fileRows) {
      const parts = [`${r.killed} killed`];
      if (r.priorKilled > 0) parts.push(`${r.priorKilled} prior`);
      if (r.gaps > 0) parts.push(`${r.gaps} ${r.gaps === 1 ? 'gap' : 'gaps'}`);
      if (r.timeout > 0) parts.push(`${r.timeout} timeout`);
      if (r.unreached > 0) parts.push(`${r.unreached} unreached`);
      if (r.unevaluated > 0) parts.push(`${r.unevaluated} unevaluated`);
      if (r.other > 0) parts.push(`${r.other} other`);
      lines.push(`  ${r.file.padEnd(maxFileLen)}  ${r.edits} edits (${parts.join(', ')})`);
    }
    if (more) lines.push(more);
  }
  const functionRows = !isListed && Array.isArray(report.functionSummary) ? report.functionSummary as FunctionSummaryRow[] : [];
  const note = omissionNote(functionRows);
  if (lines.length && (functionRows.length || note)) lines.push('');
  if (functionRows.length) {
    lines.push(functionRows.some(row => row.timeout > 0) ? 'Functions (survivors, gaps, unreached, timeouts):' : 'Functions (survivors, gaps, unreached):');
    for (const row of functionRows) {
      lines.push(`  ${printable(row.file)}:${row.line} ${printable(row.function)}  ` +
        `${row.survived} survived, ${plural(row.gaps, 'gap')}, ${row.unreached} unreached${row.timeout > 0 ? `, ${plural(row.timeout, 'timeout')}` : ''} (${plural(row.edits, 'edit')})`);
    }
  }
  if (note) lines.push(note);
  if (lines.length) lines.push('');
  if (report.evaluation === 'no_sites') {
    if (report.profile === 'witnesses') {
      const ws = report.witnessSearch;
      const scanned = report.extraction?.length ?? 0;
      const detail = ws && ws.candidates > 0
        ? `(${ws.candidates} candidate(s) found, ${ws.matched ?? 0} matched direct expect(fn(...)).toBe(...) seed tests)`
        : `(scanned ${plural(scanned, 'file')}; --witnesses targets single-expression typed value/key/index/sort functions, paired DataView/batch-store contracts, or --spec witnessPlans)`;
      lines.push(`No witness-eligible edit sites in the selected scope ${detail}. For general test gaps, run default \`targeted-mutation analyze\` with \`--suggest-assertions\`.`);
      return lines.join('\n');
    }
    if (report.noSitesReason === 'no-changed-lines') {
      lines.push('No edit sites in the selected scope (no changed lines matched --since).');
    } else if (report.noSitesReason === 'no-editable-expressions-in-changed-lines') {
      lines.push(noEditableLines(report.mutators));
    } else if (report.noSitesReason === 'no-source-files') {
      lines.push('No edit sites in the selected scope (no JavaScript/TypeScript source files matched).');
    } else if (Number.isInteger(report.scannedFiles) && report.scannedFiles! > 0) {
      lines.push(`No edit sites in the selected scope (scanned ${plural(report.scannedFiles!, 'file')}).`);
    } else {
      lines.push('No edit sites in the selected scope.');
    }
    if (suggestFull(report)) lines.push('Try --mutators full to include more expression types.');
    if (report.noSitesHint) lines.push(flattenLines(report.noSitesHint).replaceAll('\t', ' '));
    return lines.join('\n');
  }
  const tally = formatTally(mutants);
  const size = baselineTestCount(report);
  const baselineLabel = report.baseline?.status === 'skipped'
    ? `, baseline skipped (${printable(report.baseline.reason ?? 'cached')})`
    : size === undefined ? '' : `, ${plural(size, 'baseline test')}`;
  const ckptApplied = report.checkpoint?.applied ?? (report.checkpoint?.resumed ? report.checkpoint.reused : 0);
  const ckptNote = ckptApplied! > 0 ? `, reused ${ckptApplied} from checkpoint` : '';
  const { otherSurvivors, covered } = survivorCounts(report, gaps);
  const likelyEqCount = renderedGaps.filter(isLikelyEquivalentDiagnostic).length;
  const eqNote = likelyEqCount > 0 ? ` (${likelyEqCount} likely-equivalent)` : '';
  const coveredNote = covered > 0 ? ` (+${covered} covered by another gap)` : '';
  const gapSummary = otherSurvivors > 0
    ? `${plural(renderedGaps.length, 'targeted gap')}${eqNote} (${plural(otherSurvivors, 'other survivor')})`
    : `${plural(renderedGaps.length, 'test gap')}${eqNote}`;
  const verified = report.trials?.verified;
  if (verified && verified.sampled > 0) {
    const mismatchCount = verified.mismatches?.length ?? 0;
    lines.push(`Verified ${plural(verified.sampled, 'session trial')} in isolated runs (${plural(mismatchCount, 'mismatch', 'mismatches')}).`);
  }
  if (!isListed) {
    for (const note of [describeSessionFallback(report), describeWarmServerSurvivors(mutants), describeTimeoutDominance(report)]) if (note) lines.push(note);
  }
  const fallbackBreakdown = describeIsolatedFallback(report.trials);
  if (fallbackBreakdown) {
    lines.push(fallbackBreakdown);
    for (const item of (report.trials?.isolatedReasons ?? []).slice(0, 5)) {
      if (!item.file || !item.reason || !item.count) continue;
      const detailNote = item.detail ? ` (${oneLine(item.detail)})` : '';
      lines.push(`  ${oneLine(item.file)}: ${oneLine(item.reason)}${detailNote} x${item.count}`);
    }
  }
  const stops = report.trials?.workerStops ?? [];
  if (stops.length > 0) {
    const mutantLocById = new Map<string, string>();
    for (const m of mutants) {
      const mid = m.id ?? m.site;
      if (mid && m.location?.file && m.location?.line) {
        mutantLocById.set(mid, `${printable(m.location.file)}:${m.location.line}`);
      }
    }
    lines.push('Worker stops:');
    const limit = verbose ? stops.length : 3;
    const shown = stops.slice(0, limit);
    for (const stop of shown) {
      const where = stop.test
        ? `${printable(stop.file)} > ${printable(stop.test)}`
        : stop.tests?.length
          ? `${printable(stop.file)} (${stop.tests.map(printable).join('; ')}${(stop.testCount ?? stop.tests.length) > stop.tests.length ? `, +${stop.testCount! - stop.tests.length} more` : ''})`
          : printable(stop.file);
      const hitsNote = stop.expectedHits !== undefined && stop.actualHits !== undefined
        ? ` [hits: ${stop.expectedHits} -> ${stop.actualHits}]`
        : '';
      const mutantNote = stop.mutants?.length
        ? ` (after: ${stop.mutants.slice(0, 3).map(mid => {
          const loc = mutantLocById.get(mid);
          return loc ? `${printable(mid)} (${loc})` : printable(mid);
        }).join(', ')}${stop.mutants.length > 3 ? `, +${stop.mutants.length - 3} more` : ''})`
        : '';
      const errorNote = stop.error ? ` — ${oneLine(stop.error)}` : '';
      lines.push(`  ${printable(stop.detail)} x${stop.count}: ${where}${hitsNote}${mutantNote}${errorNote}`);
    }
    if (stops.length > shown.length) {
      lines.push(`  ... +${stops.length - shown.length} more worker stop location(s) (pass --verbose to list all ${stops.length})`);
    }
  }
  if (isListed && mutants.some(m => m.priorKilled)) {
    const priorCount = mutants.filter(m => m.priorKilled).length;
    const remainingCount = mutants.filter(m => !m.priorKilled && m.status !== 'ignored').length;
    lines.push(`Prior report: ${priorCount} already killed (skipped), ${remainingCount} remaining candidate(s) to evaluate.`);
  }
  const hasDynamicSeedNote = isListed && (
    report.dynamicEditsPossible === true ||
    mutants.some(m => (m.rule ?? m.mutatorName) === 'comparison-boundary/v1' || m.operatorSwap)
  );
  if (hasDynamicSeedNote) {
    lines.push('Note: integer threshold and margin edits synthesized from runtime observations are added during analysis.');
  }
  if (!isListed && allTargetsUnloaded(report)) {
    lines.push(`Note: ${unloadedAdvice(report.runner)}`);
  } else if (report.runner === 'playwright' && !isListed && report.sourceApplication === 'unconfirmed') {
    lines.push(`Warning: ${UNCONFIRMED_SOURCE_NOTE}`);
  } else if (report.runner === 'playwright' && !isListed && mutants.length > 0 && mutants.every(m => m.status === 'unreached')) {
    lines.push("Note: no test reached any selected edit. If your app runs behind an external daemon or serves a prebuilt UI bundle, ensure Playwright's webServer serves or rebuilds the copied sources.");
  } else if (!isListed && mutants.length > 0 && mutants.every(m => m.status === 'unreached')) {
    lines.push(`Note: no test reached any of the ${plural(mutants.length, 'selected edit')}; the selected tests never run this code. ` +
      `Select tests that do (${report.runner === 'node' ? '--test' : '--config, --test'}), or evaluate them in a second run with --skip-killed-from.`);
  }
  if (report.evaluation === 'incomplete' && hasUnevaluatedSurvivor(mutants)) lines.push('Evaluation incomplete: ' + survivorReason);
  if (report.evaluation === 'incomplete' && !report.interrupted && onlyUnstableVerdicts(mutants)) {
    const unstable = mutants.filter(m => m.evidence !== 'prior-report' && m.status === 'unstable');
    const count = unstable.length;
    const example = unstable.find(m => typeof m.statusReason === 'string' && m.statusReason.startsWith(inventoryPrefix))?.statusReason;
    lines.push(`Evaluation incomplete: ${count} ${count === 1 ? 'edit was' : 'edits were'} unstable and no edit in this run reached a stable verdict. ${example ? firstLine(example) : 'Test names may change between runs.'}`);
  }
  const instrumentedFailure = formatInstrumentedFailure(report.instrumented);
  if (instrumentedFailure) {
    lines.push(instrumentedFailure);
  }
  if (report.instrumented?.hint) {
    lines.push(`Note: ${instrumentedLine(report.instrumented.hint)}`);
  }
  if (!isListed && report.capabilities && report.capabilities.operandRecording === false) {
    const missing = report.capabilities.reachability === false
      ? 'threshold/margin synthesis and reachability classification unavailable'
      : 'threshold/margin synthesis unavailable';
    lines.push(`Note: --runner ${printable(report.runner ?? 'node')} ran without operand recording (${missing}).`);
  }
  if (report.interrupted) {
    const uneval = report.unevaluatedCount ?? mutants.filter(m => m.status === 'unevaluated').length;
    const evaluated = Math.max(0, mutants.length - uneval);
    lines.push(`Interrupted: evaluated ${evaluated}/${mutants.length} mutant(s) (${uneval} unevaluated).`);
  }
  if (report.sessionFailure?.reason) {
    const activeNote = report.sessionFailure.activeMutants?.length
      ? ` (while evaluating: ${report.sessionFailure.activeMutants.slice(0, 3).map(m =>
        m.file && m.line ? `${printable(m.file)}:${m.line} [${printable(m.id)}]` : printable(m.id)).join(', ')}` +
        `${report.sessionFailure.activeMutants.length > 3 ? `, +${report.sessionFailure.activeMutants.length - 3} more` : ''})`
      : '';
    lines.push(`Session failure: ${firstLine(report.sessionFailure.reason)}${activeNote}`);
  }
  if (!report.interrupted && report.weakened && report.weakened.unchecked > 0) {
    const limit = report.weakened.limit ?? report.weakened.checked;
    lines.push(`Warning: Weakened-test check (--since) checked ${report.weakened.checked} of ${report.weakened.totalSurvivors} surviving mutant(s); ${report.weakened.unchecked} unchecked (limit ${limit}).`);
  }
  const editUnit = hasDynamicSeedNote ? 'static seed edit' : 'edit';
  lines.push(`${report.runner}${baselineLabel}: ` +
    `${plural(mutants.length, editUnit)} (${tally}), ${gapSummary}${coveredNote}` +
    ckptNote +
    (report.suppressed?.baseline ? `, ${report.suppressed.baseline} suppressed by baseline` : '') +
    (report.shard ? `, shard ${report.shard.index}/${report.shard.total}` : '') +
    (report.evaluation === 'evaluated' ? '' : `, evaluation ${report.evaluation}`));
  return lines.join('\n');
}

const UNCONFIRMED_SOURCE_NOTE = 'no runtime switch observations were recorded and source-rewrite edits may not have reached the app. ' +
  "If your app runs behind an external daemon or serves a prebuilt UI bundle, ensure Playwright's webServer serves or rebuilds the copied sources.";

const SESSION_FALLBACK_REASONS: Record<string, string> = {
  'comparison-without-runtime-switch': 'a selected comparison could not be instrumented with a runtime switch',
  'missing-test-records': 'some tests left no coverage record',
  'no-runtime-switch-observations': 'no test ran any instrumented code',
  'server-process-inspection-unavailable': 'the webServer process tree could not be inspected for non-Node runtimes',
  'non-node-server-runtime': 'the webServer uses a non-Node runtime that may ignore mutation switches',
  'non-cooperating-server-with-unloaded-files': 'the webServer gives no coverage and the browser did not load every selected file',
  'playwright-runner-api-unavailable': 'this Playwright version does not offer the runner API the session needs',
  'repeat-each-configured': 'repeatEach is configured',
};

// The three notes below are what a reader needs to tell a confirmed result from one that is not. Text and Markdown
// (pull request comments) share them.
function describeSessionFallback(report: RenderableReport): string | null {
  if (!report.sessionFallbackReason) return null;
  const reason = printable(report.sessionFallbackReason);
  const detail = Object.hasOwn(SESSION_FALLBACK_REASONS, reason) ? `${SESSION_FALLBACK_REASONS[reason]} (${reason})` : reason;
  return `Session fallback: ${detail}. Each edit ran as a source rewrite with the whole selected suite.`;
}

function describeWarmServerSurvivors(mutants: ReportedMutant[]): string | null {
  const count = mutants.filter(mutant => mutant.status === 'survived' && mutant.warmServer === true).length;
  if (!count) return null;
  return `${plural(count, 'survivor was', 'survivors were')} decided on a warm webServer; a server-side cache can hide an edit there. Confirm with --verify-trials ${count} or --isolated-trials.`;
}

function describeTimeoutDominance(report: RenderableReport): string | null {
  const mutants = report.mutants ?? [];
  const timedOut = mutants.filter(m => m.status === 'timeout');
  if (timedOut.length < 2) return null;
  const timeoutMs = timedOut.reduce((sum, m) => sum + (typeof m.durationMs === 'number' && Number.isFinite(m.durationMs) && m.durationMs > 0 ? m.durationMs : 0), 0);
  if (timeoutMs <= 0) return null;
  const sumDurationMs = mutants.reduce((sum, m) => sum + (typeof m.durationMs === 'number' && Number.isFinite(m.durationMs) && m.durationMs > 0 ? m.durationMs : 0), 0);
  if (sumDurationMs <= 0 || timeoutMs < sumDurationMs * 0.5) return null;
  const sharePct = Math.min(100, Math.round((timeoutMs / sumDurationMs) * 100));
  const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
  const omitConcurrency = report.runner === 'playwright' || report.runner === 'e2e' ||
    (Boolean(report.audit) && report.runner === 'vitest');
  const concurrencyHint = omitConcurrency
    ? 'a lower --timeout <seconds>'
    : 'a lower --timeout <seconds> or higher --concurrency <N>';
  return `Note: ${plural(timedOut.length, 'timed-out edit')} accounted for ${sharePct}% (~${timeoutSec}s) of trial time. Consider ${concurrencyHint} to reduce total runtime.`;
}

const fallbackExplanations = new Map([
  ['own-process', 'tests need their own process'],
  ['changes-globals', 'tests modify global state'],
  ['late-error', 'uncaughtException/unhandledRejection after a test finished'],
  ['open-handles', 'active timers or handles left open'],
  ['writes-files', 'modified workspace files'],
  ['child-process', 'spawned a subprocess or worker'],
  ['port', 'bound a network socket'],
  ['vm-context', 'created a separate VM context'],
]);

function describeIsolatedFallback(trials: ReportedTrials | undefined): string | null {
  const byCount = (counts?: Record<string, number>): Array<[string, number]> =>
    counts ? Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])) : [];
  const reasons = byCount(trials?.fallbackReasons);
  if (!trials?.isolated || !reasons.length) return null;
  const stops = byCount(trials.workerStopReasons).map(([detail, count]) => `${plural(count, 'edit')} after ${oneLine(detail)}`).join(', ');
  const breakdown = reasons
    .map(([reason, count]) => {
      const detail = reason === 'worker-stopped' ? stops : fallbackExplanations.get(reason);
      return `${count} ${oneLine(reason)}${detail ? ` (${detail})` : ''}`;
    })
    .join(', ');
  const hint = trials.inWorker === 0 && reasons.some(([reason]) =>
    (reason !== 'own-process' && fallbackExplanations.has(reason)) || ['cannot-run-again', 'control-differs', 'worker-stopped', 'server-restart-limit'].includes(reason))
    ? ' Use --isolated-trials to skip warm attempts.' : '';
  return `Isolated fallback (${plural(trials.isolated, 'edit')}): ${breakdown}.${hint}`;
}

const markdownCodeCell = (value: unknown): string => printable(value).replaceAll('|', '\\|').replaceAll('`', "'");

function appendMarkdownFiles(lines: string[], report: RenderableReport, mutants: ReportedMutant[], renderedGaps: ReportedGap[]) {
  const { fileRows, more } = buildFileSummaryRows(mutants, renderedGaps, report);
  if (fileRows.length > 0) {
    const showTimeoutCol = fileRows.some(r => r.timeout > 0);
    if (showTimeoutCol) {
      lines.push('', '| File | Edits | Killed | Gaps | Timeout | Unreached |', '|---|---:|---:|---:|---:|---:|');
    } else {
      lines.push('', '| File | Edits | Killed | Gaps | Unreached |', '|---|---:|---:|---:|---:|');
    }
    for (const r of fileRows) {
      const killedCell = r.priorKilled > 0 ? `${r.killed} (+${r.priorKilled} prior)` : `${r.killed}`;
      const fileCell = markdownCodeCell(r.file);
      if (showTimeoutCol) {
        lines.push(`| \`${fileCell}\` | ${r.edits} | ${killedCell} | ${r.gaps} | ${r.timeout} | ${r.unreached} |`);
      } else {
        lines.push(`| \`${fileCell}\` | ${r.edits} | ${killedCell} | ${r.gaps} | ${r.unreached} |`);
      }
    }
  }
  if (more) lines.push('', more);
}

export function renderMarkdown(report: RenderableReport, { summaryOnly = false }: { summaryOnly?: boolean } = {}): string {
  const lines = ['# targeted-mutation'];
  if (report.assertionSuggestions?.suggested === 0) lines.push('', report.assertionSuggestions.summary);
  const skipped = (report.extraction ?? []).filter(file => file.path === 'diagnostic');
  if (skipped.length > 0) {
    lines.push('', '## Skipped files');
    for (const file of skipped) {
      lines.push(`- \`${printable(file.file)}\`: ${printable(file.reason ?? 'not analyzed')}`);
      for (const diagnostic of (file.diagnostics ?? []) as Array<{ message?: unknown }>) {
        lines.push(`  - ${firstLine(diagnostic.message)}`);
      }
    }
  }
  if (report.evaluation === 'baseline_error') {
    lines.push('', 'Baseline failed:', '', '```text', ...describeBaseline(report.baseline, report.runner), '```');
    return lines.join('\n');
  }
  if (report.evaluation === 'no_sites') {
    if (report.noSitesReason === 'no-changed-lines') {
      lines.push('', 'No edit sites in the selected scope (no changed lines matched --since).');
    } else if (report.noSitesReason === 'no-editable-expressions-in-changed-lines') {
      lines.push('', noEditableLines(report.mutators));
    } else if (report.noSitesReason === 'no-source-files') {
      lines.push('', 'No edit sites in the selected scope (no JavaScript/TypeScript source files matched).');
    } else if (Number.isInteger(report.scannedFiles) && report.scannedFiles! > 0) {
      lines.push('', `No edit sites in the selected scope (scanned ${plural(report.scannedFiles!, 'file')}).`);
    } else {
      lines.push('', 'No edit sites in the selected scope.');
    }
    appendMarkdownFiles(lines, report, [], []);
    if (suggestFull(report)) lines.push('', 'Try --mutators full to include more expression types.');
    if (report.noSitesHint) lines.push('', flattenLines(report.noSitesHint).replaceAll('\t', ' '));
    return lines.join('\n');
  }
  const mutants = report.mutants ?? [];
  const renderedGaps = dedupeRenderedGaps(annotateFindingIds((report.diagnostics ?? []) as AnnotatableGaps) as ReportedGap[]);
  const size = baselineTestCount(report);
  const mdBaselineLabel = report.baseline?.status === 'skipped'
    ? `, baseline skipped (${printable(report.baseline.reason ?? 'cached')})`
    : size !== undefined ? `, ${plural(size, 'baseline test')}` : '';
  const mdCkptApplied = report.checkpoint?.applied ?? (report.checkpoint?.resumed ? report.checkpoint.reused : 0);
  const mdCkptNote = mdCkptApplied! > 0 ? `, reused ${mdCkptApplied} from checkpoint` : '';
  const mdLikelyEqCount = renderedGaps.filter(isLikelyEquivalentDiagnostic).length;
  const mdEqNote = mdLikelyEqCount > 0 ? ` (${mdLikelyEqCount} likely-equivalent)` : '';
  const tally = formatTally(mutants);
  const suppressedNote = report.suppressed?.baseline! > 0 ? `, ${report.suppressed!.baseline} suppressed by baseline` : '';
  const evalNote = report.evaluation === 'incomplete' ? ', evaluation incomplete' : '';
  lines.push('', `${printable(report.runner ?? 'runner')}${mdBaselineLabel}: ${plural(mutants.length, 'edit')} (${tally}), ${plural(renderedGaps.length, 'test gap')}${mdEqNote}${mdCkptNote}${suppressedNote}${evalNote}.`);
  if (report.evaluation !== 'listed') {
    if (allTargetsUnloaded(report)) lines.push('', `> **Warning:** ${unloadedAdvice(report.runner)}`);
    else if (report.runner === 'playwright' && report.sourceApplication === 'unconfirmed') {
      lines.push('', `> **Warning:** ${UNCONFIRMED_SOURCE_NOTE[0].toUpperCase()}${UNCONFIRMED_SOURCE_NOTE.slice(1)}`);
    }
    const warmServer = describeWarmServerSurvivors(mutants);
    if (warmServer) lines.push('', `> **Warning:** ${warmServer}`);
    for (const note of [describeSessionFallback(report), describeIsolatedFallback(report.trials), describeTimeoutDominance(report)?.replace(/^Note:\s*/, '') ?? null]) {
      if (note) lines.push('', `> **Note:** ${note}`);
    }
  }
  if (report.interrupted) {
    const uneval = report.unevaluatedCount ?? mutants.filter(m => m.status === 'unevaluated').length;
    lines.push('', `> **Warning:** Run interrupted by \`${printable(report.interruptedSignal ?? 'signal')}\` (${uneval} unevaluated).`);
  }
  if (report.sessionFailure?.reason) {
    lines.push('', `> **Session failure:** ${firstLine(report.sessionFailure.reason)}`);
  }
  const mdInstrumentedFailure = formatInstrumentedFailure(report.instrumented);
  if (mdInstrumentedFailure) {
    lines.push('', `> **Warning:** ${instrumentedMarkdown(mdInstrumentedFailure)}`);
  }
  if (report.instrumented?.hint) {
    lines.push('', `> **Note:** ${instrumentedMarkdown(instrumentedLine(report.instrumented.hint))}`);
  }
  if (!report.interrupted && report.weakened && report.weakened.unchecked > 0) {
    const limit = report.weakened.limit ?? report.weakened.checked;
    lines.push('', `> **Warning:** Weakened-test check (\`--since\`) checked ${report.weakened.checked} of ${report.weakened.totalSurvivors} surviving mutant(s); ${report.weakened.unchecked} unchecked (limit ${limit}).`);
  }
  if (report.evaluation !== 'listed' && report.capabilities && report.capabilities.operandRecording === false) {
    const missing = report.capabilities.reachability === false
      ? 'threshold/margin synthesis and reachability classification unavailable'
      : 'threshold/margin synthesis unavailable';
    lines.push('', `> **Note:** \`--runner ${printable(report.runner ?? 'node')}\` ran without operand recording (${missing}).`);
  }

  if (report.evaluation === 'listed' && mutants.length > 0) {
    lines.push('', '## Listed edits');
    for (const mutant of mutants) {
      lines.push(`- \`${at(mutant.location)}\` (${printable(mutant.status)}): \`${describeEdit(mutant)}\``);
    }
  }

  appendMarkdownFiles(lines, report, mutants, renderedGaps);
  const functionRows = report.evaluation !== 'listed' && Array.isArray(report.functionSummary) ? report.functionSummary as FunctionSummaryRow[] : [];
  if (functionRows.length > 0) {
    const cell = (value: unknown): string => printable(value).replaceAll('|', '\\|').replaceAll('`', "'");
    const showTimeout = functionRows.some(row => row.timeout > 0);
    lines.push('', `| Function | Survived | Gaps | Unreached |${showTimeout ? ' Timeouts |' : ''} Edits |`, `|---|---:|---:|---:|---:|${showTimeout ? '---:|' : ''}`);
    for (const row of functionRows) {
      lines.push(`| \`${cell(row.file)}:${row.line}\` \`${cell(row.function)}\` | ${row.survived} | ${row.gaps} | ${row.unreached} |${showTimeout ? ` ${row.timeout ?? 0} |` : ''} ${row.edits} |`);
    }
  }
  if (omissionNote(functionRows)) lines.push('', omissionNote(functionRows));
  if (renderedGaps.length > 0) {
    if (summaryOnly) {
      lines.push('', '<details>', `<summary>Test gaps (${renderedGaps.length})</summary>`);
    } else {
      lines.push('', '## Test gaps');
    }
    for (const group of groupGapsByLocation(renderedGaps)) {
      lines.push('', `### \`${group.loc}\``);
      for (const gap of group.gaps) {
        const detailLines = describeGap(gap, { grouped: group.gaps.length > 1 });
        lines.push(`- **${detailLines[0].trim()}**`);
        for (const extra of detailLines.slice(1)) {
          lines.push(`  - ${extra.trim()}`);
        }
      }
    }
    if (summaryOnly) {
      lines.push('', '</details>');
    }
  }
  return lines.join('\n');
}
