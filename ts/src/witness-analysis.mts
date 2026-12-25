import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { DiagnosticRecord, ExtractionRecord, MutantRecord, SourceLocation, TestCaseResult, TrialRunResult } from './types.mjs';
import type ts from 'typescript';
import { verdict } from './analysis.mjs';
import { matchTmtIgnoreDetail, tmtIgnoreDirectives, tmtIgnoreLineSymbol } from './baseline.mjs';
import { selectScope } from './scope.mjs';
import { failedTests } from './vitest-reporter.mjs';
import { availableParallelism } from 'node:os';
import { inParallel } from './in-parallel.mjs';
import { applyAfterFailedTrialTotals, recordAfterFailedTrialResult, runAfterFailedTrialHookAsync } from './standard-plan.mjs';
import { canonicalPath, checkRunnerBeforeCopy, hookEnvironment, inside, runVitestAsync, withCopy } from './vitest.mjs';
import { parseSource, discoverWitnessRules } from './witness-rules.mjs';
import { fixtureCalls, witnessProposals } from './witness-fixtures.mjs';
import { prepareContracts, evaluateContracts, unevaluatedContract } from './witness-contracts.mjs';
import { parseSortConstraints } from './witness-order.mjs';
import { discoverySources, discoverContracts } from './witness-discovery.mjs';

interface TextEdit {
  file: string;
  start: number;
  end: number;
  original: string;
  replacement: string;
}

interface AppendSnippet {
  file: string;
  source: string;
}

interface WitnessAssertionError {
  message?: string;
  actual?: unknown;
  expected?: unknown;
}

interface WitnessTestResult extends TestCaseResult {
  project?: unknown;
  retry?: unknown;
  repeats?: unknown;
  failures: unknown[];
  assertions?: WitnessAssertionError[];
}

interface WitnessRunResult extends TrialRunResult {
  tests?: WitnessTestResult[];
  files?: string[];
  fileErrors?: unknown[];
  output?: string;
  copyEnv?: Record<string, string | undefined>;
}

interface WitnessOptions {
  signal?: AbortSignal;
  config?: string;
  test?: string[];
  testSpecs?: Array<string | { project?: string; file: string }>;
  testProjects?: string[];
  timeout?: number;
  concurrency?: number;
  spec?: string;
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  exclude?: string[];
  'after-failed-trial'?: string;
  'audit-ignores'?: boolean;
  [key: string]: unknown;
}

interface WitnessIgnoreInfo {
  reason?: string;
  key?: unknown;
}

interface WitnessRuleNode {
  node: ts.Node;
  rule: string;
  replacement: string;
  name?: string;
  constraints?: unknown[];
  outcome?: (args: unknown[], expected: unknown) => unknown;
}

interface WitnessCandidate extends WitnessRuleNode {
  id: string;
  edit: TextEdit;
  location: SourceLocation;
  ignored?: WitnessIgnoreInfo;
}

interface WitnessFixture {
  file: string;
  name: string;
  expectEnd: number;
  module: string;
  suffix: string;
  bindingName: string;
  args: Array<{ value: unknown }>;
  expected: unknown;
  projection?: unknown;
}

interface WitnessProposal {
  fixture: WitnessFixture;
  rewrite?: Omit<TextEdit, 'file'>;
  original: unknown;
  mutant: unknown;
  arguments: unknown[];
}

interface PreparedWitness {
  candidate: WitnessCandidate;
  fixtures: WitnessFixture[];
  proposals: WitnessProposal[];
}

interface WitnessSearchSummary {
  candidates: number;
  matched: number;
  unmatched: number | null;
  evaluated: number;
  omitted: number;
}

interface DiscoveryEndpoint {
  kind: string;
  [key: string]: unknown;
}

interface DiscoverySourceEntry {
  stores: unknown[];
  endpoints: DiscoveryEndpoint[];
  [key: string]: unknown;
}

interface ContractEdit {
  file: string;
  line: number;
  original: string;
  replacement: string;
}

interface ContractPlan {
  testFile: string;
  seedTest: string;
  edits: ContractEdit[];
  [key: string]: unknown;
}

interface WitnessReport {
  schemaVersion: number;
  runner: string;
  profile: string;
  extraction: ExtractionRecord[];
  witnessSearch: WitnessSearchSummary;
  mutants: MutantRecord[];
  diagnostics: DiagnosticRecord[];
  evaluation: string;
  selection?: Record<string, unknown>;
  baseline?: Record<string, unknown>;
  [key: string]: unknown;
}

type WitnessAttemptFn = (edits?: TextEdit[], append?: AppendSnippet) => Promise<WitnessRunResult>;

const candidateLimit = 32;
const proposalLimit = 4;
const distinct = (rows: WitnessTestResult[], name: string, file: string): WitnessTestResult[] =>
  rows.filter(test => test.name === name && test.file === file);
const key = (test: WitnessTestResult): string => JSON.stringify([test.project, test.file, test.id, test.name]);

export function applyTextEdits(source: string, edits: TextEdit[]): string {
  let last = source.length;
  for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
    if (edit.start < 0 || edit.end < edit.start || edit.end > last || source.slice(edit.start, edit.end) !== edit.original) {
      throw new Error('A witness source edit no longer matches its snapshot');
    }
    source = source.slice(0, edit.start) + edit.replacement + source.slice(edit.end);
    last = edit.start;
  }
  return source;
}

// One run of the suite in its own copy of the project. Copies are independent, so attempts can run side by side.
// After an abort an attempt neither copies the project nor starts Vitest.
export function runAttempt(root: string, options: WitnessOptions, snapshots: Map<string, string>, edits: TextEdit[] = [], append?: AppendSnippet, capture: boolean = false): Promise<WitnessRunResult> {
  if (options.signal?.aborted) return Promise.resolve({ status: 'error', tests: [], output: 'aborted' });
  return attemptInCopy(root, options, snapshots, edits, append, capture).then(async ({ copyEnv, ...result }) => {
    // A run with an edit or a candidate test in place that did not pass may have left external state behind.
    if (options['after-failed-trial'] && (edits.length || append) && result.status !== 'passed') {
      const hookRes = await runAfterFailedTrialHookAsync(options['after-failed-trial'], {
        cwd: root, reason: result.status === 'failed' ? 'killed' : result.status, workspace: root, originalRoot: root,
        env: copyEnv, timeoutMs: (options.timeout ?? 60) * 1000, signal: options.signal,
      });
      recordAfterFailedTrialResult(options, hookRes);
    }
    return result;
  });
}

function attemptInCopy(root: string, options: WitnessOptions, snapshots: Map<string, string>, edits: TextEdit[], append?: AppendSnippet, capture?: boolean): Promise<WitnessRunResult> {
  checkRunnerBeforeCopy(root, 'vitest', options.config);
  return withCopy(root, async (workspace: string, temp: string) => {
    for (const [file, expected] of snapshots) {
      const current = readFileSync(inside(workspace, file));
      if (!isUtf8(current) || current.toString() !== expected) throw new Error(`Source changed during analysis: ${file}`);
    }
    for (const file of new Set([...edits.map(edit => edit.file), ...(append ? [append.file] : [])])) {
      const path = inside(workspace, file);
      const source = readFileSync(path, 'utf8');
      if (source !== snapshots.get(file)) throw new Error(`Source changed during analysis: ${file}`);
      writeFileSync(path, applyTextEdits(source, edits.filter(edit => edit.file === file)));
    }
    if (append) appendFileSync(inside(workspace, append.file), append.source);
    const result = await runVitestAsync(workspace, temp, { product: true, config: options.config, testFiles: options.test,
      concurrency: capture ? 1 : options.concurrency, testSpecs: options.testSpecs, testProjects: options.testProjects,
      ...(options.timeout ? { timeout: options.timeout * 1000 } : {}), ...(options.signal ? { signal: options.signal } : {}) });
    if (capture && result.status === 'passed') {
      for (const file of new Set<string>((result.tests ?? []).map((test: WitnessTestResult) => test.file).filter((file: unknown): file is string => typeof file === 'string'))) {
        const bytes = readFileSync(inside(workspace, file));
        if (isUtf8(bytes) && !snapshots.has(file)) snapshots.set(file, bytes.toString());
      }
    }
    // Attempts run side by side, so each names the variables of its own copy for the hook.
    return { ...result, copyEnv: hookEnvironment(temp) };
  }, { exclude: options['copy-exclude'], include: options['copy-include'] });
}

// Vitest prints assertion values with pretty-format, which writes -0 as "-0" where String(-0) is "0".
const printed = (value: unknown): string => Object.is(value, -0) ? '-0' : String(value);

const interruptedReason = (signal: AbortSignal): string => `Interrupted by signal (${signal.reason || 'SIGTERM'})`;

export function isExpectedFailure(run: WitnessRunResult, baseline: WitnessRunResult, target: WitnessTestResult, original: unknown, alternate: unknown, marker: string): boolean {
  if (verdict(run, baseline) !== 'killed') return false;
  const failed = (run.tests ?? []).filter(test => test.status === 'failed');
  if (failed.length !== 1 || key(failed[0]) !== key(target)) return false;
  const [error] = failed[0].assertions ?? [];
  return failed[0].failures.length === 1 && failed[0].assertions?.length === 1 &&
    error.message?.startsWith(marker + ':') === true &&
    (Object.is(error.actual, alternate) && Object.is(error.expected, original) ||
     error.actual === printed(alternate) && error.expected === printed(original));
}

async function verifyProposal(
  attempt: WitnessAttemptFn,
  baseline: WitnessRunResult,
  candidate: WitnessCandidate,
  proposal: WitnessProposal,
  snapshots: Map<string, string>,
): Promise<{ fixtureEdit?: TextEdit; verification: { status: string; original: string; rewrite: string } } | null> {
  const { fixture, rewrite, original, mutant } = proposal;
  const suffix = randomUUID().replaceAll('-', '');
  const marker = 'TMT witness ' + suffix;
  if (rewrite) {
    const target = distinct(baseline.tests ?? [], fixture.name, fixture.file)[0];
    const edit: TextEdit = { ...rewrite, file: fixture.file };
    const tagged: TextEdit = { file: fixture.file, start: fixture.expectEnd, end: fixture.expectEnd, original: '', replacement: ', ' + JSON.stringify(marker) };
    const originalRun = await attempt([edit, tagged]);
    if (verdict(originalRun, baseline) !== 'survived') return null;
    const changed = await attempt([candidate.edit, edit, tagged]);
    if (isExpectedFailure(changed, baseline, target, original, mutant, marker)) {
      const source = snapshots.get(edit.file) ?? '';
      const fixtureEdit: TextEdit = { ...edit, start: Buffer.byteLength(source.slice(0, edit.start)), end: Buffer.byteLength(source.slice(0, edit.end)) };
      return { fixtureEdit, verification: { status: 'confirmed', original: 'passed', rewrite: 'failed' } };
    }
    return null;
  }

  const name = marker;
  const expression = `__tmtCall_${suffix}(${proposal.arguments.map(value => JSON.stringify(value)).join(', ')})${fixture.suffix}`;
  const append: AppendSnippet = { file: fixture.file, source: `
import { expect as __tmtExpect_${suffix}, it as __tmtIt_${suffix} } from 'vitest';
import { ${candidate.name} as __tmtCall_${suffix} } from ${JSON.stringify(fixture.module)};
__tmtIt_${suffix}(${JSON.stringify(name)}, () => __tmtExpect_${suffix}(${expression}, ${JSON.stringify(marker)}).toBe(${JSON.stringify(original)}));
` };
  return await verifyAppend(attempt, baseline, [candidate.edit], append, marker, original, mutant)
    ? { verification: { status: 'confirmed', original: 'passed', rewrite: 'failed' } } : null;
}

async function verifyAppend(
  attempt: WitnessAttemptFn,
  baseline: WitnessRunResult,
  edits: TextEdit[],
  append: AppendSnippet,
  marker: string,
  original: unknown,
  mutant: unknown,
): Promise<boolean> {
  const originalRun = await attempt([], append);
  const runTests = originalRun.tests ?? [];
  if (originalRun.status !== 'passed' || runTests.length !== (baseline.tests ?? []).length + 1) return false;
  const [target, extra] = distinct(runTests, marker, append.file);
  if (!target || extra || target.status !== 'passed' ||
      verdict({ ...originalRun, tests: runTests.filter(test => test !== target) }, baseline) !== 'survived') return false;
  return isExpectedFailure(await attempt(edits, append), originalRun, target, original, mutant, marker);
}

// `runTrial` runs one copy of the suite; tests pass a wrapper around runAttempt.
export async function analyzeWitnesses(project: string, files: string[], options: WitnessOptions, runTrial: typeof runAttempt = runAttempt): Promise<WitnessReport> {
  const root = canonicalPath(project);
  const specification: unknown = options.spec ? JSON.parse(readFileSync(inside(root, options.spec), 'utf8')) : {};
  if (!specification || typeof specification !== 'object' || Array.isArray(specification)) throw new Error('Expected a witness specification object');
  const constraints = parseSortConstraints(specification).map(entry => {
    const file = resolve(root, entry.file);
    const path = relative(root, existsSync(file) ? inside(root, entry.file) : file);
    if (!path || isAbsolute(entry.file) || isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) {
      throw new Error(`Sort constraint must name a project-relative source file: ${entry.file}`);
    }
    return { ...entry, file: path };
  });
  const boundConstraints = new Set<unknown>();
  const snapshots = new Map<string, string>();
  const candidates: WitnessCandidate[] = [];
  const sources: DiscoverySourceEntry[] = [];
  const extraction: ExtractionRecord[] = [];
  const selectedFiles = selectScope(root, files, options);
  for (const { file, selected } of selectedFiles) {
    const input = readFileSync(inside(root, file));
    if (!isUtf8(input)) {
      extraction.push({ file, path: 'diagnostic', reason: 'invalid-utf8' });
      continue;
    }
    const source = input.toString();
    const tree = parseSource(file, source);
    snapshots.set(file, source);
    const rules: WitnessRuleNode[] = discoverWitnessRules(tree, constraints.filter(entry => entry.file === file));
    for (const rule of rules) for (const entry of rule.constraints ?? []) boundConstraints.add(entry);
    sources.push(discoverySources(tree, selected, file) as unknown as DiscoverySourceEntry);
    extraction.push({ file, path: (tree as ts.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length ? 'diagnostic' : 'typescript' });
    const directives = tmtIgnoreDirectives(source);
    for (const rule of rules) {
      const start = rule.node.getStart(tree);
      const end = rule.node.getEnd();
      const pos = tree.getLineAndCharacterOfPosition(start);
      const last = tree.getLineAndCharacterOfPosition(end - 1).line;
      if (Array.from({ length: last - pos.line + 1 }, (_, index) => pos.line + index + 1).some(line => !selected(line))) continue;
      const edit: TextEdit = { file, start, end, original: source.slice(start, end), replacement: rule.replacement };
      const location: SourceLocation = { file, line: pos.line + 1, column: pos.character + 1,
        start: Buffer.byteLength(source.slice(0, start)), end: Buffer.byteLength(source.slice(0, end)) };
      const id = createHash('sha256').update(JSON.stringify([file, source, start, rule.rule, rule.replacement])).digest('hex');
      const ignored = matchTmtIgnoreDetail(directives, pos.line, rule.rule, { column: location.column, offset: start });
      candidates.push({ ...rule, id, edit, location, ...(ignored ? { ignored } : {}) });
    }
  }
  const selectedPaths = new Set(selectedFiles.map(({ file }) => file));
  const unmatched = constraints.find(entry => selectedPaths.has(entry.file) && !boundConstraints.has(entry));
  if (unmatched) throw new Error(`Sort constraints do not match a supported export: ${unmatched.file} / ${unmatched.function}`);

  const witnessSearch: WitnessSearchSummary = { candidates: candidates.length, matched: 0, unmatched: candidates.length ? null : 0, evaluated: 0, omitted: 0 };
  const report: WitnessReport = { schemaVersion: 1, runner: 'vitest', profile: 'witnesses', extraction, witnessSearch,
    mutants: [], diagnostics: [], evaluation: 'no_sites' };
  if (options.config || options.test?.length || options['copy-exclude']?.length || options['copy-include']?.length || options.exclude?.length) {
    report.selection = {
      config: options.config,
      tests: options.test,
      copyExclude: options['copy-exclude'],
      ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
      ...(options.exclude?.length ? { exclude: options.exclude } : {}),
    };
  }
  const selection = new Map<string, (line: number) => boolean>(selectedFiles.map(({ file, selected }) => [file, selected]));
  const plans: ContractPlan[] = Object.hasOwn(specification, 'witnessPlans') ? prepareContracts(specification, selection, snapshots) : [];
  const discoveryPossible = sources.some(source => source.stores.length) ||
    ['encoder', 'decoder'].every(kind => sources.some(source => source.endpoints.some(endpoint => endpoint.kind === kind)));
  if ((!candidates.length && !plans.length && !discoveryPossible) || extraction.some(entry => entry.path === 'diagnostic')) return report;
  const baseline = await runTrial(root, options, snapshots, [], undefined, true);
  // Each candidate, and each contract after them, is tried in copies of its own, several at a time.
  // The report keeps the candidates' order whatever order they finish in.
  const concurrency = options.concurrency ?? Math.max(1, Math.min(8, availableParallelism() - 1));
  const attempt: WitnessAttemptFn = (edits, append) => runTrial(root, { ...options, concurrency }, snapshots, edits, append);
  // A baseline the signal stopped says nothing about the project: the run is interrupted, and every candidate and
  // explicit plan is left unevaluated.
  if (baseline.status !== 'passed' && options.signal?.aborted) {
    const statusReason = interruptedReason(options.signal);
    return { ...report, evaluation: 'incomplete', mutants: [
      ...candidates.map(({ id, location, rule, edit }) => ({ id, location, rule, edit: [location.start, location.end] as [number, number],
        original: edit.original, replacement: edit.replacement, status: 'unevaluated', statusReason })),
      ...plans.map(plan => ({ ...unevaluatedContract(plan, snapshots), statusReason })),
    ] };
  }
  if (baseline.status !== 'passed') {
    return { ...report, evaluation: 'baseline_error', baseline: {
      status: baseline.status,
      ...(baseline.files?.length ? { files: baseline.files } : {}),
      ...(baseline.fileErrors?.length ? { fileErrors: baseline.fileErrors } : {}),
      errors: baseline.errors, output: baseline.output, failedTests: failedTests(baseline),
    } };
  }
  const baselineTests = baseline.tests ?? [];
  report.baseline = { status: 'passed', tests: baselineTests.length };
  const testFiles = new Set<string>(baselineTests.map(test => test.file).filter((file): file is string => typeof file === 'string'));
  const fixtureSources = [...testFiles].flatMap(file => {
    const source = snapshots.get(file);
    if (source === undefined) return [];
    return [{ file, tree: parseSource(file, source) }];
  });
  const prepared: PreparedWitness[] = candidates.filter(candidate => !testFiles.has(candidate.location.file)).flatMap(candidate => {
    const fixtures: WitnessFixture[] = fixtureSources.flatMap(({ tree, file }) => fixtureCalls(tree, file, candidate, candidate.location.file, root))
      .filter((fixture: WitnessFixture) => {
        const keys = distinct(baselineTests, fixture.name, fixture.file);
        return keys.length === 1 && keys[0].status === 'passed' && !keys[0].retry && !keys[0].repeats;
      });
    if (fixtures.length) witnessSearch.matched++;
    const proposals: WitnessProposal[] = witnessProposals(candidate, fixtures as Parameters<typeof witnessProposals>[1]);
    return proposals.length ? [{ candidate, fixtures, proposals }] : [];
  });
  report.evaluation = 'evaluated';
  const auditIgnores = options['audit-ignores'] === true;
  const ignoredPrepared: PreparedWitness[] = [];
  const activePrepared: PreparedWitness[] = [];
  for (const item of prepared) {
    if (item.candidate.ignored && !auditIgnores) ignoredPrepared.push(item);
    else activePrepared.push(item);
  }
  witnessSearch.unmatched = candidates.length - witnessSearch.matched;
  witnessSearch.evaluated = Math.min(activePrepared.length, candidateLimit);
  witnessSearch.omitted = Math.max(0, activePrepared.length - candidateLimit);

  for (const { candidate } of ignoredPrepared) {
    const { id, location, rule, edit, ignored } = candidate;
    report.mutants.push({
      id, location, rule, edit: [location.start, location.end], original: edit.original,
      replacement: edit.replacement, status: 'ignored', evidence: 'ignored',
      statusReason: ignored?.reason, [tmtIgnoreLineSymbol]: ignored?.key,
    });
  }

  // Once the signal is aborted no further candidate starts; those left are reported as not evaluated.
  const skip = ({ candidate: { id, location, rule, edit } }: PreparedWitness): { mutant: MutantRecord; diagnostic?: DiagnosticRecord } => ({
    mutant: { id, location, rule, edit: [location.start, location.end],
      original: edit.original, replacement: edit.replacement, status: 'unevaluated', statusReason: options.signal ? interruptedReason(options.signal) : 'interrupted' },
  });
  const tried = await inParallel(activePrepared.slice(0, candidateLimit), concurrency, async (item: PreparedWitness): Promise<{ mutant: MutantRecord; diagnostic?: DiagnosticRecord }> => {
    const { candidate, fixtures, proposals } = item;
    const { id, location, rule, edit, ignored } = candidate;
    // Any trial of the candidate the signal stopped leaves it unevaluated: a survivor whose witness trials were cut
    // short is not evidence either way.
    let cut = false;
    const tracked: WitnessAttemptFn = async (edits, append) => {
      const result = await attempt(edits, append);
      if (options.signal?.aborted && !['passed', 'failed'].includes(result.status)) cut = true;
      return result;
    };
    const run = await tracked([edit]);
    if (cut) return skip(item);
    const outcome = verdict(run, baseline);
    if (ignored && auditIgnores) {
      return {
        mutant: {
          id, location, rule, edit: [location.start, location.end], original: edit.original,
          replacement: edit.replacement, status: 'ignored', evidence: 'ignored',
          statusReason: ignored.reason, auditStatus: outcome, [tmtIgnoreLineSymbol]: ignored.key,
        },
      };
    }
    const mutant: MutantRecord = { id, location, rule, edit: [location.start, location.end], original: edit.original,
      replacement: edit.replacement, status: outcome, evidence: 'reexecuted' };
    if (outcome !== 'survived') return { mutant };
    for (const proposal of proposals.slice(0, proposalLimit)) {
      const verified = await verifyProposal(tracked, baseline, candidate, proposal, snapshots);
      if (cut) return skip(item);
      if (!verified) continue;
      const { fixture, original, mutant: changed } = proposal;
      return { mutant, diagnostic: {
        kind: 'INPUT GAP', site: id, rule, location,
        witness: { arguments: proposal.arguments, original, mutant: changed, expectation: 'original' },
        observedOutcomes: candidate.outcome ? [...new Set(fixtures
          .map(seed => candidate.outcome?.(seed.args.map(arg => arg.value), seed.expected)).filter(Boolean))].sort() : undefined,
        seed: { file: fixture.file, test: fixture.name },
        suggestedTest: `expect(${fixture.bindingName}(${proposal.arguments.map(value => JSON.stringify(value)).join(', ')})${fixture.suffix}).toBe(${JSON.stringify(original)})`,
        constraints: candidate.constraints,
        ...verified,
      } };
    }
    return { mutant };
  }, { signal: options.signal, skip });
  for (const { mutant, diagnostic } of tried) {
    report.mutants.push(mutant);
    if (diagnostic) report.diagnostics.push(diagnostic);
  }
  const automatic: ContractPlan[] = discoverContracts(fixtureSources, baseline, sources, { project: root }).filter((plan: ContractPlan) => !plans.some(explicit =>
    explicit.testFile === plan.testFile && explicit.seedTest === plan.seedTest &&
    explicit.edits.length === plan.edits.length && explicit.edits.every(edit => plan.edits.some(other =>
      edit.file === other.file && edit.line === other.line && edit.original === other.original && edit.replacement === other.replacement))));
  const discovered = prepareContracts({ witnessPlans: automatic }, selection, snapshots, { discovered: true });
  await evaluateContracts([...plans, ...discovered], attempt, baseline, snapshots, verifyAppend, report, concurrency, options);
  // A trial the runner could not finish is neither a kill nor a survivor, and an interrupted run left some untried.
  if (report.mutants.some(mutant => mutant.status === 'error' || mutant.auditStatus === 'error' ||
      (options.signal?.aborted && mutant.status === 'unevaluated'))) report.evaluation = 'incomplete';
  return applyAfterFailedTrialTotals(report, options);
}
