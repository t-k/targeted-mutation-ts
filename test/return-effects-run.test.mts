import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';

const project = (runner: string) => ({
  'package.json': '{"type":"module"}',
  'tsconfig.json': '{"compilerOptions":{"strict":true,"target":"ESNext","module":"ESNext","moduleResolution":"Bundler"},"include":["*.ts"]}',
  'subject.ts': `interface CookieOptions { path: string; httpOnly?: boolean; secure?: boolean; maxAge?: number }
export interface Response { cookie(name: string, value: string, options: CookieOptions): void }
export function login(res: Response) { res.cookie('session', 'secret-token', { path: '/', httpOnly: true, secure: true }); }
export function logout(res: Response, age?: number) { res.cookie('session', '', { path: '/', maxAge: age }); }
export function visible(count: number, fallback: number) { return count || fallback; }
export function hidden(count: number) { const size = count || 1; return size >= 0 ? 'ok' : 'bad'; }
export function clock(count: number) { return (count || 1) * Date.now(); }
export function effect(count: number, log: (n: number) => void) { log(count || 1); }
`,
  'subject.test.ts': `${runner === 'vitest' ? "import { it } from 'vitest';" : "import { it } from 'node:test';"}
import assert from 'node:assert/strict';
import * as s from './subject.ts';
const wrap = (...args: [number, number]) => { const total = s.visible(...args); return () => total; };
it('sets a session cookie', () => { let options: any; s.login({ cookie(_n, _v, o) { options = o; } }); assert.equal(options.secure, true); });
it('clears a session cookie', () => { s.logout({ cookie() {} }); });
it('shows a count', () => { wrap(0, 7)(); });
it('hides a count', () => { assert.equal(s.hidden(0), 'ok'); });
it('reads the clock', () => { s.clock(0); });
it('logs', () => { s.effect(0, () => {}); });
`,
});

const run = promisify(execFile);
async function analyzeProject(runner: string, args: string[] = [], format = 'json') {
  const root = mkdtempSync(join(tmpdir(), 'tmt-return-'));
  try {
    for (const [name, content] of Object.entries(project(runner))) writeFileSync(join(root, name), content);
    const { stdout } = await run(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'subject.ts', '--runner', runner, '--format', format, '--no-fail-on-gaps', ...args], { timeout: 120_000, maxBuffer: 1 << 26 });
    return format === 'json' ? JSON.parse(stdout) : stdout;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const lineOf = { login: 3, logout: 4, visible: 5, hidden: 6, clock: 7, effect: 8 };
const at = (report: any, name: keyof typeof lineOf, rule: string) => report.diagnostics.filter((gap: any) => gap.location.line === lineOf[name] && gap.rule === rule);

// Each case is a run of its own in its own directory.
describe('returned values and dropped options, end to end', { concurrency: 3 }, () => {
for (const runner of ['vitest', 'node']) {
  test(`${runner}: an option no test asserts on is named with the test`, async () => {
    const report = await analyzeProject(runner);
    const edits = report.mutants.filter((m: any) => m.rule === 'option-drop/v1').map((m: any) => [m.location.line, m.replacement, m.status]);
    assert.deepEqual(edits.map(([line, , status]: any[]) => [line, status]), [[3, 'survived'], [3, 'killed'], [4, 'survived']], JSON.stringify(edits));
    const [cookie] = at(report, 'login', 'option-drop/v1');
    assert.equal(cookie.kind, 'ASSERTION GAP');
    assert.equal(cookie.advice, '"sets a session cookie" passes without `httpOnly: true`: assert on what `res.cookie` does with it');
    const [age] = at(report, 'logout', 'option-drop/v1');
    assert.equal(age.kind, 'INPUT GAP');
    assert.ok(report.diagnostics.every((gap: any) => ['high', 'medium', 'low'].includes(gap.confidence) && gap.confidenceReason));
    assert.ok(!JSON.stringify(report.diagnostics.map(({ mutations, expression, ...gap }: any) => gap)).includes('secret-token'));
  });
}

for (const args of [[], ['--isolated-trials']]) {
  test(`vitest ${args[0] ?? 'in workers'}: the value a function returns decides the confidence`, async () => {
    const report = await analyzeProject('vitest', args);
    const of = (name: keyof typeof lineOf) => at(report, name, 'nullish-fallback/v1').map((gap: any) => [gap.returnValue?.status, gap.confidence]);
    // A run of its own has no run without the edit beside it, so it only tells that
    // nothing changed, and the recording alone cannot tell what `??` does here.
    assert.deepEqual(of('visible'), args.length ? [[undefined, 'low']] : [['changed', 'high']]);
    assert.deepEqual(of('hidden'), [['same', 'low']]);
    assert.deepEqual(of('clock'), [[undefined, 'medium']]);
    assert.deepEqual(of('effect'), [[undefined, 'medium']]);
    if (args.length) return;
    assert.deepEqual(at(report, 'visible', 'nullish-fallback/v1')[0].returnValue, { status: 'changed', function: 'visible',
      test: { file: 'subject.test.ts', name: 'shows a count' }, original: '7', edited: '0', call: 'visible(0, 7)' });
  });
}

test('the text report shows the changed value and why a finding is doubtful', async () => {
  const text = await analyzeProject('vitest', [], 'text');
  assert.match(text, /in `shows a count`, `visible` returns 0 instead of 7, and the test passes/);
  assert.match(text, /low confidence: the difference disappears inside the function: it returns the same with the edit \(side effects are not compared\)/);
});

test('--suggest-assertions turns a recorded call into an assertion where the test shows no value', async () => {
  const report = await analyzeProject('vitest', ['--suggest-assertions']);
  const [gap] = at(report, 'visible', 'nullish-fallback/v1');
  assert.equal(gap.suggestedTest, 'expect(visible(0, 7)).toBe(7)');
  assert.equal(gap.strengthens.test, 'shows a count');
  assert.equal(gap.confidence, 'high');
});
});
