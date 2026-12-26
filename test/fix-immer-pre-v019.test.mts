import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { vitestOutcome } from '../src/vitest.mjs';

function makeVitestProject(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'tmt-immer-pre-v019-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  return root;
}

test('P1-1: --concurrency 1 without globalSetup or user fileParallelism:false continues after an unclosable mutant timeout', async t => {
  const root = makeVitestProject(t);
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'src/work.js'), [
    'export function spin(n) {',
    '  let i = 0;',
    '  while (i < n) { i += 1; }',
    '  return i;',
    '}',
    'export function ok(x) {',
    '  return x >= 10;',
    '}',
  ].join('\n'));
  writeFileSync(join(root, 'test/work.test.js'), [
    'import { expect, test } from "vitest";',
    'import { spin, ok } from "../src/work.js";',
    'test("spin", () => { expect(spin(2)).toBe(2); });',
    'test("ok", () => { expect(ok(10)).toBe(true); expect(ok(9)).toBe(false); });',
  ].join('\n'));

  const report = await analyzeOperators(root, ['src/work.js'], {
    runner: 'vitest',
    mutators: 'targeted',
    concurrency: 1,
    timeout: 10,
  });
  assert.equal(report.sessionFailure, undefined);
  assert.equal(report.evaluation, 'evaluated');
  const okMutant = report.mutants.find(m => m.location.line === 7);
  assert.ok(okMutant, 'ok() mutant should be evaluated');
  assert.equal(okMutant.status, 'killed');
});

test('P2-1: describe-time runtime exception in Vitest source-rewrite / --audit is classified as killed matching warm session', async t => {
  // Unit test on vitestOutcome with fileErrors (runtime TypeError vs SyntaxError vs environmentError).
  const dir = mkdtempSync(join(tmpdir(), 'tmt-vitest-file-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportFile = join(dir, 'vitest.json');

  writeFileSync(reportFile, JSON.stringify({
    tests: [],
    modules: ['test/base.test.js'],
    errors: ['Cannot convert undefined or null to object'],
    fileErrors: [{ file: 'test/base.test.js', name: 'TypeError', message: 'Cannot convert undefined or null to object' }],
    timeout: false,
    reason: 'failed',
  }));
  const cmd = { report: reportFile, testsToRun: [], product: true, trial: true, timeout: 10_000, bail: true, vitestVersion: '4.1.12' } as unknown as Parameters<typeof vitestOutcome>[1];
  const runtimeKill = vitestOutcome(dir, cmd, { status: 1, stdout: '', stderr: '' });
  assert.equal(runtimeKill.status, 'failed');

  writeFileSync(reportFile, JSON.stringify({
    tests: [],
    modules: ['test/base.test.js'],
    errors: ['Unexpected token }'],
    fileErrors: [{ file: 'test/base.test.js', name: 'SyntaxError', message: 'Unexpected token }' }],
    timeout: false,
    reason: 'failed',
  }));
  const syntaxErr = vitestOutcome(dir, cmd, { status: 1, stdout: '', stderr: '' });
  assert.equal(syntaxErr.status, 'error');

  // End-to-end warm vs --audit agreement on a describe()-time runtime throw.
  const root = makeVitestProject(t);
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'src/proto.js'), [
    'export function checkProto(obj) {',
    '  const proto = Object.getPrototypeOf(obj);',
    '  if (proto === null) return true;',
    '  return Object.getPrototypeOf(proto) === null;',
    '}',
  ].join('\n'));
  writeFileSync(join(root, 'test/proto.test.js'), [
    'import { describe, expect, test } from "vitest";',
    'import { checkProto } from "../src/proto.js";',
    'describe("proto", () => {',
    '  const isPlain = checkProto(Object.create(null));',
    '  test("plain", () => { expect(isPlain).toBe(true); });',
    '});',
  ].join('\n'));

  const warm = await analyzeOperators(root, ['src/proto.js'], { runner: 'vitest', mutators: 'targeted', concurrency: 1 });
  const audit = await analyzeOperators(root, ['src/proto.js'], { runner: 'vitest', mutators: 'targeted', audit: true });
  assert.equal(warm.evaluation, 'evaluated');
  assert.equal(audit.evaluation, 'evaluated');
  const warmLine3 = warm.mutants.find(m => m.location.line === 3 && m.rule === 'equality-constant/v1' && m.replacement.includes('false'));
  const auditLine3 = audit.mutants.find(m => m.location.line === 3 && m.rule === 'equality-constant/v1' && m.replacement.includes('false'));
  assert.equal(warmLine3?.status, 'killed');
  assert.equal(auditLine3?.status, 'killed');
});
