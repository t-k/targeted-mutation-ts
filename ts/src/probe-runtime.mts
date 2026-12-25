import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';

interface ProbeTest {
  id: unknown;
  file: { projectName?: string | null; filepath: string };
  context: { onTestFinished: (finish: () => void) => void };
}

type CurrentTest = () => ProbeTest | null | undefined;

// The operands of a relational operator in the project's code. At run time they can be of any type.
type Comparable = string | number | bigint;

function safeCanonicalPath(path: string | undefined): string | undefined {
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

const trace = process.env.TMT_TRACE;
// Use the native module cache even when Vite evaluates or resets this module.
const writer = trace && createRequire(import.meta.url)('./trace-buffer.mjs').workerTraceWriter(
  trace, (test: ProbeTest, finish: () => void) => test.context.onTestFinished(finish), process.env.TMT_TRACE_SYNC === '1');
const active = process.env.TMT_ACTIVE_SITE;
const workspace = safeCanonicalPath(process.env.TMT_WORKSPACE) ?? '';
const vitestRequire = createRequire(process.env.TMT_VITEST_MANIFEST || (workspace ? resolve(workspace, 'package.json') : import.meta.url));
// Vitest 4's CommonJS entry throws. Load its ESM entry synchronously so CommonJS subjects can require the probe.
const manifest = process.env.TMT_VITEST_MANIFEST || vitestRequire.resolve('vitest/package.json');
const vitestPackage = vitestRequire(manifest);
const { TestRunner }: { TestRunner?: { getCurrentTest?: CurrentTest } } = vitestRequire(
  vitestPackage.module ? resolve(dirname(manifest), vitestPackage.module) : 'vitest');
const getCurrentTest: CurrentTest = TestRunner?.getCurrentTest ?? vitestRequire('vitest/suite').getCurrentTest;
const isSafeInteger = Number.isSafeInteger;
const timeOf = Date.prototype.getTime;

// An operand that is no safe integer, as text. A Date gives its own time, so `valueOf` is not called again; any
// other object, and long text, is not kept.
function keep(value: unknown): [string, string] | null {
  const type = typeof value;
  if (type === 'number' || type === 'bigint') return [type, String(value)];
  if (type === 'string') return (value as string).length > 256 ? null : [type, value as string];
  try {
    return type === 'object' && value !== null ? ['Date', String(timeOf.call(value as Date))] : null;
  } catch {
    return null;
  }
}

export function loaded(ids: unknown): void {
  if (writer) writer.write({ loaded: ids });
}

function testIdentity(test: ProbeTest | null | undefined) {
  return test ? {
    id: test.id, project: test.file.projectName ?? '', file: relative(workspace, safeCanonicalPath(test.file.filepath) ?? ''),
  } : null;
}

export function hit<T>(site: T): T {
  if (writer) {
    const test = getCurrentTest();
    writer.write({ hit: site, identity: testIdentity(test) }, test);
  }
  return site;
}

export function compare(site: string, original: string, replacement: string, lhs: Comparable, rhs: Comparable): boolean | undefined {
  const test = getCurrentTest();
  const identity = testIdentity(test);
  const safe = isSafeInteger(lhs) && isSafeInteger(rhs);
  const operator = site === active ? replacement : original;
  let result;
  try {
    switch (operator) {
      case '<': result = lhs < rhs; break;
      case '<=': result = lhs <= rhs; break;
      case '>': result = lhs > rhs; break;
      case '>=': result = lhs >= rhs; break;
    }
    return result;
  } finally {
    if (writer) {
      const values = safe ? null : [keep(lhs), keep(rhs)];
      writer.write({
        ...(safe && (Object.is(lhs, -0) || Object.is(rhs, -0)) ? { negativeZero: true } : {}),
        site, identity, operands: safe ? [lhs, rhs] : null, ...(values?.every(Boolean) ? { values } : {}), result: result ?? null, operator,
      }, test);
    }
  }
}
