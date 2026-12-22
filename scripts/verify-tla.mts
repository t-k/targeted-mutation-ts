import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TlaModelEntry {
  cfg: string;
  module: string;
  expect: 'pass' | 'violation';
  deadlock: boolean;
  violates?: string;
  reason?: string;
}

export interface TlaManifest {
  models: TlaModelEntry[];
}

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const TLA_DIR = resolve(ROOT, 'verification/tla');
export const MANIFEST_PATH = resolve(TLA_DIR, 'manifest.json');

const SAFE_FLAT_NAME = /^[A-Za-z0-9._-]+$/;

function isSafeFlatFile(name: string, ext: string): boolean {
  return Boolean(name) &&
    name.endsWith(ext) &&
    !name.includes('..') &&
    SAFE_FLAT_NAME.test(name);
}

export function cfgDisablesDeadlock(cfgContent: string): boolean {
  for (const rawLine of cfgContent.split(/\r?\n/)) {
    const line = rawLine.replace(/\\\*.*$/, '').trim();
    if (/^CHECK_DEADLOCK\s+FALSE\b/i.test(line)) return true;
  }
  return false;
}

export function validateTlaManifest(tlaDir: string = TLA_DIR, manifestPath: string = MANIFEST_PATH): {
  ok: boolean;
  errors: string[];
  models: TlaModelEntry[];
} {
  const errors: string[] = [];
  if (!existsSync(manifestPath)) {
    return { ok: false, errors: [`Missing TLA+ manifest: ${manifestPath}`], models: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`Invalid JSON in TLA+ manifest: ${err instanceof Error ? err.message : String(err)}`], models: [] };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as Partial<TlaManifest>).models)) {
    return { ok: false, errors: ['TLA+ manifest must be an object containing a "models" array'], models: [] };
  }

  const diskCfgs = new Set(readdirSync(tlaDir).filter(f => f.endsWith('.cfg')).sort());
  const seenCfgs = new Set<string>();
  const models: TlaModelEntry[] = [];

  for (const entry of (parsed as TlaManifest).models) {
    if (!entry || typeof entry !== 'object' || typeof entry.cfg !== 'string' || typeof entry.module !== 'string') {
      errors.push(`Invalid manifest entry: ${JSON.stringify(entry)}`);
      continue;
    }
    if (!isSafeFlatFile(entry.cfg, '.cfg')) {
      errors.push(`Unsafe or non-.cfg filename in manifest: ${entry.cfg}`);
      continue;
    }
    if (!isSafeFlatFile(entry.module, '.tla')) {
      errors.push(`Unsafe or non-.tla module filename in manifest: ${entry.module} (for ${entry.cfg})`);
      continue;
    }
    if (seenCfgs.has(entry.cfg)) {
      errors.push(`Duplicate cfg in manifest: ${entry.cfg}`);
    }
    seenCfgs.add(entry.cfg);

    const cfgPath = join(tlaDir, entry.cfg);
    const modPath = join(tlaDir, entry.module);
    if (!diskCfgs.has(entry.cfg) || !existsSync(cfgPath) || !lstatSync(cfgPath).isFile()) {
      errors.push(`Manifest cfg does not exist as a regular file on disk: ${entry.cfg}`);
    }
    if (!existsSync(modPath) || !lstatSync(modPath).isFile()) {
      errors.push(`Manifest module does not exist as a regular file on disk: ${entry.module} (for ${entry.cfg})`);
    }
    if (entry.expect !== 'pass' && entry.expect !== 'violation') {
      errors.push(`Invalid expect value for ${entry.cfg}: ${String(entry.expect)}`);
    } else if (entry.expect === 'violation' && (!entry.violates || typeof entry.violates !== 'string' || !entry.violates.trim())) {
      errors.push(`expect: "violation" requires a non-empty "violates" property name for ${entry.cfg}`);
    }
    if (typeof entry.deadlock !== 'boolean') {
      errors.push(`Missing boolean deadlock flag for ${entry.cfg}`);
    } else {
      if (existsSync(cfgPath) && lstatSync(cfgPath).isFile()) {
        const disabledInCfg = cfgDisablesDeadlock(readFileSync(cfgPath, 'utf8'));
        if (disabledInCfg && entry.deadlock === true) {
          errors.push(`Manifest marks deadlock: true for ${entry.cfg}, but the .cfg file sets CHECK_DEADLOCK FALSE`);
        }
      }
      if (entry.deadlock === false && (!entry.reason || typeof entry.reason !== 'string' || !entry.reason.trim())) {
        errors.push(`deadlock: false requires a non-empty reason for ${entry.cfg}`);
      }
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

export function evaluateTlcOutcome(entry: TlaModelEntry, code: number | null, output: string): { ok: boolean; detail: string } {
  if (entry.expect === 'pass') {
    const ok = code === 0 && output.includes('Model checking completed. No error has been found.');
    return { ok, detail: ok ? 'pass' : `expected pass, got exit ${code}` };
  }
  const target = entry.violates ?? '';
  if (target === 'Deadlock') {
    const ok = code === 11 && output.includes('Error: Deadlock reached.');
    return { ok, detail: ok ? 'expected deadlock (exit 11)' : `expected deadlock (exit 11), got exit ${code}` };
  }
  if (target === 'Temporal') {
    const ok = code === 13 && output.includes('Error: Temporal properties were violated.');
    return { ok, detail: ok ? 'expected temporal violation (exit 13)' : `expected temporal violation (exit 13), got exit ${code}` };
  }
  const expectedLine = `Error: Invariant ${target} is violated.`;
  const ok = code === 12 && output.includes(expectedLine);
  return {
    ok,
    detail: ok
      ? `expected violation of ${target} (exit 12)`
      : `expected "${expectedLine}" (exit 12), got exit ${code}`,
  };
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
    // Copy the target .tla/.cfg into an isolated temp dir so TLC v1.8.0's SpecTE / TTrace
    // files never pollute the repository working tree or collide across parallel runs.
    const cfgCopy = join(metaDir, entry.cfg);
    const modCopy = join(metaDir, entry.module);
    copyFileSync(join(TLA_DIR, entry.cfg), cfgCopy);
    copyFileSync(join(TLA_DIR, entry.module), modCopy);
    const args = [
      '-XX:+UseParallelGC',
      `-Djava.io.tmpdir=${metaDir}`,
      '-cp', jar,
      'tlc2.TLC',
      '-workers', '1',
      '-cleanup',
      '-metadir', metaDir,
      '-config', cfgCopy,
      ...(entry.deadlock ? [] : ['-deadlock']),
      modCopy,
    ];

    const child = spawn('java', args, { cwd: metaDir, stdio: ['ignore', 'pipe', 'pipe'] });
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
      const outcome = evaluateTlcOutcome(entry, code, combined);
      resolveResult({
        entry,
        ok: outcome.ok,
        durationMs,
        code,
        detail: outcome.detail,
        output: combined,
      });
    });
  });
}

function parseCliArgs(args: string[]): {
  checkManifestOnly: boolean;
  onlyFilter: string | null;
  concurrency: number;
} {
  let checkManifestOnly = false;
  let onlyFilter: string | null = null;
  let concurrency = Math.max(1, Math.min(availableParallelism(), 8));

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--check-manifest') {
      checkManifestOnly = true;
    } else if (arg === '--only') {
      const value = args[++i];
      if (!value || value.startsWith('-')) {
        throw new Error('--only requires a model name or substring');
      }
      onlyFilter = value;
    } else if (arg === '--jobs') {
      const raw = args[++i];
      const n = Number(raw);
      if (!raw || !Number.isInteger(n) || n <= 0) {
        throw new Error(`--jobs requires a positive integer, got: ${raw ?? '(missing)'}`);
      }
      concurrency = n;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { checkManifestOnly, onlyFilter, concurrency };
}

async function main(): Promise<void> {
  let parsedArgs: ReturnType<typeof parseCliArgs>;
  try {
    parsedArgs = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  const validation = validateTlaManifest();
  if (!validation.ok) {
    for (const err of validation.errors) process.stderr.write(`Error: ${err}\n`);
    process.exitCode = 1;
    return;
  }

  if (parsedArgs.checkManifestOnly) {
    process.stdout.write(`TLA+ manifest OK: ${validation.models.length} config(s) registered.\n`);
    return;
  }

  const jar = resolveTlaJar();
  const targets = parsedArgs.onlyFilter
    ? validation.models.filter(m => m.cfg.includes(parsedArgs.onlyFilter!) || m.module.includes(parsedArgs.onlyFilter!))
    : validation.models;
  if (targets.length === 0) {
    process.stderr.write(`Error: No TLA+ models matched --only ${parsedArgs.onlyFilter}\n`);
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
  await Promise.all(Array.from({ length: Math.min(parsedArgs.concurrency, targets.length) }, () => worker()));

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
