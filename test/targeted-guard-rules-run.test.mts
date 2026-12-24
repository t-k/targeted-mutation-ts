import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function analyzeProject(runner: string, files: Record<string, string>, ...args: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-guard-rules-'));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
    const run = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'subject.mjs', '--runner', runner, '--format', 'json', '--no-fail-on-gaps', ...args],
      { encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.evaluation, 'evaluated', run.stderr);
    return report;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// One function per outcome of each rule: `...Input` lacks the input, `...Assertion` has it and asserts nothing, `...Killed` is tested.
const subject = `export function guardInput(sig) { if (!verify(sig)) return null; return sig.body; }
export function guardAssertion(sig, log) { if (!verify(sig)) return log; return log; }
export function guardKilled(sig) { if (!verify(sig)) return null; return sig.body; }
const verify = (sig) => sig.ok;
export function catchInput(raw) { try { return JSON.parse(raw); } catch { return {}; } }
export function catchAssertion(raw) { try { return JSON.parse(raw); } catch (error) { return { error }; } }
export function catchKilled(raw) { try { return JSON.parse(raw); } catch { return {}; } }
export const rejectInput = (load) => load().catch(() => []);
export const rejectAssertion = (load) => load().catch(() => []);
export const rejectKilled = (load) => load().catch(() => []);
export function rethrowInput(run) { try { return run(); } catch (error) { throw error; } }
export const keyInput = (key, object) => key in object;
export const keyAssertion = (key, object) => key in object;
export const keyKilled = (key, object) => key in object;
export const entryInput = (map, key) => map.get(key) ? 'yes' : 'no';
export const entryAssertion = (map, key) => map.get(key) ? 'yes' : 'no';
export const entryKilled = (map, key) => map.get(key) ? 'yes' : 'no';
export const bareObject = (key, object) => key in object;
export const headers = (from, key) => from.get(key) ? 'yes' : 'no';
`;
const suite = (runner: string) => `${runner === 'vitest' ? "import { it } from 'vitest';" : "import { it } from 'node:test';"}
import assert from 'node:assert/strict';
import * as s from './subject.mjs';
const good = { ok: true, body: 'b' };
it('guard input', () => { assert.equal(s.guardInput(good), 'b'); });
it('guard assertion', () => { s.guardAssertion({ ok: false }, 1); assert.equal(s.guardAssertion(good, 1), 1); });
it('guard killed', () => { assert.equal(s.guardKilled(good), 'b'); assert.equal(s.guardKilled({ ok: false, body: 'b' }), null); });
it('catch input', () => { assert.deepEqual(s.catchInput('[1]'), [1]); });
it('catch assertion', () => { try { s.catchAssertion('{'); } catch {} });
it('catch killed', () => { assert.deepEqual(s.catchKilled('{'), {}); });
it('reject input', async () => { assert.deepEqual(await s.rejectInput(async () => [1]), [1]); });
it('reject assertion', async () => { await s.rejectAssertion(async () => { throw new Error('down'); }).catch(() => 0); });
it('reject killed', async () => { assert.deepEqual(await s.rejectKilled(async () => { throw new Error('down'); }), []); });
it('rethrow input', () => { assert.equal(s.rethrowInput(() => 1), 1); });
it('key input', () => { assert.equal(s.keyInput('a', { a: 1 }), true); assert.equal(s.keyInput('b', { a: 1 }), false); });
it('key assertion', () => { s.keyAssertion('constructor', { a: 1 }); });
it('key killed', () => { assert.equal(s.keyKilled('constructor', { a: 1 }), true); });
it('entry input', () => { assert.equal(s.entryInput(new Map([['a', 1]]), 'a'), 'yes'); assert.equal(s.entryInput(new Map(), 'a'), 'no'); });
it('entry assertion', () => { s.entryAssertion(new Map([['a', 0]]), 'a'); });
it('entry killed', () => { assert.equal(s.entryKilled(new Map([['a', 0]]), 'a'), 'no'); });
it('bare object', () => { assert.equal(s.bareObject('a', Object.assign(Object.create(null), { a: 1 })), true); });
it('headers', () => { assert.equal(s.headers({ get: () => 'v', has: () => true }, 'a'), 'yes'); });
`;

const newRules = ['guard-outcome/v1', 'catch-path/v1', 'own-key/v1'];
// The function a finding or edit is in, by its line.
const lines = subject.split('\n');
const functionAt = (line: number) => /(?:function|const) (\w+)/.exec(lines[line - 1])![1];

for (const runner of ['vitest', 'node']) {
  test(`${runner}: the new rules tell a missing input, a missing assertion and a killed edit apart`, () => {
    const report = analyzeProject(runner, {
      'subject.mjs': subject, 'package.json': '{"type":"module"}',
      'subject.test.mjs': suite(runner),
    });
    const kinds: Record<string, string> = {};
    for (const mutant of report.mutants.filter((m: any) => newRules.includes(m.mutatorName ?? m.rule))) {
      const gap = report.diagnostics.filter((d: any) => d.site === mutant.id);
      assert.ok(gap.length <= 1);
      const name = functionAt(mutant.location.line);
      assert.equal(kinds[name], undefined, `one edit in ${name}`);
      kinds[name] = gap[0]?.kind ?? mutant.status;
    }
    assert.deepEqual(kinds, {
      guardInput: 'INPUT GAP', guardAssertion: 'ASSERTION GAP', guardKilled: 'killed',
      catchInput: 'INPUT GAP', catchAssertion: 'ASSERTION GAP', catchKilled: 'killed',
      rejectInput: 'INPUT GAP', rejectAssertion: 'ASSERTION GAP', rejectKilled: 'killed', rethrowInput: 'INPUT GAP',
      keyInput: 'INPUT GAP', keyAssertion: 'ASSERTION GAP', keyKilled: 'killed',
      entryInput: 'INPUT GAP', entryAssertion: 'ASSERTION GAP', entryKilled: 'killed',
      bareObject: 'ignored', headers: 'ignored',
    });
    const reason = (name: string) => report.mutants.find((m: any) => m.status === 'ignored' && functionAt(m.location.line) === name).statusReason;
    assert.match(reason('bareObject'), /no prototype/);
    assert.match(reason('headers'), /on a Map/);
    const assertion = report.diagnostics.find((d: any) => functionAt(d.location.line) === 'catchAssertion');
    assert.deepEqual(assertion.example.operands, ['SyntaxError']);
    assert.deepEqual(assertion.tests.map((t: any) => t.name), ['catch assertion']);
  });

  test(`${runner}: replace-multiplicity/v1 is ignored for an imported regular expression and reported for text`, () => {
    const report = analyzeProject(runner, {
      'package.json': '{"type":"module"}',
      'rules.mjs': "export const GLOBAL = /a/g;\nexport const ONCE = /a/;\nexport const TEXT = 'a';\n",
      'subject.mjs': `import { GLOBAL, ONCE, TEXT } from './rules.mjs';
export const byGlobal = (s) => s.replace(GLOBAL, '');
export const byOnce = (s) => s.replace(ONCE, '');
export const byText = (s) => s.replace(TEXT, '');
`,
      'subject.test.mjs': `${runner === 'vitest' ? "import { it } from 'vitest';" : "import { it } from 'node:test';"}
import assert from 'node:assert/strict';
import { byGlobal, byOnce, byText } from './subject.mjs';
it('replaces', () => { assert.equal(byGlobal('xa'), 'x'); assert.equal(byOnce('xa'), 'x'); assert.equal(byText('xa'), 'x'); });
`,
    });
    const edits = Object.fromEntries(report.mutants.filter((m: any) => (m.mutatorName ?? m.rule) === 'replace-multiplicity/v1')
      .map((m: any) => [/\((\w+),/.exec(m.replacement)![1], m]));
    assert.equal(edits.GLOBAL.status, 'ignored');
    assert.match(edits.GLOBAL.statusReason, /regular expression/);
    // `node:test` runs an edit before it can tell, and `replaceAll` without the g flag always throws.
    assert.equal(edits.ONCE.status, runner === 'vitest' ? 'ignored' : 'killed');
    assert.equal(edits.TEXT.status, 'survived');
    assert.deepEqual(report.diagnostics.filter((d: any) => d.rule === 'replace-multiplicity/v1').map((d: any) => [d.kind, d.missing]),
      [['INPUT GAP', 'a test in which `s` contains the searched text more than once']]);
  });
}

test('full: a guard held at false is one finding', () => {
  const report = analyzeProject('vitest', {
    'package.json': '{"type":"module"}',
    'subject.mjs': 'export function f(user) { if (user.banned) return null; return user.name; }\n',
    'subject.test.mjs': "import { expect, it } from 'vitest';\nimport { f } from './subject.mjs';\nit('names', () => { expect(f({ name: 'a' })).toBe('a'); });\n",
  }, '--mutators', 'full');
  const edits = report.mutants.filter((m: any) => m.original === 'user.banned' && /false\)?$/.test(m.replacement));
  assert.deepEqual(edits.map((m: any) => [m.mutatorName, m.status, m.coveredBy?.rule]).sort(),
    [['ConditionalExpression', 'survived', 'guard-outcome/v1'], ['guard-outcome/v1', 'survived', undefined]]);
  assert.deepEqual(report.diagnostics.filter((d: any) => d.expression === 'user.banned').map((d: any) => [d.rule, d.kind]), [['guard-outcome/v1', 'INPUT GAP']]);
});
