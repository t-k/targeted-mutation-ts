import { stripVTControlCharacters } from 'node:util';
import { sanitizeText } from './config-schema.mjs';
import { browserStartupHints, runnerConfig } from './browser-diagnostics.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPath, copyEnvironment, inside, runnerPackage, runSupervisedCommand } from './vitest.mjs';

const supervisor = fileURLToPath(new URL('./runner-process.mjs', import.meta.url));
const noTests = 'No tests ran. Check whether the app dev server or service started and whether the test selection matched.';
const cacheHint = 'Missing or stale replay under --strict-cache. Run npx e2e run and commit .e2e/cache/, or use deterministic locators.';

interface Settings {
  tests?: string[];
  projects?: string[];
  config?: string;
  timeout: number;
  signal?: AbortSignal;
  bail: boolean;
  isBaseline?: boolean;
}

function lastObject(stdout: string) {
  // Service logs may precede a pretty-printed JSON report.
  const end = stdout.lastIndexOf('}');
  let depth = 0;
  let quoted = false;
  for (let i = end; i >= 0; i--) {
    if (stdout[i] === '"') {
      let start = i;
      while (stdout[start - 1] === '\\') start--;
      if ((i - start) % 2 === 0) quoted = !quoted;
    }
    if (quoted) continue;
    if (stdout[i] === '}') depth++;
    if (stdout[i] === '{' && --depth === 0) return { start: i, end: end + 1 };
  }
}

const startupHint = "Set app.command.log (e.g. '.e2e/logs/app.log') and app.command.startupTimeout in e2e.config.ts to inspect startup output.";
const serverStartupHint = "Set log (e.g. '.e2e/logs/app.log') and startupTimeout in server({ ... }) (or app.command.log / app.command.startupTimeout) in e2e.config.ts to inspect startup output.";
const APP_EXITED_EARLY = /\b(?:exited\s+with\s+(?:code|status|signal)\b|process\s+exited\b|exited\s+before\s+becoming\s+ready\b|terminated\s+with\s+(?:code|status|signal)\b|crashed\s+before\s+becoming\s+ready\b)/i;

function isAppEarlyExit(error: { code?: string; message?: string }): boolean {
  return error.code === 'APP_UNREACHABLE' && typeof error.message === 'string' && APP_EXITED_EARLY.test(error.message);
}

function startupHintFor(text: string): string {
  return /\bserver\s*\(/.test(text) ? serverStartupHint : startupHint;
}

export function parseE2eReport(json?: string, stdout = '', bail = false, workspace?: string, projectRoot = workspace, mutation = false) {
  const tests: { id: string; file: string; name: string; project?: string; failures?: string[]; status: string }[] = [];
  const errors: string[] = [];
  const aliases = new Set<string>();
  const hints: string[] = [];
  const finish = (status: string) => ({
    status, tests, errors: [...new Set(errors)].filter(message => !aliases.has(message)), hints, output: stdout, bailed: bail && status === 'failed',
    ...(status === 'error' || status === 'timeout' ? { statusReason: errors.find(message => !aliases.has(message)) ?? 'Invalid or incomplete e2e report' } : {}),
  });
  try {
    const span = lastObject(stdout);
    let fromStdout;
    if (span) {
      try {
        fromStdout = JSON.parse(stdout.slice(span.start, span.end));
        if (fromStdout?.schemaVersion !== undefined) stdout = stdout.slice(0, span.start) + stdout.slice(span.end);
      } catch (error) {
        if (json === undefined) throw error;
      }
    }
    const envelope = json === undefined ? fromStdout : JSON.parse(json);
    if (envelope?.schemaVersion !== 'report-1') throw new Error(`Unsupported e2e schemaVersion: ${envelope?.schemaVersion}`);
    const report = envelope.run;
    if (!Array.isArray(report?.results)) throw new Error('Missing e2e results');
    if (!Array.isArray(report.errors)) throw new Error('Invalid e2e run.errors');
    function record(error: { category?: string; code?: string; message?: string }) {
      if ((error.code === 'REPLAY_MISSING' || error.code === 'REPLAY_STALE') && !hints.length) hints.push(cacheHint);
      if (error.message && (error.category || error.code)) aliases.add(error.message);
      if (error.category && error.code && error.message) aliases.add(error.code + ': ' + error.message);
      errors.push([error.category, error.code, error.message].filter(Boolean).join(': ') || 'e2e error');
    }
    for (const error of report.errors) record(error);
    for (const group of report.serialGroups ?? []) {
      for (const attempt of group.attempts ?? []) {
        for (const member of attempt.members ?? []) if (member.error) record(member.error);
      }
    }
    const seen = new Set<string>();
    for (const result of report.results) {
      if (result.selected === false) continue;
      if (result.selected !== undefined && result.selected !== true) throw new Error('Invalid e2e selection');
      if (typeof result.id !== 'string' || !result.id || typeof result.file !== 'string' || !Array.isArray(result.titlePath)) {
        throw new Error('Invalid e2e result');
      }
      const key = JSON.stringify([result.targetId, result.file, result.id]);
      if (seen.has(key)) throw new Error('Duplicate e2e test identity');
      seen.add(key);
      const before = errors.length;
      for (const attempt of result.attempts ?? []) if (attempt.error) record(attempt.error);
      tests.push({ id: result.id, file: workspace && projectRoot ? relative(workspace, resolve(projectRoot, result.file)) : result.file,
        ...(errors.length > before ? { failures: errors.slice(before) } : {}),
        name: result.titlePath.join(' > '), project: result.targetId, status: result.status === 'timed-out' ? 'failed' : result.status });
    }
    if (report.errors.length || hints.length) {
      const unreachable = mutation && !hints.length && report.errors.length &&
        report.errors.every((error: { code?: string; message?: string }) => error.code === 'APP_UNREACHABLE' && !isAppEarlyExit(error));
      if (report.errors.some((error: { code?: string }) => error.code === 'APP_UNREACHABLE')) {
        hints.push(startupHintFor([stdout, ...errors].join('\n')));
      }
      return finish(unreachable ? 'timeout' : 'error');
    }
    if (bail && tests.some(t => t.status === 'failed')) {
      for (const test of tests) if (test.status === 'interrupted') test.status = 'skipped';
    }
    if (tests.some(t => !['passed', 'failed', 'skipped'].includes(t.status))) {
      errors.push('Unstable or incomplete e2e test results');
      return finish('error');
    }
    if (report.status === 'failed' && report.exitCode === 1 && tests.some(t => t.status === 'failed')) return finish('failed');
    if (report.status === 'passed' && report.exitCode === 0 && tests.some(t => t.status === 'passed') && !tests.some(t => t.status === 'failed')) return finish('passed');
    if (!errors.length) errors.push(tests.some(t => t.status !== 'skipped') ? 'No passing tests or inconsistent e2e report' : noTests);
  } catch (error) {
    errors.push(`Invalid e2e JSON report: ${String(error)}`);
  }
  return finish('error');
}

export function createE2eRunner(root: string, asynchronous: boolean, config?: string) {
  const manifest = runnerPackage(root, 'e2e', config);
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  const entry = typeof bin === 'string' ? bin : bin?.e2e;
  if (typeof entry !== 'string' || !entry) throw new Error('Missing e2e binary in e2e/package.json');
  const binary = resolve(dirname(manifest), entry);
  return (workspace: string, temp: string, settings: Settings) => runE2eTrial(workspace, temp, binary, settings, asynchronous);
}

export function runE2eTrial(workspace: string, temp: string, binary: string, settings: Settings, asynchronous: boolean) {
  const { tests = [], projects = [], config, timeout, signal, bail } = settings;
  workspace = canonicalPath(workspace);
  const files = tests.map(file => inside(workspace, file));
  const configArgs = config ? ['--config', inside(workspace, config)] : [];
  const projectRoot = config ? dirname(configArgs[1]) : workspace;
  const output = mkdtempSync(resolve(projectRoot, '.tmt-e2e-report-'));
  const cleanup = () => rmSync(output, { recursive: true, force: true });
  const command = {
    args: [supervisor, resolve(temp, 'e2e.pid'), String(timeout), binary, 'run', ...files,
      '--reporter', 'json', '--output', output, '--strict-cache', '--retries', '0',
      ...(bail ? ['--max-failures', '1'] : []), ...configArgs, ...projects.flatMap(id => ['--target', id])],
    options: { cwd: workspace, env: { ...process.env, ...copyEnvironment(temp), CI: '1', E2E_TELEMETRY_DISABLED: '1' }, encoding: 'utf8' as const, timeout: timeout + 5000, maxBuffer: 4 * 1024 * 1024 },
  };
  const outcome = ({ status, stdout, stderr, error }: { status: number | null; stdout: string; stderr: string; error?: Error }) => {
    const path = resolve(output, 'report.json');
    const json = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    const result = parseE2eReport(json, stdout, bail, workspace, projectRoot, !settings.isBaseline);
    // The parser removes only successfully decoded schema envelopes from stdout.
    const missing = json === undefined && result.output === stdout;
    const logs = [result.output, stderr].filter(Boolean);
    result.output = logs.join('\n');
    const timedOut = result.status === 'timeout' || status === 124 || (error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    if (timedOut || result.status === 'error') {
      const startupTimeout = timedOut && (missing || result.statusReason === noTests);
      if (timedOut && missing) result.errors = [];
      const reason = startupTimeout
        ? 'e2e timed out before any tests ran. The app dev server or service may have failed to start.'
        : result.statusReason ?? 'e2e timed out during the test run.';
      const combined = [result.output, ...result.errors].join('\n');
      result.hints.push(...browserStartupHints(workspace, projectRoot, combined, startupTimeout, { runner: 'e2e', config }));
      const hint = startupHintFor(combined) === serverStartupHint
        ? serverStartupHint
        : startupHintFor(runnerConfig(workspace, projectRoot, { runner: 'e2e', config }));
      if (hint === serverStartupHint) {
        const idx = result.hints.indexOf(startupHint);
        if (idx !== -1) result.hints[idx] = serverStartupHint;
      }
      if ((startupTimeout || result.output.includes('APP_UNREACHABLE')) && !result.hints.includes(startupHint) && !result.hints.includes(serverStartupHint)) {
        result.hints.push(hint);
      }
      const tail = logs.flatMap(log => stripVTControlCharacters(log).trimEnd().split(/\r?\n/).slice(-15).map(line => sanitizeText(line).slice(-1000)));
      result.output = tail.join('\n');
      if (result.errors[0] !== reason) result.errors.unshift(reason);
      if (error) result.errors.push(error.message);
      for (const line of tail) {
        const message = line.trim();
        if (message && !result.errors.some(existing => existing === message || existing.endsWith(': ' + message) || message.endsWith(': ' + existing))) {
          result.errors.push(message);
        }
      }
      return { ...result, status: timedOut ? 'timeout' : 'error', statusReason: reason };
    }
    if (error || status !== (result.status === 'passed' ? 0 : 1)) {
      return { ...result, status: 'error', statusReason: error?.message ?? result.statusReason ?? `e2e exited with ${status}` };
    }
    if (settings.isBaseline && result.status === 'passed' && files.length) {
      const selected = new Set(result.tests.filter(t => t.status === 'passed').map(t => resolve(workspace, t.file)));
      const missing = files.filter(file => !selected.has(file)).map(file => relative(workspace, file));
      if (missing.length) {
        const statusReason = `e2e baseline did not run --test files: ${missing.join(', ')}. Check whether each file matched the tests glob in your e2e config or all its tests were skipped.`;
        return { ...result, status: 'error', statusReason, errors: [statusReason] };
      }
    }
    return result;
  };
  if (asynchronous) return runSupervisedCommand(command, signal, 'e2e').then(outcome).finally(cleanup);
  try { return outcome(spawnSync(process.execPath, command.args, command.options)); }
  finally { cleanup(); }
}

// Budget half a typical five-second assertion wait until actual trial times are available.
export function e2eTrialEstimate(baselineMs: number): number {
  return baselineMs + 2500;
}
