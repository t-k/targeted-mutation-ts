import { DEFAULT_CONTROL_BATCH_MAX, resolveControlBatchLimit } from './trial-control.mjs';
import { resolveVitestRecordingRoute } from './comparison-handoff.mjs';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { ByteSpan, DiagnosticRecord, ScopeSubject, SourceLocation } from './types.mjs';
import { canonicalPath, copyPathIsExcluded, isLinkedWorktree, nestedWorktreeOf, resolveCopyExclusions, resolveCopyInclusions } from './vitest.mjs';

export interface CheckpointOutcome {
  status: string;
  statusReason?: string;
  fallback?: unknown;
  warmServer?: boolean;
  tests?: unknown;
  reachedTests?: unknown[];
  uiDiffs?: unknown[];
  evidence?: string;
  diagnostic?: DiagnosticRecord;
  [key: string]: unknown;
}

interface CheckpointMetadata {
  sourceHash?: string;
  fixtureHash?: string;
  filesHash?: string;
  envHash?: string;
  optionsHash?: string;
  [key: string]: unknown;
}

interface CheckpointTrialLike {
  site?: string | { location?: Partial<SourceLocation> };
  location?: Partial<SourceLocation>;
  edit?: ByteSpan;
  rule?: string;
  mutatorName?: string;
  replacement?: string;
}

type CheckpointOptions = Record<string, unknown> & {
  test?: string[];
  config?: string;
  tsconfig?: string;
  spec?: string;
  'checkpoint-file'?: unknown;
  checkpointFiles?: unknown;
  'checkpoint-env'?: unknown;
  checkpointEnv?: unknown;
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  'worker-env'?: unknown[];
  project?: unknown[];
  testSpecs?: unknown[];
  exclude?: unknown[];
  lines?: unknown;
  since?: unknown;
  shard?: unknown;
  sharding?: unknown;
  mutators?: unknown;
  runner?: unknown;
  deterministic?: unknown;
  audit?: unknown;
  'displace-thresholds'?: unknown;
  'exclude-rule'?: unknown;
  'type-check'?: unknown;
  timeout?: unknown;
  'baseline-timeout'?: unknown;
  'baseline-workers'?: unknown;
  'isolated-trials'?: unknown;
  'playwright-locator-hints'?: unknown;
  'verify-trials'?: unknown;
  'sample-prior-killed'?: unknown;
};

type CheckpointTarget = Pick<ScopeSubject, 'file' | 'input'>;

const CHECKPOINT_VERSION = 1;
export const checkpointRestoredSymbol = Symbol.for('targeted-mutation-ts/checkpoint-restored');
const REUSABLE_STATUSES = new Set(['killed', 'survived', 'timeout', 'unreached']);
const CONTEXT_SOURCE_FILE_RE = /(?:\.(?:[cm]?[jt]s|[jt]sx|json)|^(?:package\.json|tsconfig(?:\.[^.]+)?\.json|(?:vite|vitest|playwright|e2e)(?:\.[^.]+)*\.config\.[cm]?[jt]s))$/i;
const CONTEXT_TOOL_STATE_DIRS = new Set([
  '.claude', '.codex', '.agents', '.cursor', '.vscode', '.idea', '.github', '.husky', '.changeset',
  '.next', '.nuxt', '.svelte-kit', '.astro', '.angular', '.turbo', '.cache', '.vite', '.parcel-cache',
  '.nyc_output', '.yarn', '.pnpm-store', '.vercel', '.wrangler', '.netlify', '.terraform',
]);
const HASH_CHUNK_BYTES = 64 * 1024;

let cachedToolVersion: string | undefined;
function toolVersion(): string {
  if (cachedToolVersion === undefined) {
    try {
      cachedToolVersion = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '');
    } catch {
      // A bare copy of bin/ and src/ has no manifest.
      cachedToolVersion = '';
    }
  }
  return cachedToolVersion!;
}

const normalizePathKey = (value: string): string => (process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value);
const PROTECTED_INPUT_NAME_RE = /^(?:package\.json|package-lock\.json|tsconfig(?:\.[^.]+)?\.json|targeted-mutation\.config\.(?:json|mjs)|(?:vite|vitest|playwright|e2e)(?:\.[^.]+)*\.config\.[cm]?[jt]s)$/i;
const SOURCE_OR_TEST_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;

function addProtectedPath(set: Set<string>, inodes: Set<string>, fullPath: string): void {
  set.add(normalizePathKey(fullPath));
  const st = statSync(fullPath, { throwIfNoEntry: false });
  if (st?.isFile()) inodes.add(`${st.dev}:${st.ino}`);
  if (existsSync(fullPath)) {
    try {
      set.add(normalizePathKey(canonicalPath(fullPath)));
    } catch {
      // Ignore unreadable path.
    }
  }
}

function resolveOutputPathKeys(options: CheckpointOptions = {}, targets: CheckpointTarget[] = [], root: string | null = null): Set<string> {
  const protectedKeys = new Set<string>();
  const protectedInodes = new Set<string>();
  if (root && existsSync(root)) {
    const canonicalRoot = canonicalPath(root);
    for (const target of targets ?? []) {
      if (target?.file) addProtectedPath(protectedKeys, protectedInodes, resolve(canonicalRoot, target.file));
    }
    for (const testFile of options.test ?? []) {
      if (testFile) addProtectedPath(protectedKeys, protectedInodes, resolve(canonicalRoot, testFile));
    }
    for (const optKey of ['config', 'tsconfig', 'spec'] as const) {
      const optVal = options[optKey];
      if (typeof optVal === 'string' && optVal.trim()) {
        addProtectedPath(protectedKeys, protectedInodes, resolve(canonicalRoot, optVal));
      }
    }
    for (const extraFile of normalizeDeclaredList(options['checkpoint-file'] ?? options.checkpointFiles)) {
      addProtectedPath(protectedKeys, protectedInodes, resolve(canonicalRoot, extraFile));
    }
  }
  const keys = new Set<string>();
  for (const flag of ['checkpoint', 'json-out', 'sarif-out', 'write-baseline']) {
    const raw = options[flag];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const abs = resolve(raw);
    const baseName = abs.split(/[\\/]/).at(-1) ?? '';
    if (PROTECTED_INPUT_NAME_RE.test(baseName) || SOURCE_OR_TEST_EXT_RE.test(baseName)) {
      throw new Error(`Refusing to use project input file as --${flag} output: ${raw}`);
    }
    const outStat = statSync(abs, { throwIfNoEntry: false });
    if (outStat?.isFile() && protectedInodes.has(`${outStat.dev}:${outStat.ino}`)) {
      throw new Error(`Refusing to use analysis input file as --${flag} output: ${raw}`);
    }
    const candidates = [abs];
    if (existsSync(abs)) {
      try {
        candidates.push(canonicalPath(abs));
      } catch {
        // Ignore unreadable paths; lexical absolute path is already checked.
      }
    } else {
      const parent = dirname(abs);
      if (existsSync(parent)) {
        try {
          candidates.push(resolve(canonicalPath(parent), relative(parent, abs)));
        } catch {
          // Ignore unreadable parent.
        }
      }
    }
    for (const candidate of candidates) {
      const key = normalizePathKey(candidate);
      if (protectedKeys.has(key)) {
        throw new Error(`Refusing to use analysis input file as --${flag} output: ${raw}`);
      }
      keys.add(key);
    }
  }
  return keys;
}

function hashFileStreaming(hasher: ReturnType<typeof createHash>, fullPath: string): void {
  const fd = openSync(fullPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let bytesRead: number;
    while ((bytesRead = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hasher.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
}

function collectProjectContextFiles(
  root: string,
  dir: string = root,
  out: { source: string[]; fixture: string[] } = { source: [], fixture: [] },
  exclusions: string[] = [],
  inclusions: string[] = [],
  ignoredOutputs: Set<string> = new Set(),
): { source: string[]; fixture: string[] } {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // What a trial copy holds can change what a test observes, so the context follows the copy
    // (`copyPathIsExcluded`): `src/build`, `.fixtures` and the like are part of it. The exceptions are the
    // directories tools keep their own state in, and the `coverage` a run rewrites at a package root.
    if (entry.isDirectory() && (CONTEXT_TOOL_STATE_DIRS.has(entry.name) ||
        (entry.name === 'coverage' && (dir === root || existsSync(resolve(dir, 'package.json')))))) continue;
    const full = resolve(dir, entry.name);
    if (ignoredOutputs.has(normalizePathKey(full))) continue;
    if (copyPathIsExcluded(root, full, exclusions, inclusions)) continue;
    // Not in the copy either (see `nestedWorktreeOf`): work in another checkout does not change this campaign.
    if (entry.isDirectory() && isLinkedWorktree(full) && nestedWorktreeOf(root, full, inclusions)) continue;
    if (entry.isDirectory()) {
      collectProjectContextFiles(root, full, out, exclusions, inclusions, ignoredOutputs);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      // A trial copy keeps a link as a link, so where it points is part of the context (see hashFileList).
      const rel = relative(root, full);
      if (CONTEXT_SOURCE_FILE_RE.test(entry.name)) {
        out.source.push(rel);
      } else {
        out.fixture.push(rel);
      }
    }
  }
  return out;
}

function normalizeDeclaredList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(v => String(v ?? '').trim()).filter(Boolean))].sort();
}

function hashFileList(canonicalRoot: string, relFiles: string[]): string {
  const hasher = createHash('sha256');
  for (const rel of relFiles) {
    hasher.update(rel.replaceAll(sep, '/'));
    hasher.update('\0');
    const full = resolve(canonicalRoot, rel);
    if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) {
      // The link text, then what it reaches: a file's content, or only the kind of entry. A linked directory is not
      // walked, which also keeps link cycles out; a link that leaves the project names its target here.
      hasher.update('symlink\0');
      hasher.update(readlinkSync(full));
      hasher.update('\0');
    }
    let st;
    try {
      st = statSync(full, { throwIfNoEntry: false });
    } catch {
      // A link cycle (ELOOP) and the like: the link text above is all there is to hash.
      st = null;
    }
    if (st === null) {
      hasher.update('unresolved\0');
    } else if (st?.isDirectory()) {
      hasher.update('directory\0');
    } else if (st?.isFile()) {
      hasher.update('file\0');
      hashFileStreaming(hasher, full);
    } else {
      hasher.update('missing\0');
    }
    hasher.update('\0');
  }
  return hasher.digest('hex');
}

// `--worker-env NAME=VALUE` entries as the name-template pairs in effect: the last entry for a name wins, and the
// order of different names does not matter.
function effectiveWorkerEnv(entries: unknown[]): Array<[string, string]> {
  const byName = new Map<string, string>();
  for (const entry of entries) {
    const text = String(entry);
    const split = text.indexOf('=');
    byName.set(split < 0 ? text : text.slice(0, split), split < 0 ? '' : text.slice(split + 1));
  }
  return [...byName].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function hashEnvKeys(envKeys: string[], env: NodeJS.ProcessEnv = process.env): string {
  const hasher = createHash('sha256');
  for (const key of envKeys) {
    hasher.update(key);
    hasher.update('\0');
    if (Object.hasOwn(env, key) && env[key] !== undefined) {
      hasher.update('1\0');
      hasher.update(String(env[key]));
    } else {
      hasher.update('0');
    }
    hasher.update('\0');
  }
  return hasher.digest('hex');
}

// Hash the source, test, config, and fixture files a trial copy holds under the project root (symbolic links by
// their target), the declared extra files, the declared environment keys (never stored in plaintext), and the
// options that decide outcomes, ignoring outputs owned by the same invocation. Nothing outside the project root is
// read unless declared with --checkpoint-file: installed dependencies under node_modules, sibling workspace packages,
// and a lockfile in a parent directory can change without invalidating stored outcomes.
export function computeCampaignContextDetails(
  targets: CheckpointTarget[],
  options: CheckpointOptions = {},
  root: string | null = null,
  env: NodeJS.ProcessEnv = process.env,
): { context: string; filesHash: string; sourceHash: string; fixtureHash: string; envHash: string; optionsHash: string } {
  const ignoredOutputs = resolveOutputPathKeys(options, targets, root);
  const declaredFiles = normalizeDeclaredList(options['checkpoint-file'] ?? options.checkpointFiles);
  const declaredEnvKeys = normalizeDeclaredList(options['checkpoint-env'] ?? options.checkpointEnv);
  let sourceHash;
  let fixtureHash;

  if (root && existsSync(root)) {
    const canonicalRoot = canonicalPath(root);
    const exclusions = options['copy-exclude']?.length
      ? resolveCopyExclusions(canonicalRoot, options['copy-exclude'], { onMissing: () => {} })
      : [];
    const inclusions = options['copy-include']?.length
      ? resolveCopyInclusions(canonicalRoot, options['copy-include'], { onMissing: () => {} })
      : [];
    const collected = collectProjectContextFiles(canonicalRoot, canonicalRoot, { source: [], fixture: [] }, exclusions, inclusions, ignoredOutputs);
    const sourceSet = new Set(collected.source);
    const fixtureSet = new Set(collected.fixture);
    for (const extra of declaredFiles) {
      const resolvedExtra = resolve(canonicalRoot, extra);
      const rel = relative(canonicalRoot, resolvedExtra);
      const normalizedRel = (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) ? resolvedExtra : rel;
      if (!sourceSet.has(normalizedRel)) fixtureSet.add(normalizedRel);
    }
    sourceHash = hashFileList(canonicalRoot, [...sourceSet].sort());
    fixtureHash = hashFileList(canonicalRoot, [...fixtureSet].sort());
  } else {
    const sourceHasher = createHash('sha256');
    const sortedTargets = [...targets].sort((a, b) => a.file.localeCompare(b.file));
    for (const target of sortedTargets) {
      sourceHasher.update(target.file);
      sourceHasher.update('\0');
      sourceHasher.update(target.input);
      sourceHasher.update('\0');
    }
    sourceHash = sourceHasher.digest('hex');
    fixtureHash = createHash('sha256').digest('hex');
  }
  const filesHash = createHash('sha256').update(sourceHash).update('\0').update(fixtureHash).digest('hex');
  const envHash = hashEnvKeys(declaredEnvKeys, env);

  const controlBatch = resolveControlBatchLimit(env);
  const optionsPayload = JSON.stringify({
    ...((options.runner ?? 'vitest') === 'vitest' && controlBatch !== DEFAULT_CONTROL_BATCH_MAX ? { controlBatch } : {}),
    // Another release can generate or decide the same edit differently, so its outcomes are not reused.
    toolVersion: toolVersion(),
    mutators: options.mutators ?? 'targeted',
    runner: options.runner ?? 'vitest',
    ...((options.runner ?? 'vitest') === 'vitest' && resolveVitestRecordingRoute(env) === 'separate' ? { vitestRecording: 'separate' } : {}),
    config: options.config ?? null,
    ...(options.project?.length ? { projects: options.project } : {}),
    test: options.test ?? null,
    ...(options.testSpecs?.length ? { testSpecs: options.testSpecs } : {}),
    lines: options.lines ?? null,
    since: options.since ?? null,
    shard: options.shard ?? null,
    sharding: options.sharding ?? 'slice',
    deterministic: options.runner !== 'node' && !!options.deterministic,
    ...(options.audit ? { audit: true } : {}),
    ...(options.spec ? { spec: options.spec } : {}),
    displaceThresholds: !!options['displace-thresholds'],
    excludeRules: options['exclude-rule'] ?? null,
    ...(options['type-check'] ? { typeCheck: true } : {}),
    ...(options.tsconfig ? { tsconfig: options.tsconfig } : {}),
    timeout: options.timeout ?? null,
    ...(options['baseline-timeout'] !== undefined ? { baselineTimeout: options['baseline-timeout'] } : {}),
    ...(options['baseline-workers'] !== undefined ? { baselineWorkers: options['baseline-workers'] } : {}),
    copyExclude: options['copy-exclude'] ?? null,
    ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
    ...(options.exclude?.length ? { exclude: options.exclude } : {}),
    ...(declaredFiles.length ? { checkpointFiles: declaredFiles } : {}),
    ...(declaredEnvKeys.length ? { checkpointEnv: declaredEnvKeys } : {}),
    isolatedTrials: !!options['isolated-trials'],
    // The suite runs under these per-copy variables, so another value can reach other code. Only the hash is stored.
    ...(options['worker-env']?.length ? { workerEnv: effectiveWorkerEnv(options['worker-env']) } : {}),
    ...(options['playwright-locator-hints'] ? { locatorHints: true } : {}),
    ...(options['verify-trials'] ? { verifyTrials: options['verify-trials'] } : {}),
    ...(options['sample-prior-killed'] ? { samplePriorKilled: options['sample-prior-killed'] } : {}),
  });
  const optionsHash = createHash('sha256').update(optionsPayload).digest('hex');
  const context = createHash('sha256')
    .update(filesHash).update('\0')
    .update(envHash).update('\0')
    .update(optionsHash)
    .digest('hex');
  return { context, filesHash, sourceHash, fixtureHash, envHash, optionsHash };
}

export function computeCampaignContext(targets: CheckpointTarget[], options: CheckpointOptions = {}, root: string | null = null): string {
  return computeCampaignContextDetails(targets, options, root).context;
}

export function checkpointKeyForTrial(trial: CheckpointTrialLike): string {
  const file = (typeof trial.site === 'object' ? trial.site?.location?.file : undefined) ?? trial.location?.file ?? '';
  const edit = trial.edit ?? [];
  const rule = trial.rule ?? trial.mutatorName ?? '';
  const replacement = trial.replacement ?? '';
  return `${file}:${edit[0]}:${edit[1]}:${rule}:${replacement}`;
}

export function openCheckpoint(path: string, context: string, metadata: CheckpointMetadata = {}, { overwrite = false }: { overwrite?: boolean } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const stored = new Map<string, CheckpointOutcome>();
  const appliedKeys = new Set<string>();
  const recordedKeys = new Set<string>();
  let reused = 0;
  let recorded = 0;
  let matched = false;
  let invalidationReason: string | null = null;
  let invalidationCategories: string[] = [];

  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8');
    if (raw.length > 0) {
      const lines = raw.split('\n');
      let validByteLength = 0;
      let sawFormat = false;
      let logContext: string | null = null;
      let logMetadata: CheckpointMetadata | null = null;
      let truncated = false;
      let missingTrailingNewline = !raw.endsWith('\n');
      const candidateOutcomes = new Map<string, CheckpointOutcome>();

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const isLast = i === lines.length - 1;
        if (!line.length && isLast) break;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          if (isLast && sawFormat) {
            truncated = true;
            missingTrailingNewline = false;
            break;
          }
          throw new Error(`Refusing to overwrite non-checkpoint file at ${path}`);
        }
        validByteLength += Buffer.byteLength(line, 'utf8') + (isLast ? 0 : 1);
        if (i === 0) {
          if (parsed.event !== 'format' || parsed.version !== CHECKPOINT_VERSION) {
            throw new Error(`Refusing to overwrite non-checkpoint file at ${path}`);
          }
          sawFormat = true;
        } else if (parsed.event === 'campaign_started' && typeof parsed.context === 'string') {
          logContext = parsed.context;
          logMetadata = parsed.metadata ?? null;
        } else if (parsed.event === 'outcome' && typeof parsed.key === 'string' && parsed.context === context &&
            parsed.outcome && REUSABLE_STATUSES.has(parsed.outcome.status)) {
          // Each line names the context it was produced under. Another run sharing the file may still append
          // after the header was rewritten for a different context, so the header alone does not vouch for a line.
          // Elapsed time belongs to the execution that produced this verdict.
          const { durationMs: _duration, ...outcome } = parsed.outcome;
          candidateOutcomes.set(parsed.key, outcome);
        }
      }

      if (sawFormat && logContext === context) {
        matched = true;
        if (truncated) {
          truncateSync(path, validByteLength);
        } else if (missingTrailingNewline) {
          appendFileSync(path, '\n', 'utf8');
        }
        for (const [k, v] of candidateOutcomes) {
          stored.set(k, v);
        }
        reused = stored.size;
      } else if (sawFormat && logContext !== null) {
        const categories: string[] = [];
        const labels: string[] = [];
        const hasGranular = Boolean(logMetadata?.sourceHash && metadata?.sourceHash && logMetadata?.fixtureHash && metadata?.fixtureHash);
        if (hasGranular && logMetadata) {
          if (logMetadata.sourceHash !== metadata.sourceHash) {
            categories.push('source');
            labels.push('source/config files');
          }
          if (logMetadata.fixtureHash !== metadata.fixtureHash) {
            categories.push('fixture');
            labels.push('fixture files');
          }
          if (logMetadata.envHash && metadata.envHash && logMetadata.envHash !== metadata.envHash) {
            categories.push('env');
            labels.push('environment variables');
          }
          if (logMetadata.optionsHash && metadata.optionsHash && logMetadata.optionsHash !== metadata.optionsHash) {
            categories.push('options');
            labels.push('analysis options');
          }
        } else {
          const prevFiles = logMetadata?.filesHash;
          const prevOptions = logMetadata?.optionsHash;
          const curFiles = metadata?.filesHash;
          const curOptions = metadata?.optionsHash;
          if (prevFiles && curFiles && prevFiles !== curFiles) {
            categories.push('files');
            labels.push('project files');
          }
          if (prevOptions && curOptions && prevOptions !== curOptions) {
            categories.push('options');
            labels.push('analysis options');
          }
        }
        invalidationCategories = categories;
        if (labels.length === 1) {
          invalidationReason = `${labels[0]} changed`;
        } else if (labels.length === 2) {
          invalidationReason = `${labels[0]} and ${labels[1]} changed`;
        } else if (labels.length > 2) {
          invalidationReason = `${labels.slice(0, -1).join(', ')}, and ${labels.at(-1)} changed`;
        } else {
          invalidationReason = 'campaign context changed';
        }
      }
    }
  }

  if (!matched) {
    const header = [
      JSON.stringify({ event: 'format', version: CHECKPOINT_VERSION }),
      JSON.stringify({ event: 'campaign_started', context, metadata }),
    ].join('\n') + '\n';
    writeFileSync(path, header, 'utf8');
  }

  return {
    path,
    context,
    matched,
    invalidationReason,
    invalidationCategories,
    get reused() { return reused; },
    get applied() { return appliedKeys.size; },
    get recorded() { return recorded; },
    has(key: string): boolean {
      return stored.has(key);
    },
    get(key: string): CheckpointOutcome | undefined {
      const hit = stored.get(key);
      if (hit && !recordedKeys.has(key)) appliedKeys.add(key);
      return hit;
    },
    record(key: string, outcome: CheckpointOutcome | null | undefined, diagnostic: DiagnosticRecord | undefined = undefined): boolean {
      if (!outcome || !REUSABLE_STATUSES.has(outcome.status)) return false;
      if (!overwrite && stored.has(key)) return false;
      const sanitized = {
        status: outcome.status,
        ...(outcome.statusReason ? { statusReason: outcome.statusReason } : {}),
        ...(outcome.fallback ? { fallback: outcome.fallback } : {}),
        ...(outcome.warmServer === true ? { warmServer: true } : {}),
        ...(outcome.tests ? { tests: outcome.tests } : {}),
        ...(outcome.reachedTests?.length ? { reachedTests: outcome.reachedTests } : {}),
        ...(outcome.uiDiffs?.length ? { uiDiffs: outcome.uiDiffs } : {}),
        ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
        ...(diagnostic ? { diagnostic } : {}),
      };
      appendFileSync(path, JSON.stringify({ event: 'outcome', key, context, outcome: sanitized }) + '\n', 'utf8');
      stored.set(key, sanitized);
      recordedKeys.add(key);
      recorded++;
      return true;
    },
    complete() {
      appendFileSync(path, JSON.stringify({ event: 'campaign_completed', context }) + '\n', 'utf8');
    },
    summary() {
      return {
        path,
        reused,
        applied: appliedKeys.size,
        recorded,
        resumed: matched,
        ...(invalidationReason ? { invalidationReason } : {}),
        ...(invalidationCategories.length ? { invalidationCategories } : {}),
      };
    },
  };
}
