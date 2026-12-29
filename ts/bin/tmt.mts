#!/usr/bin/env node
import { serializeReportJson } from '../src/json-compact.mjs';
import { sanitizeText } from '../src/config-schema.mjs';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { browserBaselineSummary, changedScopeHints, chooseFormat, countGateGaps, editDistance, formatInstrumentedFailure, instrumentedLine, formatProgressSummary, renderMarkdown, renderText, usage } from '../src/cli-output.mjs';
import { enablePreparedTypeScript } from '../src/typescript-compiler.mjs';
import type { AnalysisReport, DiagnosticRecord, ExtractionRecord, MutantRecord, WeakenedSummary } from '../src/types.mjs';
import { evaluateAnalyzeGate, signalExitCode } from '../src/cli-gate.mjs';
import { assertWritable, canonicalEntry, canonicalOutputKeys, pathKey, PROTECTED_OUTPUT_NAME_RE, SOURCE_OR_TEST_EXT_RE } from '../src/output-files.mjs';
import type { AnalyzeGateSummary, InterruptSignal } from '../src/cli-gate.mjs';

interface RelatedSpec {
  project?: string;
  file: string;
  [key: string]: unknown;
}

interface ReusableCopy {
  dispose: () => void;
}

type CliReport = Omit<Partial<AnalysisReport>, 'diagnostics' | 'extraction' | 'mutants'> & {
  evaluation?: string;
  relatedTests?: { files: number; total?: number; wholeSuite?: string };
  mutants?: Array<Partial<MutantRecord>>;
  extraction?: Array<Partial<ExtractionRecord>>;
  diagnostics?: DiagnosticRecord[];
  interrupted?: boolean;
  unevaluatedCount?: number;
  sessionFailure?: { teardownOverran?: boolean; [key: string]: unknown };
  operatorExecution?: string;
  capabilities?: Record<string, unknown>;
  configNotice?: Record<string, unknown>;
  gate?: AnalyzeGateSummary;
  weakened?: WeakenedSummary;
  runner?: string;
  sourceDigests?: Record<string, unknown>;
  uncheckedSql?: Array<{ file: string; line: number }>;
  functionSummary?: unknown;
  baseline?: {
    status?: string;
    tests?: number;
    statusReason?: string;
    errors?: unknown[];
    hints?: unknown[];
    [key: string]: unknown;
  };
  suppressed?: {
    ambiguous?: Array<{ id?: string; file?: string; line?: number; baselineLine?: number }>;
    mismatched?: Array<{ id?: string; file?: string; expectedComparison?: string; actualComparison?: string; expectedReplacement?: string; actualReplacement?: string }>;
    migrated?: unknown[];
  };
  [key: string]: unknown;
};

interface RunValues {
  spec?: string;
  mode?: string;
  dialect?: string;
  lines?: string[];
  since?: string;
  deterministic?: boolean;
  audit?: boolean;
  'displace-thresholds'?: boolean;
  'undo-changes'?: boolean;
  'suggest-assertions'?: boolean;
  witnesses?: boolean;
  mutators?: string;
  concurrency?: number;
  'isolated-trials'?: boolean;
  'verify-trials'?: number;
  timeout?: number;
  'baseline-timeout'?: number;
  'baseline-workers'?: number;
  runner?: string;
  project?: string[];
  config?: string;
  test?: string[];
  testSpecs?: RelatedSpec[];
  testProjects?: string[];
  related?: boolean;
  'no-related'?: boolean;
  exclude?: string[];
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  'copy-exclude-gitignore'?: boolean;
  'no-copy-exclude-gitignore'?: boolean;
  'exclude-rule'?: string[];
  'type-check'?: boolean | 'auto';
  'no-type-check'?: boolean;
  tsconfig?: string;
  'no-config'?: boolean;
  progress?: boolean;
  'no-progress'?: boolean;
  quiet?: boolean;
  format?: string;
  'markdown-summary'?: boolean;
  verbose?: boolean;
  'only-gaps'?: boolean;
  'fail-on-gaps'?: boolean;
  'no-fail-on-gaps'?: boolean;
  'ignore-likely-equivalent'?: boolean;
  'require-exercised'?: boolean;
  'compact-json'?: boolean;
  'json-out'?: string;
  'sarif-out'?: string;
  'emit-todos'?: string;
  from?: string;
  baseline?: string;
  'write-baseline'?: string;
  'replace-baseline'?: boolean;
  list?: boolean;
  shard?: string;
  sharding?: string;
  checkpoint?: string;
  'checkpoint-file'?: string[];
  'checkpoint-env'?: string[];
  'after-failed-trial'?: string;
  'audit-ignores'?: boolean;
  'skip-killed-from'?: string[];
  'sample-prior-killed'?: number;
  'playwright-locator-hints'?: boolean;
  'worker-env'?: string[];
  'temp-dir'?: string;
  summary?: string;
  help?: boolean;
  version?: boolean;
  skipKilledMap?: Map<string, unknown>;
  emptyScope?: boolean;
  onTypeCheckWarning?: (message: unknown) => void;
  onChangedScope?: (scope: import('../src/scope.mjs').ScopeEntry[]) => void;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  [key: string]: unknown;
}

type CliValues = Record<string, string | boolean | string[] | undefined>;

// The first signal that reached `analyze`. It decides the exit code, whatever happens after it.
const interruption: { signal: InterruptSignal | null } = { signal: null };

process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error?.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw error;
});

const CLI_OPTIONS = {
  spec: { type: 'string' },
  mode: { type: 'string' },
  dialect: { type: 'string' },
  lines: { type: 'string', multiple: true },
  since: { type: 'string' },
  deterministic: { type: 'boolean' },
  audit: { type: 'boolean' },
  'displace-thresholds': { type: 'boolean' },
  'undo-changes': { type: 'boolean' },
  'suggest-assertions': { type: 'boolean' },
  witnesses: { type: 'boolean' },
  mutators: { type: 'string' },
  concurrency: { type: 'string' },
  'isolated-trials': { type: 'boolean' },
  'verify-trials': { type: 'string' },
  timeout: { type: 'string' },
  'baseline-timeout': { type: 'string' },
  'baseline-workers': { type: 'string' },
  runner: { type: 'string' },
  project: { type: 'string', multiple: true },
  config: { type: 'string' },
  test: { type: 'string', multiple: true },
  related: { type: 'boolean' },
  'no-related': { type: 'boolean' },
  exclude: { type: 'string', multiple: true },
  'copy-exclude': { type: 'string', multiple: true },
  'copy-include': { type: 'string', multiple: true },
  'copy-exclude-gitignore': { type: 'boolean' },
  'no-copy-exclude-gitignore': { type: 'boolean' },
  'exclude-rule': { type: 'string', multiple: true },
  'type-check': { type: 'boolean' },
  'no-type-check': { type: 'boolean' },
  tsconfig: { type: 'string' },
  'no-config': { type: 'boolean' },
  progress: { type: 'boolean' },
  quiet: { type: 'boolean' },
  'no-progress': { type: 'boolean' },
  format: { type: 'string' },
  'markdown-summary': { type: 'boolean' },
  verbose: { type: 'boolean' },
  'only-gaps': { type: 'boolean' },
  'fail-on-gaps': { type: 'boolean' },
  'no-fail-on-gaps': { type: 'boolean' },
  'ignore-likely-equivalent': { type: 'boolean' },
  'require-exercised': { type: 'boolean' },
  'compact-json': { type: 'boolean' },
  'json-out': { type: 'string' },
  'sarif-out': { type: 'string' },
  'emit-todos': { type: 'string' },
  from: { type: 'string' },
  baseline: { type: 'string' },
  'write-baseline': { type: 'string' },
  'replace-baseline': { type: 'boolean' },
  list: { type: 'boolean' },
  shard: { type: 'string' },
  sharding: { type: 'string' },
  checkpoint: { type: 'string' },
  'checkpoint-file': { type: 'string', multiple: true },
  'checkpoint-env': { type: 'string', multiple: true },
  'after-failed-trial': { type: 'string' },
  'audit-ignores': { type: 'boolean' },
  'skip-killed-from': { type: 'string', multiple: true },
  'sample-prior-killed': { type: 'string' },
  'playwright-locator-hints': { type: 'boolean' },
  'worker-env': { type: 'string', multiple: true },
  'temp-dir': { type: 'string' },
  summary: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

function suggestCliFlag(unknownFlag: unknown): string | null {
  const query = String(unknownFlag ?? '').replace(/^-+/, '').toLowerCase();
  if (!query) return null;
  if (unknownFlag === '--target') return '--project';
  if (unknownFlag === '--json') return '--format json';
  if (unknownFlag === '--function-summary') return '--summary by-function';
  let best: string | null = null;
  const limit = query.length <= 4 ? 1 : 2;
  let bestDist = Infinity;
  for (const name of Object.keys(CLI_OPTIONS)) {
    if (Math.abs(query.length - name.length) > limit) continue;
    const d = editDistance(query, name);
    if (d <= limit && d < bestDist) {
      best = `"--${name}"`;
      bestDist = d;
    }
  }
  return best;
}

try {
  const [command, ...args] = process.argv.slice(2);
  let positionals: string[];
  let values: CliValues;
  try {
    ({ positionals, values } = parseArgs({ args, allowPositionals: true, options: CLI_OPTIONS as NonNullable<Parameters<typeof parseArgs>[0]>['options'] }));
  } catch (parseErr: unknown) {
    if ((parseErr as NodeJS.ErrnoException)?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      const m = /Unknown option '([^']+)'/.exec((parseErr as Error).message);
      const badFlag = m ? m[1] : args.find(a => a.startsWith('-')) ?? '';
      const suggestion = suggestCliFlag(badFlag);
      throw new Error(`Unknown option "${badFlag}".${suggestion ? ` Did you mean ${suggestion}?` : ' Run "targeted-mutation --help" for available options.'}`);
    }
    throw parseErr;
  }
  if (['--version', '-v'].includes(command) || values.version) {
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  } else if (!command || ['help', '--help', '-h'].includes(command) || values.help) {
    console.log(usage);
  } else if (command === 'explain' && positionals.length === 0) {
    throw new Error('Usage: targeted-mutation explain <id|file:line> [--from <file>]');
  } else if (command === 'explain' && positionals.length === 1) {
    const { renderExplain } = await import('../src/explain.mjs');
    let rawJson;
    if (typeof values.from === 'string') {
      if (!values.from.trim() || values.from.includes('\0')) {
        throw new Error('Expected --from to be a valid JSON report file path');
      }
      rawJson = readFileSync(values.from, 'utf8');
    } else if (!process.stdin.isTTY) {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      rawJson = Buffer.concat(chunks).toString('utf8');
      if (!rawJson.trim()) {
        throw new Error('Expected --from <report.json> or piped JSON report on stdin');
      }
    } else {
      throw new Error('Expected --from <report.json> or piped JSON report on stdin');
    }
    let report;
    try {
      report = JSON.parse(rawJson);
    } catch (err: unknown) {
      throw new Error(`Invalid JSON report: ${err instanceof Error ? err.message : String(err)}`);
    }
    console.log(renderExplain(report, positionals[0]));
  } else if (command === 'extract' && positionals.length === 1) {
    enablePreparedTypeScript();
    const { extract } = await import('../src/extract.mjs');
    const [file] = positionals;
    const result = extract(readFileSync(file), { file, mode: values.mode, dialect: values.dialect });
    console.log(JSON.stringify(result, null, 2));
    if (result.path === 'diagnostic') process.exitCode = 1;
  } else if (command === 'analyze') {
    const {
      detectGitignoreBaselineHints,
      detectSubdirProjectBaselineHints,
      detectTestSelectionBaselineHints,
      gitignoredCopyExclusions,
      loadProjectConfig,
      mergeProjectConfig,
      missingVitestHint,
      resolveAnalyzePositionals,
      validateAndExpandInputs,
    } = await import('../src/project-config.mjs');
    const { project, files: rawFiles } = resolveAnalyzePositionals(positionals, '.', values['no-config'] === true);
    if (values['type-check'] && values['no-type-check']) throw new Error('--type-check cannot be combined with --no-type-check');
    if (values.related && values['no-related']) throw new Error('--related cannot be combined with --no-related');
    if (values['fail-on-gaps'] && values['no-fail-on-gaps']) throw new Error('--fail-on-gaps cannot be combined with --no-fail-on-gaps');
    if (values['copy-exclude-gitignore'] && values['no-copy-exclude-gitignore']) {
      throw new Error('--copy-exclude-gitignore cannot be combined with --no-copy-exclude-gitignore');
    }
    const loadedConfig = values['no-config'] ? null : await loadProjectConfig(project, { allowCodeConfig: !values.list });
    if (loadedConfig?.skippedCodeConfig) {
      const fallbackScope = loadedConfig.source ?? 'default project discovery';
      process.stderr.write(
        `Warning: Skipped executable config ${loadedConfig.skippedCodeConfig} in --list mode; ` +
        `using ${fallbackScope} instead. For matching CI previews, provide a data-only targeted-mutation.config.json.\n`,
      );
    }
    const merged = mergeProjectConfig(loadedConfig?.config, values, rawFiles, {
      sourceName: loadedConfig?.source,
      onWarning: msg => process.stderr.write(`Warning: ${msg}\n`),
    });
    const runValues = merged.values as RunValues;
    const configSourcedKeys = merged.configSourcedKeys ?? new Set<string>();
    const configSourceName = merged.sourceName ?? 'project config';
    const warnOrThrowConfigOption = (flag: string, message: string): void => {
      if (configSourcedKeys.has(flag)) {
        process.stderr.write(`Warning: Ignoring "${flag}" from ${configSourceName}: ${message}\n`);
        delete runValues[flag];
      } else {
        throw new Error(message);
      }
    };
    // The project configuration sits at the project root, so the files it names are found from there, as
    // `config`, `spec`, `tsconfig` and `checkpointFiles` are; the same flags on the command line name paths from
    // the current directory.
    if (configSourcedKeys.has('baseline') && typeof runValues.baseline === 'string') runValues.baseline = resolve(project, runValues.baseline);
    if (configSourcedKeys.has('skip-killed-from') && Array.isArray(runValues['skip-killed-from'])) {
      runValues['skip-killed-from'] = runValues['skip-killed-from'].map((path: string) => resolve(project, path));
    }
    // A selection the configuration supplies is the project's full run; only one made for this run can number
    // findings differently from the baseline (see `partialRunSelection`).
    const { createScopeDigest, partialRunSelection } = await import('../src/baseline.mjs');
    const partialSelection = partialRunSelection(runValues, { exclude: configSourcedKeys, suite: true });
    if (runValues.witnesses && runValues.list) {
      throw new Error('--list cannot be used with --witnesses');
    }
    if (runValues.witnesses && (runValues.shard !== undefined || runValues.checkpoint !== undefined)) {
      throw new Error('--witnesses does not support --shard or --checkpoint');
    }
    if (runValues['no-fail-on-gaps']) runValues['fail-on-gaps'] = false;
    if (runValues['no-copy-exclude-gitignore']) runValues['copy-exclude-gitignore'] = false;
    if (runValues['no-type-check']) {
      runValues['type-check'] = false;
    } else if (runValues['type-check'] === true || runValues.tsconfig !== undefined) {
      runValues['type-check'] = true;
    } else if (runValues['type-check'] === false) {
      runValues['type-check'] = false;
    } else {
      runValues['type-check'] = 'auto';
    }
    if (runValues.runner !== undefined && !['vitest', 'playwright', 'node', 'e2e'].includes(runValues.runner)) throw new Error('Expected --runner vitest|playwright|node|e2e');
    if (runValues.runner === 'e2e' && runValues.spec !== undefined) {
      warnOrThrowConfigOption('spec', '--spec is unsupported with --runner e2e. Use --test to select files.');
    }
    if (runValues.project?.length && (runValues.runner ?? 'vitest') === 'vitest') runValues.testProjects = runValues.project;
    if (runValues.project?.length && runValues.runner === 'node') {
      warnOrThrowConfigOption('project', '--project is only supported with Vitest, Playwright or e2e');
    }
    if (runValues.runner === 'node' && runValues.config !== undefined) {
      warnOrThrowConfigOption('config', '--config does not apply to --runner node');
    }
    if (runValues.runner === 'node' && runValues['displace-thresholds']) {
      warnOrThrowConfigOption('displace-thresholds', '--displace-thresholds does not apply to --runner node');
    }
    if (runValues.related && (runValues.runner === 'playwright' || runValues.runner === 'node' || runValues.runner === 'e2e')) {
      warnOrThrowConfigOption('related', '--related requires Vitest');
    }
    if (runValues.verbose && runValues['only-gaps']) throw new Error('--verbose cannot be combined with --only-gaps');
    if (runValues.mutators !== undefined && !['targeted', 'full'].includes(runValues.mutators)) {
      const suggestion = runValues.mutators === 'standard' ? '. Did you mean "--mutators full"?' : '';
      throw new Error('Expected --mutators targeted|full' + suggestion);
    }
    const session = runValues.runner !== 'node' && runValues.runner !== 'e2e' && !runValues.witnesses && !runValues.audit;
    const vitestSession = session && runValues.runner !== 'playwright';
    const nodeWorkers = runValues.runner === 'node' && !runValues.witnesses && !runValues.audit;
    if (runValues.runner === 'e2e' && runValues['isolated-trials']) {
      warnOrThrowConfigOption('isolated-trials', '--isolated-trials is unnecessary with --runner e2e because --runner e2e always runs each edit in an isolated copy');
    } else if (!session && !nodeWorkers && runValues['isolated-trials']) {
      warnOrThrowConfigOption('isolated-trials', '--isolated-trials applies to Vitest and Playwright sessions and to --runner node, but not to --witnesses and --audit, which start a fresh run for every edit anyway');
    }
    if (!session && runValues['verify-trials'] !== undefined) {
      warnOrThrowConfigOption('verify-trials', '--verify-trials applies to Vitest and Playwright sessions, which --witnesses, --audit, and Node do not use');
    }
    if (runValues.runner === 'e2e' && runValues.concurrency !== undefined) {
      if (Number(runValues.concurrency) !== 1) warnOrThrowConfigOption('concurrency', '--runner e2e runs serially and supports only --concurrency 1');
    } else if (Number(runValues.concurrency) > 1 && !vitestSession && !runValues.witnesses && runValues.runner !== 'node') {
      warnOrThrowConfigOption('concurrency', '--concurrency applies to Vitest sessions, --runner node, and --witnesses. --audit and Playwright support only --concurrency 1');
    }
    if (runValues['undo-changes'] && (runValues.since === undefined || runValues.witnesses)) {
      throw new Error('--undo-changes requires --since REV and does not apply to --witnesses');
    }
    if (runValues['suggest-assertions'] && (runValues.runner === 'playwright' || runValues.runner === 'node' || runValues.runner === 'e2e' || runValues.witnesses)) {
      warnOrThrowConfigOption('suggest-assertions', '--suggest-assertions applies to the targeted and full profiles on Vitest');
    }
    if (runValues.timeout !== undefined) {
      if (!/^[1-9]\d{0,4}$/.test(String(runValues.timeout))) throw new Error('Expected --timeout to be a number of seconds');
      runValues.timeout = Number(runValues.timeout);
    }
    if (runValues['baseline-timeout'] !== undefined) {
      if (!/^[1-9]\d{0,4}$/.test(String(runValues['baseline-timeout']))) throw new Error('Expected --baseline-timeout to be a number of seconds');
      runValues['baseline-timeout'] = Number(runValues['baseline-timeout']);
    }
    if (runValues['baseline-workers'] !== undefined) {
      if (!/^[1-9]\d{0,3}$/.test(String(runValues['baseline-workers']))) throw new Error('Expected --baseline-workers to be a positive integer');
      runValues['baseline-workers'] = Number(runValues['baseline-workers']);
    }
    if (runValues['verify-trials'] !== undefined) {
      if (!/^\d{1,6}$/.test(String(runValues['verify-trials']))) throw new Error('Expected --verify-trials to be a count');
      runValues['verify-trials'] = Number(runValues['verify-trials']);
    }
    if (runValues.concurrency !== undefined) {
      if (!/^[1-9]\d{0,3}$/.test(String(runValues.concurrency))) throw new Error('Expected --concurrency to be a positive integer');
      runValues.concurrency = Number(runValues.concurrency);
    }
    if (runValues.summary !== undefined && runValues.summary !== 'by-function') throw new Error('Expected --summary by-function');
    if (runValues['temp-dir'] !== undefined) {
      const tempDir = resolve(runValues['temp-dir']);
      if (runValues['temp-dir'].includes('\0') || !statSync(tempDir, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('Expected --temp-dir to be an existing directory');
      }
      // Read by every copy this run makes (see copyParentDirectory in src/vitest.mjs).
      process.env.TMT_TMPDIR = tempDir;
    }
    if (process.env.TMT_FAST_CHECK_SEED && !/^-?\d{1,10}$/.test(process.env.TMT_FAST_CHECK_SEED)) {
      throw new Error('Expected TMT_FAST_CHECK_SEED to be an integer');
    }
    {
      const { parseWorkerEnv } = await import('../src/worker-env.mjs');
      const { setWorkerEnv } = await import('../src/vitest.mjs');
      setWorkerEnv(parseWorkerEnv(runValues['worker-env'] ?? []));
    }
    if (runValues['replace-baseline'] && !runValues['write-baseline']) {
      throw new Error('--replace-baseline requires --write-baseline');
    }
    if (runValues['emit-todos'] !== undefined && runValues.list) {
      throw new Error('--emit-todos cannot be combined with --list');
    }
    if (runValues['exclude-rule']?.length) {
      const { validateExcludeRules } = await import('../src/builtin-mutations.mjs');
      const rawRules = runValues['exclude-rule'].flatMap((entry: string) => entry.split(',')).map((s: string) => s.trim()).filter(Boolean);
      runValues['exclude-rule'] = validateExcludeRules(rawRules);
    }
    const format = chooseFormat(runValues.format, process.stdout.isTTY === true);
    const validated = validateAndExpandInputs(project, merged.files, runValues);
    const seenOutputs = new Map<string, string>();
    const outputFlags = ['json-out', 'sarif-out', 'write-baseline', 'checkpoint', 'emit-todos'] as const;
    const protectedInputKeys = new Set<string>();
    if (outputFlags.some(flag => runValues[flag] !== undefined)) {
      const configs = readdirSync(validated.root).filter(name => PROTECTED_OUTPUT_NAME_RE.test(name));
      for (const input of [...configs, ...(validated.tests ?? [])]) {
        for (const key of canonicalOutputKeys(resolve(validated.root, input))) protectedInputKeys.add(key);
      }
    }
    const priorReports = (runValues['skip-killed-from'] ?? []).map(path => ({ path, keys: canonicalOutputKeys(path) }));
    const baselineKeys = new Set(runValues.baseline ? canonicalOutputKeys(runValues.baseline) : []);
    for (const inputFlag of ['config', 'tsconfig', 'spec'] as const) {
      const inputVal = runValues[inputFlag];
      if (typeof inputVal === 'string' && inputVal.trim()) {
        for (const key of canonicalOutputKeys(resolve(project, inputVal))) {
          protectedInputKeys.add(key);
        }
      }
    }
    for (const extraFile of runValues['checkpoint-file'] ?? []) {
      const trimmed = typeof extraFile === 'string' ? extraFile.trim() : '';
      if (trimmed) {
        for (const key of canonicalOutputKeys(resolve(project, trimmed))) {
          protectedInputKeys.add(key);
        }
      }
    }
    for (const flag of outputFlags) {
      const flagValue = runValues[flag];
      if (flagValue === undefined) continue;
      if (!flagValue.trim() || flagValue.includes('\0')) {
        throw new Error(`Expected --${flag} to be a valid file path`);
      }
      const outBase = basename(resolve(flagValue));
      if (PROTECTED_OUTPUT_NAME_RE.test(outBase) || (flag !== 'emit-todos' && SOURCE_OR_TEST_EXT_RE.test(outBase))) {
        throw new Error(`Refusing to use project input file as --${flag} output: ${flagValue}`);
      }
      if (flag === 'emit-todos' && lstatSync(flagValue, { throwIfNoEntry: false })) {
        throw new Error(`Refusing to overwrite existing file with --emit-todos: ${flagValue}`);
      }
      const refresh = flag === 'write-baseline' && runValues.baseline && pathKey(canonicalEntry(runValues.baseline)) === pathKey(canonicalEntry(flagValue));
      for (const key of canonicalOutputKeys(flagValue)) {
        const overwritesPrior = priorReports.some(report => report.keys.has(key) &&
          (flag !== 'json-out' || pathKey(canonicalEntry(report.path)) !== pathKey(canonicalEntry(flagValue))));
        if (protectedInputKeys.has(key) || overwritesPrior || (!refresh && baselineKeys.has(key))) {
          throw new Error(`Refusing to use project input file as --${flag} output: ${flagValue}`);
        }
        if (seenOutputs.has(key)) {
          throw new Error(`Output paths must be distinct: --${seenOutputs.get(key)} and --${flag} resolve to the same file`);
        }
        seenOutputs.set(key, flag);
      }
    }
    if (runValues['sample-prior-killed'] !== undefined) {
      if (!/^\d{1,6}$/.test(String(runValues['sample-prior-killed']))) throw new Error('Expected --sample-prior-killed to be a non-negative integer');
      runValues['sample-prior-killed'] = Number(runValues['sample-prior-killed']);
    }
    const { parseShard, parseShardingStrategy, listCandidates } = await import('../src/shard.mjs');
    const shard = parseShard(runValues.shard);
    const sharding = parseShardingStrategy(runValues.sharding);
    const { carryPriorSurvivors, collectAuditedKilledTmtIgnores, collectReportUnusedTmtIgnores, loadBaselineWithReasons, loadKilledMutantsFromReports, loadPriorSurvivorsFromReports, writeBaseline, applyBaseline } = await import('../src/baseline.mjs');
    const baselineData = runValues.baseline ? loadBaselineWithReasons(runValues.baseline) : null;
    let priorSurvivors: ReturnType<typeof loadPriorSurvivorsFromReports> | null = null;
    if (runValues['skip-killed-from']?.length) {
      if (runValues.audit) {
        loadKilledMutantsFromReports(runValues['skip-killed-from'], { root: validated.root });
      } else {
        const killed = new Map();
        priorSurvivors = loadPriorSurvivorsFromReports(runValues['skip-killed-from'], { root: validated.root, killed });
        runValues.skipKilledMap = killed;
      }
    }
    const files = validated.files;
    if (validated.emptyScope) runValues.emptyScope = true;
    if (validated.exclude?.length) runValues.exclude = validated.exclude;
    if (validated.tests) runValues.test = validated.tests;
    else if (validated.testExclude) delete runValues.test;
    let activeExclusions: string[] = [];
    let activeInclusions: string[] = [];
    let gitignoredExclusions: string[] = [];
    if (runValues['copy-exclude-gitignore']) {
      gitignoredExclusions = gitignoredCopyExclusions(validated.root);
      if (gitignoredExclusions.length) {
        runValues['copy-exclude'] = [...new Set([...(runValues['copy-exclude'] ?? []), ...gitignoredExclusions])];
      }
    }
    if (runValues['copy-exclude']?.length || runValues['copy-include']?.length) {
      const { resolveCopyExclusions, resolveCopyInclusions } = await import('../src/vitest.mjs');
      if (runValues['copy-include']?.length) {
        activeInclusions = resolveCopyInclusions(validated.root, runValues['copy-include'], {
          onMissing: (path: string) => {
            const safePath = /[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path;
            process.stderr.write(`Warning: Copy inclusion does not exist, skipping: ${safePath}\n`);
          },
        });
        runValues['copy-include'] = activeInclusions.map((entry: string) => relative(validated.root, entry));
      }
      if (runValues['copy-exclude']?.length) {
        activeExclusions = resolveCopyExclusions(validated.root, runValues['copy-exclude'], {
          onMissing: (path: string) => {
            const safePath = /[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path;
            process.stderr.write(`Warning: Copy exclusion does not exist, skipping: ${safePath}\n`);
          },
        });
        runValues['copy-exclude'] = activeExclusions.map((entry: string) => relative(validated.root, entry));
      }
      if (gitignoredExclusions.length && runValues['copy-include']?.length) {
        const normKey = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
        gitignoredExclusions = gitignoredExclusions.filter(entry => {
          const entryAbs = normKey(resolve(validated.root, entry));
          // Only drop a gitignored entry from hint candidates when it is itself fully re-included,
          // not when only a nested child inside it was re-included.
          return !activeInclusions.some((inc: string) => {
            const incAbs = normKey(inc);
            return entryAbs === incAbs || entryAbs.startsWith(incAbs + (process.platform === 'win32' ? '\\' : '/'));
          });
        });
      }
    }
    // Any copied source, test or config can affect a run, including hidden custom
    // test directories and dependencies outside an explicit file selection.
    if ([...seenOutputs.keys()].some(key => key.startsWith('ino:'))) {
      const { copyPathIsExcluded, isLinkedWorktree, nestedWorktreeOf } = await import('../src/vitest.mjs');
      const { root } = validated;
      const checkAliases = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = resolve(dir, entry.name);
          if (copyPathIsExcluded(root, path, activeExclusions, activeInclusions)) continue;
          if (entry.isDirectory()) {
            if (isLinkedWorktree(path) && nestedWorktreeOf(root, path, activeInclusions)) continue;
            checkAliases(path);
          } else if (SOURCE_OR_TEST_EXT_RE.test(entry.name) || PROTECTED_OUTPUT_NAME_RE.test(entry.name)) {
            const st = statSync(path, { bigint: true, throwIfNoEntry: false });
            const flag = st?.isFile() && seenOutputs.get(`ino:${st.dev}:${st.ino}`);
            if (flag) throw new Error(`Refusing to overwrite project input (source, test or config) with --${flag}: ${runValues[flag]}`);
          }
        }
      };
      checkAliases(root);
    }
    // What the sources were when the run began. A report vouches for its kills through these digests, so a file
    // that is edited while the run is under way must not be recorded with the digest of its later content.
    const digestOf = (relFile: string): string => createHash('sha256').update(readFileSync(resolve(validated.root, relFile))).digest('hex');
    const digestsAtStart = new Map<string, string>();
    let digestScope = files;
    if (!files.length && (!runValues.list || seenOutputs.size)) {
      // Without file arguments the scope is discovered later; every source it can select is under the root.
      const { listSource, selectScope } = await import('../src/scope.mjs');
      if (seenOutputs.size && runValues.lines?.length) {
        digestScope = selectScope(validated.root, [], runValues).map(entry => entry.file);
      } else {
        try {
          digestScope = listSource(validated.root, activeExclusions, validated.root, activeInclusions);
        } catch (error) {
          // Digest collection is best-effort, but an output must never bypass collision checks.
          if (seenOutputs.size) throw error;
        }
      }
    }
    for (const relFile of digestScope) {
      if (seenOutputs.size) {
        for (const key of canonicalOutputKeys(resolve(validated.root, relFile))) {
          const flag = seenOutputs.get(key);
          if (flag) throw new Error(`Refusing to overwrite analyzed source file with --${flag}: ${runValues[flag]}`);
        }
      }
      if (runValues.list && !files.length) continue;
      try {
        // Keyed the way a report names files, whatever the argument was spelled like (`./src/a.ts`).
        digestsAtStart.set(relative(validated.root, resolve(validated.root, relFile)).replaceAll('\\', '/'), digestOf(relFile));
      } catch {}
    }
    // Check after all input aliases have been ruled out, before copying or running the suite.
    // Leave missing report directories for the writer, and recheck there in case permissions change.
    for (const flag of outputFlags) {
      const path = runValues[flag];
      if (!path || (runValues.list && flag !== 'json-out' && flag !== 'sarif-out')) continue;
      if (lstatSync(path, { throwIfNoEntry: false })) {
        assertWritable(path);
      } else {
        let parent = dirname(path);
        while (!existsSync(parent) && dirname(parent) !== parent) {
          const other = seenOutputs.get(`path:${pathKey(canonicalEntry(parent))}`);
          if (other) throw new Error(`Cannot use --${other} output as a directory for --${flag}: ${parent}`);
          parent = dirname(parent);
        }
        accessSync(parent, constants.W_OK | constants.X_OK);
      }
    }
    runValues.progress = !runValues.quiet && !runValues['no-progress'] && Boolean(runValues.progress || runValues.audit);
    const logProgress = runValues.progress ? (message: string) => process.stderr.write(`[tmt] ${sanitizeText(message)}\n`) : () => {};
    const seenTypeCheckWarnings = new Set<string>();
    const onTypeCheckWarning = (message: unknown): void => {
      const safe = String(message).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
      if (seenTypeCheckWarnings.has(safe)) return;
      seenTypeCheckWarnings.add(safe);
      process.stderr.write(`Warning: ${safe}\n`);
    };
    runValues.onTypeCheckWarning = onTypeCheckWarning;
    const changedLines = new Map<string, (line: number) => boolean>();
    let sawChangedScope = false;
    let changedScope: import('../src/scope.mjs').ScopeEntry[] = [];
    if (runValues.since !== undefined) runValues.onChangedScope = (scope: typeof changedScope) => {
      sawChangedScope = true;
      changedScope = scope;
      for (const { file, selected } of scope) changedLines.set(file, selected);
    };
    if (runValues.progress) runValues.onProgress = logProgress;
    let relatedCopy: ReusableCopy | null = null;
    let result: CliReport;
    const SIGNAL_BURST_DEBOUNCE_MS = 250;
    const shutdownController = new AbortController();
    let signalCount = 0;
    let firstSignalAt = 0;
    let restoreGracefulSignal: (() => void) | null = null;
    const onCliSigint = () => onCliSignal('SIGINT');
    const onCliSigterm = () => onCliSignal('SIGTERM');
    const onCliSignal = (sig: InterruptSignal): void => {
      const now = performance.now();
      if (signalCount === 1 && sig === interruption.signal && (now - firstSignalAt) < SIGNAL_BURST_DEBOUNCE_MS) {
        // Process managers such as GNU `timeout` (without --foreground) deliver the same signal
        // back-to-back (to the child PID and to its process group). Coalesce that immediate burst
        // so partial results can finish flushing.
        return;
      }
      signalCount++;
      if (signalCount === 1) {
        // Kept by an error on the way out as well: the signal ended the run, whatever failed after it.
        interruption.signal = sig;
        process.exitCode = signalExitCode(sig);
        firstSignalAt = now;
        if (runValues.progress) {
          process.stderr.write(`[tmt] Received ${sig}, flushing partial results...\n`);
        }
        shutdownController.abort(sig);
      } else {
        setImmediate(() => process.exit(signalExitCode(interruption.signal ?? sig))).unref?.();
      }
    };
    if (!runValues.list) {
      const { setGracefulSignalHandler } = await import('../src/vitest.mjs');
      runValues.signal = shutdownController.signal;
      process.on('SIGINT', onCliSigint);
      process.on('SIGTERM', onCliSigterm);
      restoreGracefulSignal = setGracefulSignalHandler(signal => signalCount <= 1 || signalExitCode(interruption.signal ?? (signal as InterruptSignal)));
    }
    let relatedBaselineError: CliReport | null = null;
    let sinceRelated: { test?: string[]; testProjects?: string[]; testSpecs: RelatedSpec[] } | null = null;
    try {
      if (runValues.related && !runValues.list) {
        const { selectScope } = await import('../src/scope.mjs');
        // Undo trials put back deletion-only changes too, so their files need related tests as well.
        const relatedTargets = selectScope(validated.root, files, { ...runValues, keepDeletionOnly: Boolean(runValues['undo-changes']) })
          .map(subject => subject.file);
        if (relatedTargets.length) {
          const { createCopy, inside, resolveRelatedVitestSpecs, runnerPackage } = await import('../src/vitest.mjs');
          const relatedTimeoutSeconds = runValues['baseline-timeout'] ?? runValues.timeout;
          runnerPackage(validated.root, 'vitest', runValues.config);
          relatedCopy = createCopy(validated.root, {
            exclude: runValues['copy-exclude'],
            include: runValues['copy-include'],
            onProgress: runValues.onProgress,
          });
          let resolved: Awaited<ReturnType<typeof resolveRelatedVitestSpecs>> | null = null;
          try {
            resolved = await resolveRelatedVitestSpecs(validated.root, relatedTargets, {
              config: runValues.config,
              project: runValues.project,
              copyExclude: runValues['copy-exclude'],
              copyInclude: runValues['copy-include'],
              onProgress: runValues.onProgress,
              copy: relatedCopy,
              ...(relatedTimeoutSeconds ? { timeout: relatedTimeoutSeconds * 1000 } : {}),
            });
          } catch (relatedErr: unknown) {
            if ((relatedErr as { relatedResolutionFailure?: boolean } | null)?.relatedResolutionFailure) {
              const { relatedResolutionBaselineError } = await import('../src/since-related.mjs');
              relatedBaselineError = relatedResolutionBaselineError(relatedErr, {
                mutators: runValues.mutators ?? 'targeted',
                config: runValues.config,
                test: runValues.test,
                copyExclude: runValues['copy-exclude'],
                copyInclude: runValues['copy-include'],
                exclude: runValues.exclude,
              }) as CliReport;
            } else {
              throw relatedErr;
            }
          }
          if (resolved) {
            let selectedTests = resolved.tests;
            let selectedSpecs: RelatedSpec[] = resolved.specs;
            if (validated.testExclude) {
              const { filterExcludedFiles } = await import('../src/scope.mjs');
              const kept = new Set(filterExcludedFiles(validated.root, selectedTests, validated.testExclude));
              if (!kept.size) throw new Error(`--test exclusions leave none of the ${selectedTests.length} test files selected by --related.`);
              selectedTests = selectedTests.filter((file: string) => kept.has(file));
              selectedSpecs = selectedSpecs.filter((spec: RelatedSpec) => kept.has(spec.file));
            }
            if (runValues.test?.length) {
              const allowedTests = new Set(runValues.test.map((file: string) => relative(validated.root, inside(validated.root, file))));
              selectedTests = resolved.tests.filter((file: string) => allowedTests.has(file));
              selectedSpecs = resolved.specs.filter((spec: RelatedSpec) => allowedTests.has(spec.file));
              if (!selectedTests.length) {
                throw new Error(`No Vitest test files matched both --related (${resolved.tests.length} related) and --test. Widen --test <file|glob> or omit --related.`);
              }
            }
            runValues.test = selectedTests;
            runValues.testSpecs = selectedSpecs;
            const allNamedProjects = selectedSpecs.length > 0 && selectedSpecs.every((spec: RelatedSpec) => Boolean(spec.project));
            if (allNamedProjects) {
              runValues.testProjects = [...new Set(selectedSpecs.map((spec: RelatedSpec) => spec.project).filter((p): p is string => Boolean(p)))];
            }
            logProgress(`Selected ${selectedTests.length} related test ${selectedTests.length === 1 ? 'file' : 'files'}.`);
            const { shouldWarnWideRelatedSelection } = await import('../src/since-related.mjs');
            if (shouldWarnWideRelatedSelection({ selectedCount: selectedTests.length, totalCount: resolved.total, durationMs: resolved.durationMs })) {
              const tuningHint = runValues.witnesses
                ? 'or tuning --timeout <seconds>'
                : runValues.audit
                  ? 'or tuning --baseline-timeout <seconds>'
                  : 'or tuning --baseline-timeout <seconds> and --baseline-workers <N>';
              process.stderr.write(`Warning: --related selected ${selectedTests.length} test files. Consider narrowing with --test <glob>, ${tuningHint}.\n`);
            }
          }
        }
      }
      // Without a selection of its own, a `--since` run starts with the related test files (see src/since-related.mjs).
      const { narrowsToRelated, relatedSelection, wholeSuiteReason } = await import('../src/since-related.mjs');
      let suiteFiles: number | undefined;
      if (!relatedBaselineError && narrowsToRelated(runValues)) {
        const { selectScope } = await import('../src/scope.mjs');
        const changedSources = selectScope(validated.root, files, runValues).map(subject => subject.file);
        const { createCopy, resolveRelatedVitestSpecs, runnerPackage } = await import('../src/vitest.mjs');
        let installed = true;
        // The analysis says what is missing.
        try { runnerPackage(validated.root, 'vitest', runValues.config); } catch { installed = false; }
        if (installed && changedSources.length) {
          const discoveryTimeoutSeconds = runValues['baseline-timeout'] ?? runValues.timeout;
          relatedCopy = createCopy(validated.root, { exclude: runValues['copy-exclude'], include: runValues['copy-include'], onProgress: runValues.onProgress });
          try {
            const resolved = await resolveRelatedVitestSpecs(validated.root, changedSources, {
              project: runValues.project,
              config: runValues.config,
              onProgress: runValues.onProgress,
              copy: relatedCopy,
              ...(discoveryTimeoutSeconds ? { timeout: discoveryTimeoutSeconds * 1000 } : {}),
            });
            sinceRelated = relatedSelection(resolved);
            suiteFiles = resolved.total;
          } catch (error: unknown) {
            // Nothing related, or a Vitest that cannot tell: the whole suite runs, in a copy the attempt did not touch.
            relatedCopy.dispose();
            relatedCopy = null;
            logProgress(`Running every test file: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`);
          }
        }
      }
      enablePreparedTypeScript();
      if (relatedBaselineError) {
        result = relatedBaselineError;
      } else if (runValues.list) {
        result = listCandidates(project, files, { ...runValues, mutators: runValues.mutators ?? 'targeted', shard: runValues.shard, sharding });
      } else if (runValues.witnesses) {
        if (runValues.runner === 'playwright' || runValues.runner === 'node' || runValues.runner === 'e2e' || runValues.mutators !== undefined ||
            runValues.deterministic || runValues.audit || runValues['displace-thresholds']) throw new Error('--witnesses runs its own Vitest source trials');
        logProgress('Running witness analysis...');
        const { analyzeWitnesses } = await import('../src/witness-analysis.mjs');
        result = await analyzeWitnesses(project, files, runValues);
      } else {
        const { warnIfDecisionBinaryUnavailable } = await import('../src/analysis.mjs');
        warnIfDecisionBinaryUnavailable(runValues);
        logProgress(`Analyzing ${files.length ? `${files.length} file(s)` : 'project'} (${runValues.mutators ?? 'targeted'})...`);
        const { analyzeOperators } = await import('../src/operator-analysis.mjs');
        const analyzeWith = async (selection: Record<string, unknown>): Promise<CliReport> => analyzeOperators(project, files, {
          ...runValues,
          ...selection,
          mutators: runValues.mutators ?? 'targeted',
          shard,
          sharding,
        });
        const reusableCopy = relatedCopy ? { reusableCopy: relatedCopy } : {};
        if (!sinceRelated) {
          result = await analyzeWith(reusableCopy);
        } else {
          const relatedFiles = sinceRelated.testSpecs.length;
          const suite = suiteFiles === undefined ? '' : ` of ${suiteFiles}`;
          process.stderr.write(`Note: --since runs the ${relatedFiles}${suite} test files related to the changed sources first. Pass --no-related to run all of them.\n`);
          result = await analyzeWith({ ...reusableCopy, ...sinceRelated });
          const reason = interruption.signal ? null : wholeSuiteReason(result);
          if (reason) {
            process.stderr.write(`Note: ${reason}; running all ${suiteFiles === undefined ? '' : `${suiteFiles} `}test files.\n`);
            result = await analyzeWith({});
          }
          result = { ...result, relatedTests: { files: relatedFiles, ...(suiteFiles === undefined ? {} : { total: suiteFiles }), ...(reason ? { wholeSuite: reason } : {}) } };
        }
      }
    } catch (error: unknown) {
      const hint = error instanceof Error && /^Install Vitest /.test(error.message) ? missingVitestHint(validated.root) : undefined;
      throw hint ? new Error(`${hint}\n${(error as Error).message}`, { cause: error }) : error;
    } finally {
      relatedCopy?.dispose();
    }
    try {
    const asInterrupted = (report: CliReport): CliReport => ({
      ...report,
      evaluation: report.evaluation === 'baseline_error' ? 'baseline_error' : 'incomplete',
      interrupted: true,
      unevaluatedCount: (report.mutants ?? []).filter((m) => m.status === 'unevaluated').length,
    });
    if (runValues.since !== undefined && sawChangedScope && result.noSitesReason === 'no-source-files' && !changedLines.size) {
      result.noSitesReason = 'no-changed-lines';
    } else if (changedLines.size && result.evaluation === 'no_sites' && !result.noSitesReason && result.scannedFiles &&
        !result.extraction?.some(entry => entry.path === 'diagnostic') &&
        !runValues.witnesses && !runValues.shard && !runValues['exclude-rule']?.length) {
      result.noSitesReason = 'no-editable-expressions-in-changed-lines';
    }
    if (interruption.signal && result) result = asInterrupted(result);
    if (!runValues.witnesses && !runValues.list) {
      const { strengthenAssertions, withoutSourceEdits } = await import('../src/assertion-strength.mjs');
      if (runValues['suggest-assertions'] && result.evaluation === 'evaluated') {
        const started = Date.now();
        const assertionOptions = sinceRelated && !result.relatedTests?.wholeSuite
          ? { ...runValues, testProjects: sinceRelated.testProjects, testSpecs: sinceRelated.testSpecs }
          : runValues;
        result = await strengthenAssertions(realpathSync(project), result, assertionOptions);
        const suggestAssertionsMs = Date.now() - started;
        const timings = result.timings as Record<string, number> | undefined;
        result.timings = { ...timings, suggestAssertionsMs, totalMs: (timings?.totalMs ?? 0) + suggestAssertionsMs };
      } else if (runValues['suggest-assertions']) {
        const reason = result.evaluation === 'no_sites' ? 'no edit sites in the selected scope'
          : result.evaluation === 'baseline_error' ? 'baseline tests failed' : 'evaluation did not finish';
        result.assertionSuggestions = { checked: 0, suggested: 0, unsuggested: [], summary: `No assertion suggested: ${reason}.` };
      }
      withoutSourceEdits(result);
    }
    if (runValues['undo-changes'] && !runValues.list && !interruption.signal) {
      const { analyzeUndoneChangesAsync, withUndoneChanges } = await import('../src/change-undone.mjs');
      const { baselineRunSymbol } = await import('../src/analysis.mjs');
      if (result.evaluation !== 'baseline_error' && !result.sessionFailure) {
        const started = Date.now();
        const existingBaseline = (result as Record<PropertyKey, unknown>)[baselineRunSymbol] as Parameters<typeof analyzeUndoneChangesAsync>[2]['existingBaseline'];
        result = withUndoneChanges(result, await analyzeUndoneChangesAsync(project, files, { ...runValues, existingBaseline }));
        const undoChangesMs = Date.now() - started;
        const timings = result.timings as Record<string, number> | undefined;
        result.timings = { ...timings, undoChangesMs, totalMs: (timings?.totalMs ?? 0) + undoChangesMs };
      }
    }
    if (runValues.since && !runValues.list && !runValues.witnesses && !interruption.signal && result.evaluation === 'evaluated') {
      const { detectWeakenedTests } = await import('../src/weakened-tests.mjs');
      result = await detectWeakenedTests(project, result as AnalysisReport, runValues);
      if (!interruption.signal && result.weakened && result.weakened.unchecked > 0) {
        const limit = result.weakened.limit ?? result.weakened.checked;
        process.stderr.write(
          `Warning: Weakened-test check (--since) checked ${result.weakened.checked} of ${result.weakened.totalSurvivors} surviving mutant(s); ${result.weakened.unchecked} unchecked (limit ${limit}).\n`,
        );
      }
    }
    if (interruption.signal && result && !result.interrupted) result = asInterrupted(result);
    if (priorSurvivors && !runValues.list && result.evaluation !== 'baseline_error') {
      // The second stage of a two-stage run reports the verdict per edit across both stages.
      result = carryPriorSurvivors(result, priorSurvivors, { excludeRules: runValues['exclude-rule'] ?? [], killedKeys: runValues.skipKilledMap ?? null });
    }
    if (result.evaluation === 'baseline_error') {
      const { detectExternalTsconfigErrorHint } = await import('../src/since-related.mjs');
      const baselineText = [
        result.baseline?.statusReason,
        ...(result.baseline?.errors ?? []),
        result.baseline?.output,
      ].filter(Boolean).map(String).join('\n');
      const tsconfigHint = detectExternalTsconfigErrorHint(baselineText);
      const hints = changedScopeHints(changedScope, [
        ...(tsconfigHint ? [tsconfigHint] : []),
        ...(gitignoredExclusions.length
          ? detectGitignoreBaselineHints(result.baseline, gitignoredExclusions, runValues['copy-include'] ?? [])
          : []),
        ...detectSubdirProjectBaselineHints(result.baseline, project, rawFiles),
        ...detectTestSelectionBaselineHints(result.baseline, merged.files, runValues, result.relatedTests),
      ]);
      if (hints.length) {
        const mergedHints = [...new Set([...(result.baseline?.hints ?? []), ...hints])];
        result = { ...result, baseline: { status: result.baseline?.status ?? 'error', tests: result.baseline?.tests ?? 0, ...result.baseline, hints: mergedHints } };
      }
      const timeoutInReport = result.baseline?.status === 'timeout' && (format === 'text' || format === 'markdown');
      if (!timeoutInReport && (runValues.runner === 'e2e' || runValues.runner === 'playwright')) {
        process.stderr.write(`[tmt] ${browserBaselineSummary(result.baseline)}\n`);
      }
    }
    const hasAnalysisError = result.evaluation === 'baseline_error' ||
      (result.extraction ?? []).some((file) => file.path === 'diagnostic');
    const { addConfidence } = await import('../src/gap-confidence.mjs');
    addConfidence(result.diagnostics ?? []);
    // Called when the output is written. It records the findings as they are here, before a baseline is applied to them.
    const findings = result;
    // Only an unchanged source and the same suite can disambiguate a repeated snippet.
    const effectiveRunner = String(result.runner ?? runValues.runner ?? 'vitest');
    const effectiveMutators = String(result.mutators ?? runValues.mutators ?? 'targeted');
    const selection = {
      runner: effectiveRunner,
      mutators: effectiveMutators,
      config: runValues.config,
      test: runValues.test,
      project: runValues.project,
      spec: runValues.spec,
      copyExclude: runValues['copy-exclude'],
      copyInclude: runValues['copy-include'],
      related: Boolean(runValues.related),
      testSpecs: runValues.testSpecs,
      testProjects: runValues.testProjects,
    };
    const fileDigest = (file: string) => digestsAtStart.get(file);
    const scopeDigest = createScopeDigest(partialSelection, selection, fileDigest);
    // v0.18.0 used the eight-field selection even when config enabled related tests.
    const legacyRelated = runValues.related
      ? createScopeDigest(partialSelection, { ...selection, related: false }, fileDigest)
      : undefined;
    // v0.17.1 hashed raw options. Only omitted defaults and empty lists have equivalent spellings.
    const legacyByFile = new Map<string, string[]>();
    const legacyScopeDigests = scopeDigest ? (file: string) => {
      const digest = digestsAtStart.get(file);
      if (!digest) return undefined;
      const cached = legacyByFile.get(file);
      if (cached) return cached;
      const variants = (value: unknown) => Array.isArray(value) && value.length === 0 ? [undefined, value] : [value];
      const choices = [
        effectiveRunner === 'vitest' ? [undefined, effectiveRunner] : [effectiveRunner],
        effectiveMutators === 'targeted' ? [undefined, effectiveMutators] : [effectiveMutators],
        [runValues.config], variants(runValues.test), variants(runValues.project), [runValues.spec],
        variants(runValues['copy-exclude']), variants(runValues['copy-include']),
      ];
      const selections = choices.reduce<unknown[][]>((prefixes, values) =>
        prefixes.flatMap(prefix => values.map(value => [...prefix, value])), [[]]);
      const relatedHash = legacyRelated?.(file);
      const hashes = [...new Set([
        ...(relatedHash ? [relatedHash] : []),
        ...selections.map(selection => createHash('sha256').update(JSON.stringify(selection)).update(digest).digest('hex')),
      ])];
      legacyByFile.set(file, hashes);
      return hashes;
    } : undefined;
    const recordBaseline = (path: string): void => {
      // Any selection, the configured ones included, keeps the entries this run does not see.
      const partialInFile = partialRunSelection(runValues).length > 0;
      const isScopedRun = files.length > 0 || Boolean(runValues.exclude?.length) || partialInFile;
      let scopedFiles: Set<string> | null = null;
      if (isScopedRun) {
        const extracted = (findings.extraction ?? []).map((entry) => entry.file).filter((f): f is string => Boolean(f));
        const mutantFiles = (findings.mutants ?? []).map((m) => m.location?.file).filter((f): f is string => Boolean(f));
        scopedFiles = new Set([...files, ...extracted, ...mutantFiles]);
      }
      const written = writeBaseline(path, findings.diagnostics ?? [], {
        replace: runValues['replace-baseline'] === true,
        evaluation: findings.evaluation,
        scopedFiles,
        partialInFile,
        scopeDigest,
        legacyScopeDigests,
        ambiguousScope: partialSelection.length > 0,
        readSource: (relFile: string) => readFileSync(resolve(validated.root, relFile), 'utf8'),
      });
      for (const item of written.unrecorded ?? []) {
        const where = `${item.file || 'unknown file'}${item.line !== undefined ? `:${item.line}` : ''}`;
        const recorded = item.baselineLine !== undefined ? ` (recorded at line ${item.baselineLine})` : '';
        process.stderr.write(
          `Warning: The finding at ${where} was not recorded in ${path}, and baseline entry ${item.id}${recorded} was kept: this run covers only part of the file's findings (${partialSelection.join(', ')}), so the finding may be a different one with the same ID. Run without ${partialSelection.join(', ')} to record it.\n`,
        );
      }
      if (written.preserved) {
        process.stderr.write(
          `Baseline preserved (no edit sites in selected scope): kept ${written.stats.kept} existing finding(s) in ${path}. Pass --replace-baseline to clear it.\n`,
        );
      } else if (written.stats) {
        const { total, added, kept, removed } = written.stats;
        if (added > 0 || removed > 0 || runValues.progress) {
          process.stderr.write(
            `Baseline updated (${path}): ${total} finding(s) (${added} added, ${kept} kept, ${removed} removed).\n`,
          );
        }
      }
    };
    if (!runValues.list && baselineData) {
      // A run over part of the files' findings cannot tell which of several identical findings it sees.
      result = applyBaseline(result, baselineData, {
        scopeDigest,
        legacyScopeDigests,
        partialScope: partialSelection.length > 0,
        readSource: (relFile: string) => readFileSync(resolve(validated.root, relFile), 'utf8'),
      });
      if (result.suppressed?.ambiguous?.length) {
        for (const item of result.suppressed.ambiguous) {
          const where = `${item.file || 'unknown file'}${item.line !== undefined ? `:${item.line}` : ''}`;
          const recorded = item.baselineLine !== undefined ? ` recorded at line ${item.baselineLine}` : '';
          process.stderr.write(
            `Warning: Baseline entry ${item.id}${recorded} was not applied to ${where}: this run covers only part of the file's findings (${partialSelection.join(', ')}), and not every place this code occurs in it is recorded, so the finding may be a new one. Run without ${partialSelection.join(', ')}, or refresh the baseline with --write-baseline from such a run, to settle it.\n`,
          );
        }
      }
      if (result.suppressed?.mismatched?.length) {
        for (const item of result.suppressed.mismatched) {
          let difference = 'baseline metadata differed';
          if (item.expectedComparison !== item.actualComparison) {
            const expected = item.expectedComparison ? `expected "${item.expectedComparison}"` : 'different baseline metadata';
            const actual = item.actualComparison ? `found "${item.actualComparison}"` : 'current finding differed';
            difference = `${expected}, ${actual}`;
          } else if (item.expectedReplacement !== undefined) {
            difference = `expected replacement ${JSON.stringify(item.expectedReplacement)}, found ${JSON.stringify(item.actualReplacement)}`;
          }
          process.stderr.write(
            `Warning: Baseline entry ${item.id} (${item.file || 'unknown file'}) was not applied because ${difference}. Re-generate the baseline with --write-baseline to review and update suppressed entries.\n`,
          );
        }
      }
      if (result.suppressed?.migrated?.length) {
        process.stderr.write(
          `Note: ${result.suppressed.migrated.length} legacy baseline comparison entry(s) matched by expression and can be refreshed to the new comparison-scoped IDs with --write-baseline.\n`,
        );
      }
    }
    if (result.evaluation !== 'baseline_error') {
      if (runValues.runner !== 'node' && !runValues.list && !runValues.progress) {
        const instrumentedFailure = formatInstrumentedFailure(result.instrumented as Parameters<typeof formatInstrumentedFailure>[0]);
        if (instrumentedFailure) {
          process.stderr.write(`Warning: ${instrumentedFailure}\n`);
          const instHint = (result.instrumented as { hint?: unknown } | undefined)?.hint;
          if (typeof instHint === 'string' && instHint.trim()) {
            process.stderr.write(`Note: ${instrumentedLine(instHint)}\n`);
          }
        }
      }
      const extractedFiles = [...new Set<string>((result.extraction ?? []).filter((entry) => entry.path !== 'diagnostic' && entry.file).map((entry) => entry.file).filter((f): f is string => Boolean(f)))];
      const fileTexts: Array<[string, string]> = [];
      const uncheckedSql: Array<{ file: string; line: number }> = [];
      const sql = changedLines.size ? await import('../src/sql-templates.mjs') : null;
      for (const relFile of extractedFiles) {
        try {
          const text = readFileSync(resolve(validated.root, relFile), 'utf8');
          if (/tmt:ignore/i.test(text)) fileTexts.push([relFile, text]);
          const selected = changedLines.get(relFile);
          if (selected && sql) {
            for (const line of sql.uncheckedSqlLines(relFile, text, selected, runValues.dialect)) {
              uncheckedSql.push({ file: relFile, line: line as number });
            }
          }
        } catch {
          // Best-effort warning check only.
        }
      }
      if (uncheckedSql.length) {
        result = { ...result, uncheckedSql };
        for (const { file, line } of uncheckedSql) {
          const path = file.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
          process.stderr.write(`Warning: ${path}:${line}: changed SQL-like template. SQL predicates are not individually mutated.\n`);
        }
      }
      if (fileTexts.length) {
        const { KNOWN_RULE_NAMES_LOWER } = await import('../src/builtin-mutations.mjs');
        const partialScope = Boolean(runValues.lines?.length || runValues.since !== undefined || runValues.shard !== undefined || runValues['exclude-rule']?.length);
        for (const msg of collectReportUnusedTmtIgnores(fileTexts, result, {
          isListed: runValues.list === true,
          knownRules: KNOWN_RULE_NAMES_LOWER,
          partialScope,
        })) {
          process.stderr.write(`Warning: ${sanitizeText(msg)}\n`);
        }
        if (runValues['audit-ignores'] && !runValues.list) {
          for (const msg of collectAuditedKilledTmtIgnores(fileTexts, result)) {
            process.stderr.write(`Warning: ${sanitizeText(msg)}\n`);
          }
        }
      }
    }
    if (runValues.summary === 'by-function' && !runValues.list && Array.isArray(result?.mutants)) {
      const { summarizeByFunction } = await import('../src/function-summary.mjs');
      result = { ...result, functionSummary: summarizeByFunction(result, validated.root) };
    }
    if (!runValues.list && result.mutants?.length) {
      const sourceDigests: Record<string, string> = {};
      for (const m of result.mutants) {
        const relFile = m.location?.file;
        if (!relFile) continue;
        const posixFile = relFile.replaceAll('\\', '/');
        if (Object.hasOwn(sourceDigests, posixFile)) continue;
        try {
          const digest = digestOf(relFile);
          if (digestsAtStart.get(posixFile) === digest) sourceDigests[posixFile] = digest;
        } catch {}
      }
      if (Object.keys(sourceDigests).length) {
        result = { ...result, sourceDigests };
      }
    }
    if (!runValues.list && result && typeof result === 'object') {
      let toolVersion = '0.0.0';
      try {
        toolVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
      } catch {
        // Standalone test copies may omit package.json next to bin/tmt.mjs.
      }
      const runnerName = result.runner ?? runValues.runner ?? 'vitest';
      const isSourceRewrite = result.operatorExecution === 'source-rewrite' || runValues.audit === true;
      const defaultCapabilities = {
        toolVersion,
        runner: runnerName,
        operandRecording: !isSourceRewrite,
        thresholdSynthesis: !isSourceRewrite,
        reachability: !isSourceRewrite,
      };
      result = {
        ...result,
        capabilities: {
          ...defaultCapabilities,
          ...(result.capabilities ?? {}),
          toolVersion,
          runner: runnerName,
        },
      };
    }
    if (loadedConfig?.skippedCodeConfig) {
      result.configNotice = {
        skipped: loadedConfig.skippedCodeConfig,
        used: loadedConfig.source ?? 'default',
        recommendation: 'Provide a data-only targeted-mutation.config.json for matching --list previews.',
      };
    }
    // Everything the output needs is loaded here. From the check for a signal below to the end of the output nothing waits,
    // so the exit code, `gate`, `interrupted` and the baseline cannot disagree about a signal that arrives in between.
    const { countExercisedMutants, reportRecordsReachability } = await import('../src/exercise-gate.mjs');
    const sarif = format === 'sarif' || format === 'jsonl' || runValues['sarif-out'] ? await import('../src/sarif.mjs') : null;
    const todos = runValues['emit-todos'] ? await import('../src/explain.mjs') : null;
    const baselineOutput = !runValues.list && !interruption.signal && !hasAnalysisError && result.evaluation !== 'incomplete'
      ? runValues['write-baseline'] : undefined;
    const outputPaths: string[] = [];
    if (baselineOutput) outputPaths.push(baselineOutput);
    if (runValues['sarif-out']) outputPaths.push(runValues['sarif-out']);
    if (todos && runValues['emit-todos'] && (result.diagnostics?.length ?? 0) > 0) outputPaths.push(runValues['emit-todos']);
    if (runValues['json-out']) outputPaths.push(runValues['json-out']);
    for (const path of outputPaths) mkdirSync(dirname(path), { recursive: true });
    for (const path of outputPaths) assertWritable(path);
    // Yield one turn after synchronous output pre-checks so any pending SIGINT/SIGTERM is delivered before committing.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (interruption.signal && !result.interrupted) result = asInterrupted(result);
    const gateGapCount = countGateGaps(result.diagnostics, { ignoreLikelyEquivalent: runValues['ignore-likely-equivalent'] === true });
    const mutantsForGate = result.mutants ?? [];
    let hasReachability = true;
    let exercisedCount = 0;
    let statusBreakdown = '';
    if (!interruption.signal && !hasAnalysisError && !runValues.list && runValues['require-exercised']) {
      hasReachability = reportRecordsReachability(result);
      exercisedCount = countExercisedMutants(result);
      if (mutantsForGate.length > 0 && exercisedCount === 0) {
        const counts = new Map<string, number>();
        for (const m of mutantsForGate) {
          const status = m.status ?? 'unknown';
          counts.set(status, (counts.get(status) ?? 0) + 1);
        }
        statusBreakdown = [...counts].map(([status, count]) => `${count} ${status}`).join(', ');
      }
    }
    const gateDecision = evaluateAnalyzeGate({
      list: runValues.list === true,
      interruptedSignal: interruption.signal,
      hasAnalysisError,
      evaluation: result.evaluation,
      failOnGaps: runValues['fail-on-gaps'] !== false,
      requireExercised: runValues['require-exercised'] === true,
      ignoreLikelyEquivalent: runValues['ignore-likely-equivalent'] === true,
      gateGapCount,
      mutantCount: mutantsForGate.length,
      exercisedCount,
      hasReachability,
      runner: result.runner,
      statusBreakdown,
    });
    const computedExitCode = gateDecision.exitCode;
    const requireExercisedError = gateDecision.requireExercisedError;
    if (gateDecision.gate) {
      result.gate = gateDecision.gate;
    }
    // Set exitCode before writing stdout so an EPIPE on a closed downstream pipe preserves the gate/error code. Also a 0:
    // a configuration written as code may have set another one.
    process.exitCode = computedExitCode;
    logProgress(formatProgressSummary(result));
    const jsonPayload = (format === 'json' || runValues['json-out']) ? serializeReportJson(result, { compact: runValues['compact-json'] }) : null;
    let sarifPayload: string | null = null;
    if (sarif && (format === 'sarif' || runValues['sarif-out'])) {
      const { renderSarif, sarifUriPrefix } = sarif;
      const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
      sarifPayload = JSON.stringify(renderSarif(result, { version, uriPrefix: sarifUriPrefix(validated.root) }), null, 2);
    }
    let text: string;
    if (format === 'json') text = jsonPayload!;
    else if (sarif && format === 'jsonl') text = sarif.renderJsonl(result);
    else if (format === 'sarif') text = sarifPayload!;
    else if (format === 'markdown') text = renderMarkdown(result, { summaryOnly: runValues['markdown-summary'] === true });
    else text = renderText(result, { verbose: runValues.verbose === true, onlyGaps: runValues['only-gaps'] === true });

    const reports: Array<{ path: string; content: string; flag: 'w' | 'wx' }> = [];
    if (runValues['sarif-out']) reports.push({ path: runValues['sarif-out'], content: sarifPayload + '\n', flag: 'w' });
    if (todos && runValues['emit-todos']) {
      if ((result.diagnostics?.length ?? 0) === 0) {
        process.stderr.write(`Note: No test gaps reported; skipped creating ${runValues['emit-todos']}.\n`);
      } else {
        reports.push({ path: runValues['emit-todos'], content: todos.renderTodos(result, resolve(runValues['emit-todos']), validated.root), flag: 'wx' });
      }
    }
    // The last one, because it names the exit code: an error in writing another output changes that to 1.
    if (runValues['json-out']) reports.push({ path: runValues['json-out'], content: jsonPayload + '\n', flag: 'w' });
    // Before the reports, so that a baseline that cannot be read or written leaves none of them behind.
    if (baselineOutput && !interruption.signal) recordBaseline(baselineOutput);
    for (const { path, content, flag } of reports) writeFileSync(path, content, { encoding: 'utf8', flag });
    console.log(text);
    if (requireExercisedError) {
      process.stderr.write(requireExercisedError);
    }
    } finally {
      restoreGracefulSignal?.();
      process.off('SIGINT', onCliSigint);
      process.off('SIGTERM', onCliSigterm);
    }
  } else if (command === 'doctor') {
    const format = values.format ?? (process.stdout.isTTY === true ? 'text' : 'json');
    if (format !== 'text' && format !== 'json') throw new Error('Expected --format text|json for doctor');
    if (values.runner !== undefined && !['vitest', 'playwright', 'node', 'e2e'].includes(String(values.runner))) throw new Error('Expected --runner vitest|playwright|node|e2e');
    enablePreparedTypeScript();
    const { loadProjectConfig, mergeProjectConfig, resolveAnalyzePositionals, validateAndExpandInputs } = await import('../src/project-config.mjs');
    const { diagnoseProject, renderDoctor } = await import('../src/doctor.mjs');
    const { project, files } = resolveAnalyzePositionals(positionals, '.', values['no-config'] === true);
    // Only data is read here, as with --list: a configuration written as code does not run.
    const loaded = values['no-config'] ? null : await loadProjectConfig(project, { allowCodeConfig: false });
    const merged = mergeProjectConfig(loaded?.config, values, files, { sourceName: loaded?.source });
    const runnerWasSet = values.runner !== undefined || typeof loaded?.config?.runner === 'string';
    const validated = validateAndExpandInputs(project, merged.files, merged.values);
    const report = diagnoseProject(validated.root, validated.files, {
      ...merged.values, exclude: validated.exclude, test: validated.tests, projectArgument: project,
      testArguments: Array.isArray(values.test) ? values.test : [], configFromProject: merged.configSourcedKeys.has('config'),
      runner: runnerWasSet ? merged.values.runner as string : undefined,
    });
    console.log(format === 'json' ? JSON.stringify(report, null, 2) : renderDoctor(report));
  } else if (command === 'prototype' && positionals.length === 2) {
    enablePreparedTypeScript();
    const { runPrototype } = await import('../src/prototype.mjs');
    console.log(JSON.stringify(runPrototype(positionals[0], positionals[1], values), null, 2));
  } else if (['extract', 'analyze', 'doctor', 'explain', 'prototype'].includes(command)) {
    throw new Error(`Unexpected arguments for ${command}.\n\n${usage}`);
  } else {
    throw new Error(`Unknown command: ${command}\n\n${usage}`);
  }
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = interruption.signal ? signalExitCode(interruption.signal) : 1;
}
