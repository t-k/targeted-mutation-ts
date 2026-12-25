import { stripVTControlCharacters } from 'node:util';

// `--since` on Vitest starts with the test files that import the changed sources. Vitest finds them by following the
// static imports, so a test that reaches a source another way (a computed import, a child process, a file it reads) is
// not among them. The run is repeated with every test file whenever the related ones leave an edit without an answer.

export interface SinceRelatedOptions {
  since?: string;
  runner?: string;
  test?: string[];
  related?: boolean;
  'no-related'?: boolean;
  audit?: boolean;
  witnesses?: boolean;
  list?: boolean;
  checkpoint?: string;
  'undo-changes'?: boolean;
  [key: string]: unknown;
}

// Whether a run narrows itself. Any selection of tests the user made stands as it is, and so does `--no-related`.
// Left out are the runs that could not tell that a test is missing, or for which a second run costs more than it saves:
// - `--audit` and `--witnesses` do not record which edits the tests reach;
// - `--undo-changes` would report a change as untested when only an unrelated test covers it;
// - `--checkpoint` fingerprints the selected tests, so two selections in one run would keep discarding its records.
export function narrowsToRelated(options: SinceRelatedOptions): boolean {
  return options.since !== undefined &&
    (options.runner === undefined || options.runner === 'vitest') &&
    !options.test?.length && !options.related && !options['no-related'] &&
    !options.audit && !options.witnesses && !options.list &&
    options.checkpoint === undefined && !options['undo-changes'];
}

export interface RelatedSelection {
  test: string[];
  testSpecs: Array<{ project?: string; file: string }>;
  testProjects?: string[];
}

// What `resolveRelatedVitestSpecs` found, as options of an analysis. Null when it is no smaller than the whole suite.
export function relatedSelection({ tests, specs, total }: { tests: string[]; specs: Array<{ project?: string; file: string }>; total?: number }): RelatedSelection | null {
  if (!specs.length || (total !== undefined && specs.length >= total)) return null;
  const projects = specs.map(({ project }) => project).filter((name): name is string => Boolean(name));
  return { test: tests, testSpecs: specs, ...(projects.length === specs.length ? { testProjects: [...new Set(projects)] } : {}) };
}

import { isObservationInapplicableReason } from './targeted-gaps.mjs';

export interface NarrowedReport {
  evaluation?: string;
  interrupted?: boolean;
  operatorExecution?: string;
  baseline?: { status?: string };
  mutants?: Array<{ status?: string; statusReason?: string }>;
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

// Why the related test files are not enough to decide the run, or null when they are.
export function wholeSuiteReason(report: NarrowedReport): string | null {
  if (report.interrupted) return null;
  // The whole suite takes no less time, so a baseline that ran out of it would again.
  if (report.evaluation === 'baseline_error') return report.baseline?.status === 'timeout' ? null : 'the related test files do not pass on their own';
  if (report.evaluation !== 'evaluated') return null;
  const mutants = report.mutants ?? [];
  // An edit is also set aside when no related test gives its expression the kind of value it applies to.
  const open = mutants.filter(({ status, statusReason }) => status === 'unreached' || status === 'unevaluated' ||
    (status === 'ignored' && isObservationInapplicableReason(statusReason))).length;
  if (open) return `the related test files do not reach ${plural(open, 'edit')}`;
  // Without a session a survivor may be an edit that no related test reached.
  if (report.operatorExecution === 'source-rewrite' && mutants.some(({ status }) => status === 'survived')) {
    return 'this run cannot tell which edits the related test files reach';
  }
  return null;
}

export function detectExternalTsconfigErrorHint(detail: string): string | null {
  const missing = stripVTControlCharacters(detail).split(/\r?\n/).some(line =>
    /\b(?:tsconfig|TSConfckParseError)\b/i.test(line) &&
    /\b(?:ENOENT|failed to resolve|cannot find|not found|no such file or directory)\b/i.test(line));
  if (!missing) return null;
  return 'tsconfig.json extends or references a path outside the trial copy. Run from the workspace root so the trial copy includes the referenced configuration.';
}

// Whether a `--related` selection is wide or slow enough to warrant a narrowing warning.
// Avoids noisy warnings on fast, effectively narrowed suites (e.g. 36 of 200 test files resolved in <5s),
// while still warning when the selection is very large (>= 100 files), barely narrowed (>= 80% of suite),
// or when discovery itself was slow (>= 5s).
export function shouldWarnWideRelatedSelection({
  selectedCount,
  totalCount,
  durationMs,
}: {
  selectedCount: number;
  totalCount?: number;
  durationMs?: number;
}): boolean {
  if (selectedCount <= 20) return false;
  if (selectedCount >= 100) return true;
  if (Number.isFinite(durationMs) && durationMs! >= 5_000) return true;
  if (Number.isFinite(totalCount) && totalCount! > 0 && selectedCount / totalCount! >= 0.8) {
    return true;
  }
  return false;
}

export interface RelatedBaselineErrorOptions {
  mutators?: string;
  config?: string;
  test?: string[];
  copyExclude?: string[];
  copyInclude?: string[];
  exclude?: string[];
}

export function relatedResolutionBaselineError(error: unknown, options: RelatedBaselineErrorOptions = {}): Record<string, unknown> {
  const rawDetail = (error instanceof Error ? error.message : String(error ?? '')).trim() || 'Failed to resolve related Vitest tests';
  const lines = stripVTControlCharacters(rawDetail).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const summaryLine = (lines.find(line => /^\w*Error\b/i.test(line))
    ?? lines.find(line => /^failed to load config/i.test(line))
    ?? lines.find(line => !line.startsWith('at ')) ?? lines[0] ?? 'Failed to resolve related Vitest tests').slice(0, 300);
  const isTimeout = Boolean((error as { isTimeout?: boolean } | null)?.isTimeout) || /timed out/i.test(summaryLine);
  const tsconfigHint = detectExternalTsconfigErrorHint(rawDetail);
  return {
    schemaVersion: 1,
    runner: 'vitest',
    mutators: options.mutators ?? 'targeted',
    extraction: [],
    mutants: [],
    diagnostics: [],
    evaluation: 'baseline_error',
    baseline: {
      status: isTimeout ? 'timeout' : 'error',
      tests: 0,
      statusReason: summaryLine,
      errors: [summaryLine],
      output: rawDetail,
      ...(tsconfigHint ? { hints: [tsconfigHint] } : {}),
    },
    selection: {
      config: options.config,
      tests: options.test,
      copyExclude: options.copyExclude,
      ...(options.copyInclude?.length ? { copyInclude: options.copyInclude } : {}),
      ...(options.exclude?.length ? { exclude: options.exclude } : {}),
    },
  };
}
