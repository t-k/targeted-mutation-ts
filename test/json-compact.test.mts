import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPriorSurvivorsFromReports } from '../src/baseline.mjs';
import { resolveExplainTarget } from '../src/explain.mjs';
import { compactReport, expandCompactReport, serializeReportJson } from '../src/json-compact.mjs';

const entry = { file: 'limit.test.mjs', name: 'eligibility' };

function check(report: object, repeated: boolean) {
  const original = structuredClone(report);
  const packed = compactReport(report);
  assert.notEqual(packed, report);
  const json = serializeReportJson(report, { compact: true });
  assert.equal(json, JSON.stringify(packed));
  const pretty = serializeReportJson(report, { compact: false });
  assert.equal(pretty, JSON.stringify(original, null, 2));
  assert.ok(Buffer.byteLength(json) <= Buffer.byteLength(pretty));
  if (repeated) assert.ok(json.length < pretty.length);
  const restored = expandCompactReport(JSON.parse(json));
  assert.deepEqual(restored, JSON.parse(JSON.stringify(original)));
  assert.deepEqual(expandCompactReport(packed), original);
  assert.equal(expandCompactReport(restored), restored);
  assert.deepEqual(report, original);
}

test('catalog order, normalized identity and shared references across sections', () => {
  const pool = [entry, 'eligibility', { ...entry, id: '1' }, { ...entry, project: 'p' },
    { ...entry, file: 'other' }, { ...entry, name: 'other' }];
  const report = { mutants: [{ reachedTests: [entry, pool[1]] }, { reachedTests: [] }],
    diagnostics: [{ reachedTests: [{ name: entry.name, file: entry.file }, ...pool.slice(2)] }] };
  assert.deepEqual(compactReport(report), { testCatalog: pool, mutants: [{ reachedTestIds: [0, 1] }, { reachedTestIds: [] }],
    diagnostics: [{ reachedTestIds: [0, 2, 3, 4, 5] }] });
  check(report, true);
  const large = { mutants: Array.from({ length: 100 }, () => ({ reachedTests: pool })) };
  assert.ok(serializeReportJson(large, { compact: true }).length < JSON.stringify(large).length / 3);
});

test('empty, missing and malformed references', () => {
  const empty = { mutants: [{ reachedTests: [] }, {}, null] };
  assert.deepEqual(compactReport(empty), empty);
  assert.equal(expandCompactReport(empty), empty);
  assert.deepEqual(expandCompactReport({ testCatalog: ['a', null, {}, 42, entry, { file: 'x' }, { name: 'x' }],
    mutants: [null, {}, { reachedTestIds: [0, 1, 2, 3, 4, 5, 6, 7, -1, 0.5, '0', null] }] }),
  { mutants: [null, {}, { reachedTests: ['a', entry] }] });
  assert.deepEqual(expandCompactReport({ testCatalog: [], diagnostics: [{ reachedTestIds: [] }] }),
    { diagnostics: [{ reachedTests: [] }] });
  for (const input of [null, 'text', 7, { testCatalog: {}, mutants: [] }]) {
    assert.equal(expandCompactReport(input), input);
  }
  const unchanged = { id: 1 };
  const mixed = { testCatalog: ['a'], mutants: [unchanged, { reachedTestIds: [0] }] };
  assert.equal(expandCompactReport(mixed).mutants[0], unchanged);
  const invalid = { testCatalog: ['a'], mutants: [1, { reachedTestIds: '0', id: 3 }] };
  assert.deepEqual(expandCompactReport(invalid), { mutants: [1, { id: 3 }] });
  assert.deepEqual(invalid.mutants[1], { reachedTestIds: '0', id: 3 });
  assert.equal(serializeReportJson(empty), JSON.stringify(empty, null, 2));
});

const unsupported = [null, undefined, 42, false, [], { name: 'x' }, { file: 'x' },
  { ...entry, id: null }, { ...entry, project: undefined }, { ...entry, project: 2 },
  { ...entry, extra: 'text' }, { ...entry, extra: 1 }, { ...entry, extra: 2 }];

test('unsupported entries preserve the entire row alongside compact rows', () => {
  const valid = [entry, { ...entry, id: '' }, { ...entry, project: '' }, { ...entry, id: '', project: '' }];
  const diagnostics = [...unsupported, new (class { file = 'a'; name = 'b'; })(), { ...entry, [Symbol()]: 1 }]
    .map(value => ({ reachedTests: ['inline', value] }));
  const report = { mutants: [{ reachedTests: valid }], diagnostics };
  const packed = compactReport(report);
  assert.deepEqual(packed, { testCatalog: valid, mutants: [{ reachedTestIds: [0, 1, 2, 3] }], diagnostics });
  assert.deepEqual(expandCompactReport(packed), report);
  assert.deepEqual(compactReport(packed), packed);
  const mixed = { ...packed, diagnostics: [{ reachedTests: ['inline'] }] };
  const copy = compactReport(mixed);
  assert.notEqual(copy, mixed);
  assert.deepEqual(copy, mixed);
  const conflict = { reachedTests: valid, reachedTestIds: [42] };
  assert.deepEqual(compactReport({ mutants: [conflict] }), { mutants: [conflict] });
  const plain = Object.assign(Object.create(null), entry);
  assert.deepEqual(compactReport({ mutants: [{ reachedTests: [plain] }] }).testCatalog, [plain]);
});

test('own inline tests win conflicts and only in-range integer references resolve', () => {
  const testCatalog = new Proxy(['a'], {
    get(target, key) {
      assert.ok(key === 'length' || key === '0');
      return Reflect.get(target, key);
    },
  });
  const inherited = Object.create({ reachedTestIds: [0] });
  const diagnostics = [{ reachedTests: ['keep'], reachedTestIds: [0] }, { reachedTests: null, reachedTestIds: false },
    inherited, { reachedTestIds: [-1, 0.5, 0, 1] }];
  assert.deepEqual(expandCompactReport({ testCatalog, diagnostics }),
    { diagnostics: [{ reachedTests: ['keep'] }, { reachedTests: null }, inherited, { reachedTests: ['a'] }] });
});

test('pairwise report cases and 150 deterministic round trips', () => {
  const rows = readFileSync(new URL('../verification/pict/json-compact.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
  for (const row of rows) {
    const [section, kind, count] = row.split('\t');
    const reachedTests = Array(count === 'empty' ? 0 : count === 'single' ? 1 : 2).fill(kind === 'string' ? 'a' : entry);
    check({ [section]: [{ reachedTests }] }, reachedTests.length > 1);
  }
  let seed = 2951;
  const pick = (n: number) => (seed = seed * 16807 % 2147483647) % n;
  for (let i = 0; i < 150; i++) {
    const pool = ['a', 'b', entry, { ...entry, project: String(i) }, ...unsupported];
    const entries = () => Array.from({ length: pick(8) }, (_, id) => pick(4) ?
      { id, reachedTests: Array.from({ length: pick(10) }, () => pool[pick(pool.length)]) } : { id });
    const report = { mutants: entries(), diagnostics: entries() };
    const tests = [...report.mutants, ...report.diagnostics].flatMap(row => row.reachedTests ?? []);
    check(report, new Set(tests).size < tests.length);
  }
});

test('compact stdout and file feed explain and prior kills', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'compact-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file: string, data: string) => writeFileSync(join(cwd, file), data);
  write('package.json', '{"type":"module"}');
  write('limit.mjs', 'export const eligible = n => n >= 10;');
  write(entry.file, `import test from 'node:test';
    import assert from 'node:assert/strict';
    import { eligible } from './limit.mjs';
    test('eligibility', () => { assert.equal(eligible(5), false); assert.equal(eligible(10), true); });`);
  const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 60000 });
  const args = ['analyze', '.', 'limit.mjs', '--runner', 'node', '--test', entry.file, '--no-fail-on-gaps', '--format', 'json'];
  const stdout = run(...args, '--compact-json', '--json-out', 'prior.json');
  assert.equal(stdout, readFileSync(join(cwd, 'prior.json'), 'utf8'));
  const report = JSON.parse(stdout);
  assert.equal(stdout.trim(), JSON.stringify(report));
  assert.ok(report.testCatalog.length);
  const survivor = report.mutants.find(m => m.status === 'survived');
  assert.ok(survivor.reachedTestIds.length);
  const expected = survivor.reachedTestIds.map(id => report.testCatalog[id]);
  assert.deepEqual(resolveExplainTarget(report, survivor.id).mutant?.reachedTests, expected);
  const prior = loadPriorSurvivorsFromReports([join(cwd, 'prior.json')], { root: cwd });
  const gaps = [...prior.values()].flatMap(item => item.diagnostics);
  assert.ok(gaps.length);
  assert.deepEqual(gaps[0].reachedTests, expected);
  assert.match(run('explain', survivor.id, '--from', 'prior.json'), /Reached by:[\s\S]*eligibility/);
  write('targeted-mutation.config.json', '{"compactJson":true}');
  const second = run(...args, '--skip-killed-from', 'prior.json');
  assert.equal(second.trim(), JSON.stringify(JSON.parse(second)));
  assert.ok(JSON.parse(second).mutants.some(m => m.evidence === 'prior-report'));
});

test('compactReport preserves reports that already contain reachedTestIds on any row', () => {
  const input = {
    mutants: [
      { id: 'm1', reachedTests: ['a'], reachedTestIds: [42] },
      { id: 'm2', reachedTests: ['b'] },
    ],
    diagnostics: [{ site: 'd1', reachedTests: ['b'] }],
  };
  const compacted = compactReport(input);
  assert.equal(compacted.testCatalog, undefined);
  assert.deepEqual(expandCompactReport(compacted), input);
});
