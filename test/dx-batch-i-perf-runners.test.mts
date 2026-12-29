import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { adaptiveTrialTimeoutSeconds } from '../src/node-test-instrumented.mjs';
import { e2eTrialEstimate } from '../src/e2e.mjs';
import { computeCampaignContextDetails } from '../src/checkpoint.mjs';
import { serializeSuiteSelection } from '../src/baseline.mjs';
import { completeAnalysis, makeAttempt } from '../src/analysis.mjs';
import { RewriteLane, copyEnvironment, createCopy } from '../src/vitest.mjs';
import { diagnoseProject } from '../src/doctor.mjs';
import { sessionPassThrough } from '../src/operator-analysis.mjs';

test('seeded bounds, monotonicity and checkpoint campaign identity', () => {
  let seed = 7123;
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const toolVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  for (let i = 0; i < 150; i++) {
    const ms = next() % 15000;
    const reached = next() % (ms + 1);
    const cap = adaptiveTrialTimeoutSeconds(undefined, ms);
    const limit = adaptiveTrialTimeoutSeconds(undefined, ms, reached);
    assert.equal(cap, Math.max(5, Math.min(60, Math.ceil(ms / 100))));
    assert.equal(limit, Math.min(cap, Math.max(5, Math.ceil((reached * 5 + 1000) / 1000))));
    assert.ok(limit <= adaptiveTrialTimeoutSeconds(undefined, ms, reached + 1));
    assert.equal(adaptiveTrialTimeoutSeconds(2, ms, reached), 2);
    assert.equal(e2eTrialEstimate(ms), ms + 2500);
    assert.ok(e2eTrialEstimate(ms + 1) >= e2eTrialEstimate(ms) && e2eTrialEstimate(ms) >= ms);
    const config = String(next());
    const hash = (project?: string[]) => computeCampaignContextDetails([], { config, project }, null, {}).optionsHash;
    const legacy = { toolVersion, mutators: 'targeted', runner: 'vitest', config, test: null, lines: null, since: null, shard: null, sharding: 'slice', deterministic: false, displaceThresholds: false, excludeRules: null, timeout: null, copyExclude: null, isolatedTrials: false };
    // An older checkpoint cannot tell whether a trial hook or fast-check overrides were active.
    const provisional = { afterFailedTrial: null, fastCheckSeed: null, fastCheckShrink: false, ...legacy };
    const defaults = { acceptedRounds: true, ...provisional };
    assert.notEqual(hash(), createHash('sha256').update(JSON.stringify(provisional)).digest('hex'));
    assert.equal(hash(), createHash('sha256').update(JSON.stringify(defaults)).digest('hex'));
    assert.notEqual(hash(), createHash('sha256').update(JSON.stringify(legacy)).digest('hex'));
    assert.equal(hash(), hash([]));
    assert.notEqual(hash([config]), hash([config, 'main']));
    assert.notEqual(serializeSuiteSelection({ project: [config] }), serializeSuiteSelection({ project: ['main'] }));
  }
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dx-i-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('rewrite lane restores bytes, matches fresh results and retires dirty or broken copies', async t => {
  const root = fixture(t);
  const input = Buffer.from('original\r\n');
  const subjects = ['a','b'].map(file => {
    writeFileSync(join(root, file), input);
    return { file, input, sites: [], digest: createHash('sha256').update(input).digest('hex') };
  });
  const lane = new RewriteLane();
  t.after(() => lane.dispose());
  let copies = 0;
  const paths = new Set<string>();
  const run = async (status, dirty, file, reuse) => {
    return makeAttempt(root, subjects, async (workspace, temp) => {
      if (reuse) paths.add(temp);
      assert.equal(readFileSync(join(workspace, file), 'utf8'), 'changed\r\n');
      assert.equal(existsSync(join(workspace, 'generated')), false);
      if (dirty) writeFileSync(join(workspace, 'generated'), 'dirty');
      if (status === 'throw') throw Error('runner exception');
      return { status };
    }, [], new Map(), { trial: sourceTrial(file),
      ...(reuse ? { lane, onCopy: () => copies++ } : {}) });
  };
  // PICT pairwise rows, followed by a clean run after each case.
  for (const row of ['passed no a','failed no a','timeout yes b','failed yes a','passed yes b','error no a','failed no b','timeout no a','error yes b']) {
    const [status, dirty, file] = row.split(' ');
    const before = copies;
    const actual = await run(status, dirty === 'yes', file, true);
    assert.equal(actual.status, (await run(status, dirty === 'yes', file, false)).status);
    const temp = [...paths].at(-1)!;
    const retired = dirty === 'yes' || ['timeout','error'].includes(status);
    assert.equal(existsSync(temp), !retired);
    if (!retired) assert.deepEqual(readFileSync(join(temp,'project',file)), input);
    await run('passed', false, 'a', true);
    assert.equal(copies, Math.max(1,before) + Number(retired));
  }
  await assert.rejects(run('throw', false, 'a', true), /runner exception/);
  assert.ok([...paths].every(path => !existsSync(path)));
  await run('passed', false, 'b', true);
  lane.dispose();
  assert.ok([...paths].every(path => !existsSync(path)));
  assert.deepEqual(readFileSync(join(root,'a')), input);
});

test('Vitest project selection reaches warm and audit runs', t => {
  const root = fixture(t);
  const modules = dirname(dirname(createRequire(import.meta.url).resolve('vitest/package.json')));
  symlinkSync(modules, join(root, 'node_modules'), 'dir');
  const project = ['main','other'];
  const log = join(fixture(t), 'vitest-paths');
  assert.deepEqual(sessionPassThrough({ project }), { project });
  writeFileSync(join(root,'package.json'), '{"type":"module"}');
  writeFileSync(join(root,'a.js'), 'export const f = x => x > 0;');
  writeFileSync(join(root,'a.test.js'), `
    import { test, expect } from 'vitest';
    import { appendFileSync } from 'node:fs';
    import { f } from './a.js';
    appendFileSync(${JSON.stringify(log)}, process.cwd() + '\\n');
    test('zero', () => expect(f(0)).toBe(false));
  `);
  writeFileSync(join(root,'vitest.config.js'), "export default {test:{projects:[{test:{name:'main'}},{test:{name:'other'}},{test:{name:'browser', browser:{enabled:true}}}]}}");
  const doctor = project => diagnoseProject(root, ['a.js'], { runner: 'vitest', project });
  assert.equal(doctor(['main']).warnings.some(w => w.code === 'vitest-browser'), false);
  assert.equal(doctor(['browser']).warnings.some(w => w.code === 'vitest-browser'), true);
  assert.equal(doctor(['*', '!browser']).warnings.some(w => w.code === 'vitest-browser'), false);
  assert.match(doctor(['main']).recommended.command, /--project main/);
  assert.ok(doctor(undefined).warnings.some(w => w.code === 'vitest-browser'));
  assert.ok(doctor([]).warnings.some(w => w.code === 'vitest-browser'));
  for (const pattern of ['BR*', '!other']) assert.ok(doctor([pattern]).warnings.some(w => w.code === 'vitest-browser'));
  writeFileSync(join(root,'vitest.config.js'), "export default {test:{projects:[{test:{name:'main'}},{test:{name:'other'}}]}}");
  for (const pattern of ['ma*', '!other']) {
    const report = JSON.parse(execFileSync(process.execPath, ['bin/tmt.mjs','analyze',root,'a.js','--project',pattern,'--test','a.test.js','--audit','--no-fail-on-gaps'], { encoding: 'utf8' }));
    assert.equal(report.baseline.tests, 1);
    assert.ok(report.mutants.some(m => m.status === 'killed'));
  }
  const args = ['bin/tmt.mjs','analyze',root,'a.js','--project','main','--no-fail-on-gaps'];
  for (const flags of [[], ['--audit','--runner','vitest','--test','a.test.js'], ['--audit','--project','other'], ['--related']]) {
    writeFileSync(log, '');
    const report = JSON.parse(execFileSync(process.execPath,[...args,...flags],{encoding:'utf8'}));
    assert.equal(report.baseline.status,'passed');
    assert.ok(report.mutants.some(m => m.status === 'killed'));
    if (!flags.length) assert.equal(report.operatorExecution, 'session');
    if (flags.includes('--project')) assert.equal(report.baseline.tests, 2);
    if (flags.includes('--test')) {
      const paths = readFileSync(log,'utf8').trim().split('\n');
      assert.ok(paths.some((path,i) => paths.indexOf(path) !== i));
      assert.ok(paths.every(path => !existsSync(path)));
    }
  }
});

test('node audit reuses only within a worker and agrees with fresh hook copies', t => {
  const root = fixture(t);
  const log = join(fixture(t), 'paths');
  const source = 'export const f = x => x > 0 && x < 4;';
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'a.js'), source);
  writeFileSync(join(root, 'a.test.js'), `
    import { test } from 'node:test';
    import { appendFileSync } from 'node:fs';
    import { f } from './a.js';
    appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.env.TMT_WORKER_INDEX, process.cwd()]) + '\\n');
    test('bounds', () => { if (f(0) || !f(1)) throw Error('bad') });
  `);
  const run = (workers, flags = []) => {
    writeFileSync(log, '');
    const report = JSON.parse(execFileSync(process.execPath, ['bin/tmt.mjs','analyze',root,'a.js','--runner','node',...(flags.includes('--isolated-trials') ? [] : ['--audit']),
      '--no-fail-on-gaps','--concurrency',String(workers), ...flags], { encoding: 'utf8' }));
    const results = report.mutants.map(m => m.status);
    const rows = readFileSync(log,'utf8').trim().split('\n').map(line => JSON.parse(line)).slice(-(report.trials?.isolated ?? results.length));
    if (flags.includes('--isolated-trials')) assert.ok(report.trials.isolated >= 2);
    else assert.equal(rows.length, 4);
    assert.equal(readFileSync(join(root,'a.js'),'utf8'), source);
    assert.ok(rows.every(([,path]) => !existsSync(path)));
    const byPath = new Map(rows.map(([slot,path]) => [path,slot]));
    assert.ok(rows.every(([slot,path]) => byPath.get(path) === slot));
    return { results, copies: byPath.size };
  };
  const fresh = run(1, ['--after-failed-trial','node -e "void 0"']);
  assert.equal(fresh.copies, 4);
  assert.deepEqual(run(1), { results: fresh.results, copies: 1 });
  assert.equal(run(1, ['--isolated-trials']).copies, 1);
  assert.deepEqual(run(2), { results: fresh.results, copies: 2 });
});

test('an interrupted lane removes its active copy on SIGINT', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'a'), 'original');
  const output = spawnSync(process.execPath, ['--input-type=module','-e', `
    import { RewriteLane } from './src/vitest.mjs';
    import { writeSync } from 'node:fs';
    await new RewriteLane().run(process.argv[1], {}, 'a', async (_,temp) => {
      writeSync(1, temp);
      process.emit('SIGINT');
    });
  `, root], { encoding: 'utf8' });
  assert.equal(output.status, 130);
  assert.ok(output.stdout.length);
  assert.equal(existsSync(output.stdout), false);
});

test('discard a copy when a trial removes its workspace or replaces the source with a link', async t => {
  const root = fixture(t);
  const source = join(root, 'a');
  writeFileSync(source, 'original');
  const other = join(fixture(t), 'other');
  writeFileSync(other, 'untouched');
  const lane = new RewriteLane();
  t.after(() => lane.dispose());
  for (const action of ['mode', 'remove', 'link', 'replace', 'clean']) {
    let path;
    const result = await lane.run(root, {}, 'a', (workspace, temp, fresh) => {
      path = temp;
      assert.equal(fresh, true);
      const target = join(workspace, 'a');
      assert.equal(readFileSync(target, 'utf8'), 'original');
      if (action === 'mode') chmodSync(workspace, 0o500);
      if (action === 'remove') rmSync(workspace, { recursive: true });
      if (action === 'link') {
        rmSync(target);
        symlinkSync(other, target);
      }
      if (action === 'replace') symlinkSync(other, join(workspace, 'extra'));
      return { status: 'passed' };
    });
    assert.equal(existsSync(path), action === 'clean');
    assert.equal(result.status, 'passed');
    assert.equal(readFileSync(other, 'utf8'), 'untouched');
  }
});

test('copy timing rounds once and witness placements never use the rewrite lane', async t => {
  const root = fixture(t);
  writeFileSync(join(root,'test.js'), '');
  const lane = new RewriteLane();
  t.after(() => lane.dispose());
  const values = [];
  const clock = [10, 13.25, 20, 23.75];
  const now = t.mock.method(performance, 'now', () => clock.shift());
  for (let i = 0; i < 2; i++) {
    await makeAttempt(root, [], () => ({ status: 'passed' }), [], new Map(), { onCopy: ms => values.push(ms) });
  }
  now.mock.restore();
  assert.deepEqual(values, [3,4]);
  const trial = sourceTrial('test.js');
  const result = makeAttempt(root, [], () => ({ status: 'passed' }), [], new Map(),
    { lane, trial, witness: { rewrite: { file: 'test.js', content: 'changed' } } });
  assert.equal(result instanceof Promise, false);
  await result;
  for (const settings of [{ lane }, { lane, tracing: true, trial }]) {
    const plain = makeAttempt(root, [], () => ({ status: 'passed' }), [], new Map(), settings);
    assert.equal(plain instanceof Promise, false);
    await plain;
  }
});

function sourceTrial(file) {
  const edit: [number,number] = [0,8];
  const site = { id: file, rule: 'comparison-boundary/v1', operator: '>', location: { file, line: 1, column: 1, start: 0, end: 8 }, edit, replacement: 'changed' };
  return { site, edit, replacement: site.replacement, rule: site.rule, observation: { complete: false, rows: [], observed: new Map() } };
}

test('Vitest completion shares a lane and releases it before a rejected analysis returns', async t => {
  const root = fixture(t);
  writeFileSync(join(root, 'a'), 'original');
  const temps = [];
  const attempt = async ({ lane }) => {
    assert.ok(lane instanceof RewriteLane);
    await lane.run(root, {}, 'a', (_,temp) => {
      temps.push(temp);
      return { status: 'passed' };
    });
    if (temps.length === 2) throw Error('stop analysis');
    return { status: 'error', tests: [] };
  };
  const prepared = { options: { audit: true }, report: { runner: 'vitest', mutants: [], diagnostics: [], instrumented: {} },
    attempt, baseline: { tests: [] }, skips: new Set(), trials: [sourceTrial('a'),sourceTrial('a')], trace: null, traced: {} };
  await assert.rejects(completeAnalysis(prepared), /stop analysis/);
  assert.equal(temps[0],temps[1]);
  assert.equal(existsSync(temps[0]),false);
  for (const runner of ['vitest','node']) {
    const options = runner === 'vitest' ? { audit: true, 'after-failed-trial': 'reset' } : { audit: true };
    const check = async settings => {
      assert.equal(settings.lane, undefined);
      throw Error('fresh only');
    };
    await assert.rejects(completeAnalysis({ ...prepared, options, report: { ...prepared.report, runner }, attempt: check }), /fresh only/);
  }
});

test('doctor keeps unnamed, nested and dynamically named browser configurations visible', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'a.js'), 'export const f = x => x > 0;');
  const config = join(root, 'vitest.config.js');
  for (const literal of ["{test:{name:'browser',browser:{enabled:true,instances:[{name:'main'}]}}}", "{test:{name:'root',browser:{enabled:false},projects:[{test:{name:'main',browser:{enabled:true}}}]}}", "{name:'package',test:{browser:{enabled:true}}}", "{environment:'node',browser:{enabled:true}}", "{name:computed,browser:{enabled:true}}", "{browser:{enabled:true}}"]) {
    writeFileSync(config, 'export default ' + literal);
    const report = diagnoseProject(root, ['a.js'], { runner: 'vitest', project: ['main'] });
    assert.ok(report.warnings.some(w => w.code === 'vitest-browser'));
  }
  writeFileSync(config, "export default {test:{browser:{enabled:true}}}");
  writeFileSync(join(root,'vitest.workspace.js'), 'export default []');
  assert.ok(diagnoseProject(root, ['a.js'], { runner: 'vitest' }).warnings.some(w => w.code === 'vitest-browser'));
  assert.ok(!diagnoseProject(root, ['a.js'], { runner: 'node' }).warnings.some(w => w.code === 'vitest-browser'));
});

test('rewrite lanes isolate module caches and reject changed originals on reuse', async t => {
  const root = fixture(t);
  mkdirSync(join(root, 'node_modules'));
  const input = Buffer.from('original');
  writeFileSync(join(root, 'a'), input);
  const lane = new RewriteLane();
  t.after(() => lane.dispose());
  let last;
  const run = async dirty => makeAttempt(root, [{ file: 'a', input, sites: [], digest: createHash('sha256').update(input).digest('hex') }], (workspace, temp) => {
    last = temp;
    for (const name of ['.cache', '.vite', '.vite-temp']) {
      const path = join(workspace, 'node_modules', name, 'marker');
      assert.equal(existsSync(path), false);
      if (dirty === name) writeFileSync(path, 'dirty');
    }
    return { status: 'passed' };
  }, [], new Map(), { lane, trial: sourceTrial('a') });
  for (const name of ['.cache', '.vite', '.vite-temp']) await run(name);
  await run(false);
  assert.ok(existsSync(last));
  writeFileSync(join(root, 'a'), 'modified');
  await assert.rejects(run(false), /Source changed during analysis: a/);
  assert.equal(existsSync(last), false);
  writeFileSync(join(root, 'a'), input);
  await run(false);
  rmSync(join(root, 'a'));
  await assert.rejects(run(false), /Source changed during analysis: a/);
  assert.equal(existsSync(last), false);
});

test('idle rewrite lane releases index zero and reacquires a free index', async t => {
  const root = fixture(t);
  writeFileSync(join(root, 'a'), 'original');
  const lane = new RewriteLane();
  t.after(() => lane.dispose());
  const run = (index, expectedFresh) => lane.run(root, {}, 'a', (_, temp, fresh) => {
    assert.equal(fresh, expectedFresh);
    assert.equal(copyEnvironment(temp).TMT_WORKER_INDEX, index);
    return { status: 'passed', temp };
  });
  const first = await run('0', true);
  assert.deepEqual(copyEnvironment(first.temp), {});
  const probe = createCopy(root, {});
  try {
    assert.equal(copyEnvironment(probe.temp).TMT_WORKER_INDEX, '0');
    await run('1', false);
  } finally {
    probe.dispose();
  }
  await run('0', false);
});

test('copy disposal repairs nested 0500 directories without following links', t => {
  const copy = createCopy(fixture(t), {});
  const nested = join(copy.root, 'one', 'two');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'file'), 'data');
  const outside = fixture(t);
  chmodSync(outside, 0o750);
  symlinkSync(outside, join(nested, 'link'), 'dir');
  chmodSync(nested, 0o500);
  try {
    copy.dispose();
    assert.equal(existsSync(copy.temp), false);
    assert.equal(statSync(outside).mode & 0o777, 0o750);
  } finally {
    if (existsSync(nested)) chmodSync(nested, 0o700);
    copy.dispose();
  }
});

test('warm assertion suggestions run only the selected Vitest project', t => {
  const root = fixture(t);
  const marker = join(fixture(t), 'excluded');
  symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve('vitest/package.json'))), join(root, 'node_modules'), 'dir');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'vitest.config.js'), "export default {test:{projects:[{test:{name:'main'}},{test:{name:'other',env:{EXCLUDED_PROJECT:'yes'}}}]}}");
  writeFileSync(join(root, 'subject.ts'), 'export const fee = (cents: number, rate: number) => cents * rate;');
  writeFileSync(join(root, 'subject.test.ts'), `
    import { expect, it } from 'vitest';
    import { writeFileSync } from 'node:fs';
    import { fee } from './subject';
    if (process.env.EXCLUDED_PROJECT) writeFileSync(${JSON.stringify(marker)}, 'ran');
    it('charges', () => { expect(fee(200, 3)).toBeGreaterThan(0); });
  `);
  const report = JSON.parse(execFileSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'subject.ts',
    '--project', 'main', '--suggest-assertions', '--no-fail-on-gaps'], { encoding: 'utf8' }));
  assert.equal(existsSync(marker), false);
  assert.ok(report.diagnostics.some(d => d.suggestedTest === 'expect(fee(200, 3)).toBe(600)'));
});
