import { realpathSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

// Keep test identities stable across copies, including names formatted with POSIX paths on Windows.
export function workspaceName(value: string, root: string, canonicalRoot: string): string {
  for (const path of canonicalRoot === root ? [root] : [root, canonicalRoot].sort((a, b) => b.length - a.length)) {
    if (!path) continue;
    for (const spelling of new Set([path, path.replaceAll('\\', '/'), path.replaceAll('/', '\\')])) {
      value = value.replaceAll(spelling, (match, offset) => {
        const prev = offset > 0 ? value[offset - 1] : '';
        const next = value[offset + match.length];
        const afterNext = value[offset + match.length + 1];
        const leftOk = !prev || /[\s,;:|("'\[{`<>=]/.test(prev);
        const rightOk = !next || /[\\/\s,;:|)"'\]}`<>]/.test(next) || (next === '.' && (!afterNext || /\s/.test(afterNext)));
        return leftOk && rightOk ? '<root>' : match;
      });
    }
  }
  return value;
}

interface ReportedError {
  code?: string;
  name?: string;
  message: string;
  actual?: unknown;
  expected?: unknown;
}

interface ReportedTest {
  id: string;
  fullName: string;
  project: { name: string };
  options: { retry?: unknown; repeats?: number; concurrent?: boolean };
  result(): { state: string; errors?: ReportedError[] };
  diagnostic(): { duration?: number } | undefined;
}

// The parts of Vitest's reported `TestModule` that are read here.
interface ReportedModule {
  moduleId: string;
  project: { name: string };
  children: {
    allTests(): Iterable<ReportedTest>;
    allSuites(): Iterable<{ errors(): ReportedError[]; task?: { result?: { hooks?: unknown } } }>;
  };
  task?: { result?: { hooks?: unknown } };
  errors(): ReportedError[];
  diagnostic?(): { collectDuration: number } | undefined;
}

interface TestOutcome {
  file?: unknown;
  name?: unknown;
  status?: string;
  failures?: unknown;
}

const primitive = (value: unknown): string | number | boolean | null | undefined => ['string', 'number', 'boolean'].includes(typeof value) || value === null ? value as string | number | boolean | null : undefined;
const vitestTimeoutMessage = /^(?:(?:Hook|Test) timed out in \d+ms(?: while waiting for [^\n]+)?\.\nIf this is a long-running|The (?:setup|teardown) phase of "around(?:Each|All)" hook timed out after \d+ms\.)/;

function safeCanonicalPath(path: string): string {
  if (typeof path !== 'string' || !path) return path;
  try {
    const resolved = realpathSync(path);
    if (process.platform !== 'win32') return resolved;
    const native = realpathSync.native(resolved);
    return !resolved.startsWith('\\\\') && native.startsWith('\\\\') ? resolved : native;
  } catch {
    return path;
  }
}

export function snapshotVitestRun(root: string, modules: Iterable<unknown>, unhandled: Iterable<unknown>, reason?: string) {
  const canonicalRoot = safeCanonicalPath(root);
  const errors = [...unhandled as Iterable<ReportedError>];
  // Keep unhandled errors distinct from collection and suite hook errors.
  const unhandledDetails = errors.map(({ name, code }) => ({ name: name ?? 'Error', code }));
  const moduleErrors = [];
  const fileErrors = [];
  const tests = [];
  const files = [];
  for (const module of modules as Iterable<ReportedModule>) {
    const file = relative(canonicalRoot, safeCanonicalPath(module.moduleId));
    files.push(file);
    const moduleTests = [...module.children.allTests()];
    const loadErrors = module.errors();
    const diag = module.diagnostic?.();
    // File-level `beforeAll` / `afterAll` failures also appear in `module.errors()`, even in 0-test files,
    // but only after collection completed (`collectDuration > 0`, `task.result.hooks`, or collected tests).
    const moduleHookError = Boolean(module.task?.result?.hooks);
    if (loadErrors.length && moduleTests.length === 0 && !moduleHookError && !(diag && diag.collectDuration > 0)) {
      moduleErrors.push(...loadErrors);
    }
    for (const err of loadErrors) fileErrors.push({ file, name: err?.name ?? 'Error', code: err?.code, message: String(err?.message ?? err), ...(moduleHookError ? { hook: true } : {}) });
    errors.push(...loadErrors);
    for (const suite of module.children.allSuites()) {
      const suiteErrors = suite.errors();
      const suiteHookError = Boolean(suite.task?.result?.hooks);
      for (const err of suiteErrors) fileErrors.push({ file, name: err?.name ?? 'Error', code: err?.code, message: String(err?.message ?? err), ...(suiteHookError ? { hook: true } : {}) });
      errors.push(...suiteErrors);
    }
    for (const test of moduleTests) {
      const result = test.result();
      tests.push({
        id: workspaceName(test.id, root, canonicalRoot), file,
        project: test.project.name, name: workspaceName(test.fullName, root, canonicalRoot), status: result.state,
        failures: result.errors?.map(error => error.message) ?? [],
        assertions: result.errors?.filter(error => error.name === 'AssertionError')
          .map(({ actual, expected, message }) => ({ actual: primitive(actual), expected: primitive(expected), message })),
        timeout: result.errors?.some(error => vitestTimeoutMessage.test(error.message ?? '')) ?? false,
        retry: test.options.retry ?? 0, repeats: test.options.repeats ?? 0,
        concurrent: test.options.concurrent ?? false,
      });
    }
  }
  const timeout = tests.some(test => test.timeout) || errors.some(error => vitestTimeoutMessage.test(error.message ?? ''));
  return { tests, modules: files, ...(unhandledDetails.length ? { unhandledDetails } : {}), errors: errors.map(error => error.message), moduleErrors: moduleErrors.map(error => error.message), fileErrors, timeout, reason };
}

// How long each test and each test file's collection took, for ordering later work by cost.
export function timeVitestRun(modules: Iterable<unknown>) {
  const tests: Record<string, number> = {};
  const collection: Record<string, number> = {};
  for (const module of modules as Iterable<ReportedModule>) {
    collection[JSON.stringify([module.project.name, module.moduleId])] = module.diagnostic!()?.collectDuration ?? 0;
    for (const test of module.children.allTests()) tests[test.id] = test.diagnostic()?.duration ?? 0;
  }
  return { tests, collection };
}

// A baseline report names what failed so the suite can be fixed without a second run.
export function failedTests(run: { tests?: readonly TestOutcome[] | null }, limit = 20) {
  return (run.tests ?? []).filter(test => test.status === 'failed').slice(0, limit).map(test => ({
    file: test.file, name: test.name, failures: ((test.failures ?? []) as unknown[]).slice(0, 5).map((failure: unknown) => String(failure).slice(0, 2000)),
  }));
}

export default class TmtReporter {
  onTestRunEnd(modules: Iterable<unknown>, unhandled: Iterable<unknown>, reason?: string) {
    const run = snapshotVitestRun(process.env.TMT_WORKSPACE!, modules, unhandled, reason);
    writeFileSync(process.env.TMT_REPORT!, JSON.stringify(run));
  }
}
