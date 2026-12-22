import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TlaModelEntry {
  cfg: string;
  module: string;
  expect: 'pass' | 'violation';
  deadlock: boolean;
  reason?: string;
}

export interface TlaManifest {
  models: TlaModelEntry[];
}

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const TLA_DIR = resolve(ROOT, 'verification/tla');
export const MANIFEST_PATH = resolve(TLA_DIR, 'manifest.json');

const VIOLATION_EXIT_CODES = new Set([10, 11, 12, 13]);
const VIOLATION_PATTERN = /Error: (?:Invariant .* is violated\.|Temporal properties were violated\.|Deadlock reached\.|Action property .* is violated\.)/;

export function validateTlaManifest(tlaDir: string = TLA_DIR, manifestPath: string = MANIFEST_PATH): {
  ok: boolean;
  errors: string[];
  models: TlaModelEntry[];
} {
  const errors: string[] = [];
  if (!existsSync(manifestPath)) {
    return { ok: false, errors: [`Missing TLA+ manifest: ${manifestPath}`], models: [] };
  }
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<TlaManifest>;
  if (!Array.isArray(raw.models)) {
    return { ok: false, errors: ['TLA+ manifest must contain a "models" array'], models: [] };
  }

  const diskCfgs = new Set(readdirSync(tlaDir).filter(f => f.endsWith('.cfg')).sort());
  const seenCfgs = new Set<string>();
  const models: TlaModelEntry[] = [];

  for (const entry of raw.models) {
    if (!entry || typeof entry.cfg !== 'string' || typeof entry.module !== 'string') {
      errors.push(`Invalid manifest entry: ${JSON.stringify(entry)}`);
      continue;
    }
    if (seenCfgs.has(entry.cfg)) {
      errors.push(`Duplicate cfg in manifest: ${entry.cfg}`);
    }
    seenCfgs.add(entry.cfg);

    if (!diskCfgs.has(entry.cfg)) {
      errors.push(`Manifest cfg does not exist on disk: ${entry.cfg}`);
    }
    if (!existsSync(join(tlaDir, entry.module))) {
      errors.push(`Manifest module does not exist on disk: ${entry.module} (for ${entry.cfg})`);
    }
    if (entry.expect !== 'pass' && entry.expect !== 'violation') {
      errors.push(`Invalid expect value for ${entry.cfg}: ${String(entry.expect)}`);
    }
    if (typeof entry.deadlock !== 'boolean') {
      errors.push(`Missing boolean deadlock flag for ${entry.cfg}`);
    } else if (entry.deadlock === false && (!entry.reason || !entry.reason.trim())) {
      errors.push(`deadlock: false requires a non-empty reason for ${entry.cfg}`);
    }
    models.push(entry);
  }

  for (const cfg of diskCfgs) {
    if (!seenCfgs.has(cfg)) {
      errors.push(`Unregistered TLA+ cfg file (add it to verification/tla/manifest.json): ${cfg}`);
    }
  }

  return { ok: errors.length === 0, errors, models };
}

function resolveTlaJar(): string {
  const candidates = [
    process.env.TLA2TOOLS_JAR,
    join(homedir(), '.agents/tools/issue-mece-agent/jars/tla2tools.jar'),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not locate tla2tools.jar. Set TLA2TOOLS_JAR or install it at ${join(homedir(), '.agents/tools/issue-mece-agent/jars/tla2tools.jar')}.`,
  );
}

interface TlcResult {
  entry: TlaModelEntry;
  ok: boolean;
  durationMs: number;
  code: number | null;
  detail: string;
  output: string;
}

function runTlc(jar: string, entry: TlaModelEntry): Promise<TlcResult> {
  return new Promise(resolveResult => {
    const start = Date.now();
    const metaDir = mkdtempSync(join(tmpdir(), 'tmt-tlc-'));
    const args = [
      '-XX:+UseParallelGC',
      '-cp', jar,
      'tlc2.TLC',
      '-workers', '1',
      '-cleanup',
      '-metadir', metaDir,
      '-config', join(TLA_DIR, entry.cfg),
      ...(entry.deadlock ? [] : ['-deadlock']),
      join(TLA_DIR, entry.module),
    ];

    const child = spawn('java', args, { cwd: TLA_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => {
      rmSync(metaDir, { recursive: true, force: true });
      resolveResult({
        entry,
        ok: false,
        durationMs: Date.now() - start,
        code: null,
        detail: `failed to spawn java: ${err.message}`,
        output: stdout + stderr,
      });
    });
    child.on('close', code => {
      rmSync(metaDir, { recursive: true, force: true });
      const combined = stdout + stderr;
      const durationMs = Date.now() - start;
      if (entry.expect === 'pass') {
        const ok = code === 0 && combined.includes('Model checking completed. No error has been found.');
        resolveResult({
          entry,
          ok,
          durationMs,
          code,
          detail: ok ? 'pass' : `expected pass, got exit ${code}`,
          output: combined,
        });
      } else {
        const ok = code !== null && VIOLATION_EXIT_CODES.has(code) && VIOLATION_PATTERN.test(combined);
        resolveResult({
          entry,
          ok,
          durationMs,
          code,
          detail: ok ? `expected violation (exit ${code})` : `expected TLC property/invariant violation, got exit ${code}`,
          output: combined,
        });
      }
    });
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const checkManifestOnly = args.includes('--check-manifest');
  const onlyIdx = args.indexOf('--only');
  const onlyFilter = onlyIdx >= 0 ? args[onlyIdx + 1] : null;
  const jobsIdx = args.indexOf('--jobs');
  const requestedJobs = jobsIdx >= 0 ? Number(args[jobsIdx + 1]) : NaN;
  const concurrency = Number.isInteger(requestedJobs) && requestedJobs > 0
    ? requestedJobs
    : Math.max(1, Math.min(availableParallelism(), 8));

  const validation = validateTlaManifest();
  if (!validation.ok) {
    for (const err of validation.errors) process.stderr.write(`Error: ${err}\n`);
    process.exitCode = 1;
    return;
  }

  if (checkManifestOnly) {
    process.stdout.write(`TLA+ manifest OK: ${validation.models.length} config(s) registered.\n`);
    return;
  }

  const jar = resolveTlaJar();
  const targets = onlyFilter
    ? validation.models.filter(m => m.cfg.includes(onlyFilter) || m.module.includes(onlyFilter))
    : validation.models;
  if (targets.length === 0) {
    process.stderr.write(`Error: No TLA+ models matched --only ${onlyFilter}\n`);
    process.exitCode = 1;
    return;
  }

  const t0 = Date.now();
  const results: TlcResult[] = new Array(targets.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      results[idx] = await runTlc(jar, targets[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));

  let failures = 0;
  let passed = 0;
  let expectedViolations = 0;
  for (const res of results) {
    if (res.ok) {
      if (res.entry.expect === 'violation') expectedViolations++;
      else passed++;
    } else {
      failures++;
      process.stderr.write(`\nFAIL ${res.entry.cfg} (${res.detail}, ${res.durationMs}ms)\n`);
      process.stderr.write(res.output.trim().split('\n').slice(-25).join('\n') + '\n');
    }
  }

  const totalSec = ((Date.now() - t0) / 1000).toFixed(1);
  process.stdout.write(
    `TLA+ verification: ${passed} passed, ${expectedViolations} expected violation(s), ${failures} failed (${targets.length} total in ${totalSec}s).\n`,
  );
  if (failures > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
