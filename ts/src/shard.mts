import { readFileSync } from 'node:fs';
import { collectComparisons, matchComparisonSiteIgnore } from './analysis.mjs';
import { matchPriorKilled, tmtIgnoreLineSymbol } from './baseline.mjs';
import { prepareBuiltinSwitches, targetedOrBoundary } from './builtin-switches.mjs';
import { frontendExtension, selectScope, supportedExtensions, unsupportedSources } from './scope.mjs';
import { createTypeContext } from './type-equivalence.mjs';
import { canonicalPath, inside } from './vitest.mjs';
import { candidateKey } from './candidate-key.mjs';
import type { AnalysisOptions, ComparisonInputs } from './analysis.mjs';
import type { CreateTypeContextOptions } from './type-equivalence.mjs';
import type { CandidateLike, DiagnosticRecord, ExtractionRecord, PriorKilledEntry, SourceLocation } from './types.mjs';
export { candidateKey };

interface ListedCandidate extends CandidateLike {
  location: SourceLocation;
  priorKilled?: boolean;
  [tmtIgnoreLineSymbol]?: string;
}

// A rendered switch without its private fields; the listing names its rule itself.
type ListedSwitch = CandidateLike & { location: SourceLocation };

// The options of `analyze` that a listing reads. The command line passes all of them.
interface ListOptions {
  mutators?: string;
  shard?: unknown;
  sharding?: unknown;
  runner?: string;
  config?: string;
  test?: string[];
  dialect?: string;
  tsconfig?: string;
  exclude?: string[];
  'exclude-rule'?: string[];
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  'type-check'?: unknown;
  onTypeCheckWarning?: CreateTypeContextOptions['onWarning'];
  skipKilledMap?: Map<string, unknown> | null;
  [key: string]: unknown;
}

interface CandidateListing {
  schemaVersion: number;
  runner: string;
  mutators: string;
  extraction: ExtractionRecord[];
  mutants: ListedCandidate[];
  diagnostics: DiagnosticRecord[];
  evaluation: string;
  noSitesReason?: string;
  noSitesHint?: string;
  scannedFiles?: number;
  selection: Record<string, unknown>;
  dynamicEditsPossible?: boolean;
  shard?: ShardMeta;
  [derivedShardKeysSymbol]?: Set<string>;
  [key: string]: unknown;
}

export interface ShardSpec {
  index: number;
  total: number;
}

export interface ShardMeta extends ShardSpec {
  strategy: 'slice' | 'round-robin';
  totalCandidates: number;
  selectedCandidates: number;
}

export function parseShard(spec: unknown): ShardSpec | undefined {
  if (spec === undefined) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(String(spec).trim());
  if (!match) throw new Error(`Expected --shard K/N (0-based index / positive total), got: ${spec}`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 1 || index < 0 || index >= total) {
    throw new Error(`Invalid --shard ${spec}: require 0 <= K < N and N >= 1`);
  }
  return { index, total };
}

export function parseShardingStrategy(strategy: unknown): 'slice' | 'round-robin' {
  if (strategy === undefined) return 'slice';
  if (strategy !== 'slice' && strategy !== 'round-robin') {
    throw new Error(`Expected --sharding slice|round-robin, got: ${strategy}`);
  }
  return strategy;
}

export function selectShard<T>(items: T[], shard?: ShardSpec, strategy: 'slice' | 'round-robin' = 'slice'): { selected: T[]; meta: ShardMeta | undefined } {
  if (!shard) return { selected: items, meta: undefined };
  const { index, total } = shard;
  let selected: T[];
  if (strategy === 'round-robin') {
    selected = items.filter((_, i) => i % total === index);
  } else {
    const base = Math.floor(items.length / total);
    const rem = items.length % total;
    const start = index * base + Math.min(index, rem);
    const size = base + (index < rem ? 1 : 0);
    selected = items.slice(start, start + size);
  }
  return {
    selected,
    meta: {
      index,
      total,
      strategy,
      totalCandidates: items.length,
      selectedCandidates: selected.length,
    },
  };
}

// Code-unit order, so every machine of a CI matrix assigns the same candidates to a shard whatever its locale.
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// `api\\get.ts` and `api/get.ts` are one file: Windows and POSIX machines of one matrix must order it alike.
const orderedPath = (file: unknown): string => String(file ?? '').replaceAll('\\', '/');

export function candidateOrder(a: CandidateLike, b: CandidateLike): number {
  return compareText(orderedPath(a.location?.file), orderedPath(b.location?.file)) ||
    (a.location?.start ?? 0) - (b.location?.start ?? 0) ||
    (b.location?.end ?? 0) - (a.location?.end ?? 0) ||
    compareText(String(a.rule ?? a.mutatorName ?? ''), String(b.rule ?? b.mutatorName ?? '')) ||
    compareText(String(a.replacement ?? ''), String(b.replacement ?? ''));
}

export function noSitesHint(project: string, files: string[] | undefined, options: ListOptions): string | undefined {
  const unsupported = files && unsupportedSources.get(files);
  if (unsupported?.length && (!Array.isArray(options.lines) || !options.lines.length) && !options.since) {
    const extensions = [...new Set(unsupported.map(file => file.match(frontendExtension)![0].toLowerCase()))].sort();
    return `Found ${unsupported.length} unsupported file(s) (${extensions.join(', ')}). ${supportedExtensions}`;
  }
  if (!Array.isArray(options.lines) || !options.lines.length || options.since) return;
  const root = canonicalPath(project);
  let nearest: string | undefined;
  for (const spec of options.lines) {
    const match = /^(.*):(\d+)(?:-(\d+))?$/.exec(spec);
    if (!match) continue;
    const file = match[1];
    const from = Number(match[2]), to = Number(match[3] ?? from);
    let listing: CandidateListing;
    try {
      listing = listCandidates(root, [file], { ...options, lines: undefined, shard: undefined });
    } catch {
      continue;
    }
    const lines = [...new Set(listing.mutants.filter(m => m.status === 'listed').map(m => m.location.line))];
    const distance = (line: number) => Math.max(from - line, line - to, 0);
    lines.sort((a, b) => distance(a) - distance(b) || a - b);
    if (options.shard && lines.some(line => distance(line) === 0)) return 'Edit sites on the requested lines are assigned to another shard.';
    if (lines.length) nearest ??= `Nearest edit site(s) in ${file}: lines ${lines.slice(0, 2).join(', ')}.`;
  }
  return nearest;
}

// Preview all scoped mutation candidates without executing any test runner.
export function listCandidates(project: string, files: string[] | undefined, options: ListOptions = {}, inputs?: ComparisonInputs): CandidateListing {
  const root = canonicalPath(project);
  files ??= [];
  const profile = options.mutators ?? 'targeted';
  const shard = parseShard(options.shard);
  const strategy = parseShardingStrategy(options.sharding);

  const excludedRuleSet = new Set((options['exclude-rule'] ?? []).map((r: unknown) => String(r).trim()).filter(Boolean));
  const { subjects, extraction } = inputs ?? collectComparisons(root, files, { ...options, mutators: undefined } as AnalysisOptions);
  const boundaryKeys = new Set<string>();
  const candidates: ListedCandidate[] = [];
  const excludedComparisonParents: CandidateLike[] = [];
  const directivesByFile = new Map<string, Map<number, unknown>>();
  const derivedPossible = ['comparison-threshold/v1', 'comparison-margin/v1', 'comparison-value-threshold/v1'].some(rule => !excludedRuleSet.has(rule));
  let hasComparisonSites = false;
  for (const subject of subjects) {
    for (const site of subject.sites) {
      hasComparisonSites = true;
      if (excludedRuleSet.has(site.rule)) {
        if (derivedPossible && site.rule === 'comparison-boundary/v1') {
          excludedComparisonParents.push({
            location: site.location,
            rule: site.rule,
            edit: site.edit,
            replacement: site.replacement,
          });
        }
        continue;
      }
      boundaryKeys.add(`${site.location.file}:${site.edit[0]}:${site.replacement}`);
      const ignored = matchComparisonSiteIgnore(subject, site, site.rule, site.replacement, directivesByFile);
      candidates.push({
        id: site.id,
        site: site.id,
        rule: site.rule,
        location: site.location,
        operator: site.operator,
        original: site.original ?? site.operator,
        edit: site.edit,
        replacement: site.replacement,
        status: ignored !== undefined ? 'ignored' : 'listed',
        ...(ignored !== undefined ? { statusReason: ignored.reason, [tmtIgnoreLineSymbol]: ignored.key } : {}),
      });
    }
  }

  const scoped = inputs?.targets ?? selectScope(root, files, options);
  const targets = scoped.filter(subject => !frontendExtension.test(subject.file)).map(subject =>
    'input' in subject ? subject as ComparisonInputs['targets'][number] : { ...subject, input: readFileSync(inside(root, subject.file)) });
  const typeContext = options['type-check']
    ? createTypeContext(root, targets.map(t => t.file), {
      tsconfig: options.tsconfig,
      onWarning: options.onTypeCheckWarning,
      silent: options['type-check'] === 'auto',
    })
    : null;
  const { mutants: prepared } = prepareBuiltinSwitches(targets, {
    dialect: options.dialect,
    excludeRules: options['exclude-rule'],
    typeContext,
    targeted: true,
    ...(profile === 'targeted' ? { keep: targetedOrBoundary } : {}),
  });
  for (const mutant of prepared) {
    if (mutant.parametric) continue;
    if (mutant.operatorSwap && boundaryKeys.has(`${mutant.location.file}:${mutant.operatorSwap.join(':')}`)) continue;
    const { source: _source, operatorSwap: _swap, targeted: _targeted, ...rest } = mutant;
    candidates.push({
      ...(profile === 'full'
        ? { ...rest, rule: (rest.rule as string | undefined) ?? rest.mutatorName }
        : { id: rest.id, site: rest.id, rule: rest.mutatorName, ...rest as ListedSwitch, mutatorName: undefined }),
      status: mutant.status ?? 'listed',
    });
  }

  candidates.sort(candidateOrder);
  const { selected, meta } = selectShard(candidates, shard, strategy);
  const annotatedSelected = options.skipKilledMap
    ? selected.map(candidate => {
      if (candidate.status === 'ignored') return candidate;
      const prior = matchPriorKilled(options.skipKilledMap as Map<string, PriorKilledEntry>, candidate);
      return prior ? { ...candidate, priorKilled: true } : candidate;
    })
    : selected;

  excludedComparisonParents.sort(candidateOrder);
  const { selected: selectedDerivedParents } = selectShard(excludedComparisonParents, shard, strategy);
  const dynamicEditsPossible = derivedPossible && hasComparisonSites;
  const isNoSites = !(selected.length || selectedDerivedParents.length);
  const nonDiagnosticCount = extraction.filter(entry => entry.path !== 'diagnostic').length;
  const out: CandidateListing = {
    schemaVersion: 1,
    runner: options.runner ?? 'vitest',
    mutators: profile,
    extraction,
    mutants: annotatedSelected,
    diagnostics: [],
    evaluation: isNoSites ? 'no_sites' : 'listed',
    ...(isNoSites && scoped.length === 0 ? { noSitesReason: 'no-source-files' } : {}),
    ...(isNoSites && scoped.length > 0 && nonDiagnosticCount > 0 ? { scannedFiles: nonDiagnosticCount } : {}),
    selection: {
      config: options.config,
      tests: options.test,
      copyExclude: options['copy-exclude'],
      ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
      ...(options.exclude?.length ? { exclude: options.exclude } : {}),
    },
    ...(dynamicEditsPossible ? { dynamicEditsPossible: true } : {}),
    ...(meta ? { shard: meta } : {}),
  };
  if (selectedDerivedParents.length) {
    Object.defineProperty(out, derivedShardKeysSymbol, {
      value: new Set(selectedDerivedParents.map(candidateKey)),
      enumerable: false,
      configurable: true,
    });
  }
  const hint = isNoSites && noSitesHint(root, files, options);
  if (hint) out.noSitesHint = hint;
  return out;
}

const derivedShardKeysSymbol = Symbol.for('targeted-mutation-ts/derived-shard-keys');

export function computeShardSelection(project: string, files: string[] | undefined, options: ListOptions = {}, inputs?: ComparisonInputs): { keys: Set<string>; meta: ShardMeta | undefined; boundarySwapKeys?: Set<string>; derivedKeys?: Set<string> } | null {
  const shard = typeof options.shard === 'string' ? parseShard(options.shard) : options.shard as ShardSpec | undefined;
  if (!shard) return null;
  const listed = listCandidates(project, files, { ...options, shard: `${shard.index}/${shard.total}` }, inputs);
  const derivedKeys = listed[derivedShardKeysSymbol];
  const boundarySwapKeys = new Set(
    listed.mutants
      .filter(m => m.rule === 'comparison-boundary/v1')
      .map(m => `${m.location.file}:${m.edit![0]}:${m.replacement}`),
  );
  return {
    keys: new Set(listed.mutants.map(candidateKey)),
    meta: listed.shard,
    ...(boundarySwapKeys.size ? { boundarySwapKeys } : {}),
    ...(derivedKeys?.size ? { derivedKeys } : {}),
  };
}
