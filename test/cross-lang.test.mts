import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeCampaignContextDetails, openCheckpoint } from '../src/checkpoint.mjs';
import { loadProjectConfig, mergeProjectConfig, resolveAnalyzePositionals } from '../src/project-config.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-cross-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, 'gate.js'), 'export const gate = x => x > 2;');
  return root;
}

test('resume requires the same effective hook, control limit and fast-check settings', t => {
  const root = project(t);
  const hash = (hook = '', env = {}) => computeCampaignContextDetails([], { 'after-failed-trial': hook }, null, env);
  const configured = mergeProjectConfig({ afterFailedTrial: 'clean' }, {}, []).values;
  assert.equal(computeCampaignContextDetails([], configured, null, {}).context, hash('clean').context);
  assert.equal(hash('clean', { TMT_CONTROL_BATCH: '64' }).optionsHash, hash('clean', { TMT_CONTROL_BATCH: '1' }).optionsHash);
  assert.equal(hash('', { TMT_FAST_CHECK_SEED: '01', TMT_FAST_CHECK_SHRINK: '1' }).optionsHash,
    hash('', { TMT_FAST_CHECK_SEED: '1', TMT_FAST_CHECK_SHRINK: 'true' }).optionsHash);
  const cases = [hash(), hash('clean'), hash('restore'), hash('restore', { TMT_FAST_CHECK_SEED: '0' }),
    hash('restore', { TMT_FAST_CHECK_SEED: '-1' }), hash('restore', { TMT_FAST_CHECK_SEED: '-1', TMT_FAST_CHECK_SHRINK: '1' })];
  const checkpoint = join(root, 'out.jsonl');
  for (const details of cases) {
    const store = openCheckpoint(checkpoint, details.context, details);
    assert.equal(store.get('stale'), undefined);
    store.record('stale', { status: 'killed' });
    assert.equal(openCheckpoint(checkpoint, details.context).reused, 1);
  }
  assert.equal(new Set(cases.map(row => row.optionsHash)).size, cases.length);
});

const run = (root: string, ...args: string[]) => spawnSync(process.execPath, [cli, 'analyze', root, ...args], { encoding: 'utf8', timeout: 15000 });

for (const [name, link] of [['symlink', symlinkSync], ['hard link', linkSync]] as const) {
  test(`rejects ${name} aliases of inputs and expanded sources before writing`, t => {
    const root = project(t);
    const input = join(root, 'prior.json');
    const source = join(root, 'gate.js');
    const out = join(root, 'out.json');
    const alias = join(root, 'alias.json');
    writeFileSync(input, '[]');
    link(input, out);
    link(source, alias);
    for (const args of [
      ['gate.js', '--baseline', input, '--json-out', out],
      ['gate.js', '--baseline', input, '--write-baseline', out],
      ['gate.js', '--skip-killed-from', input, '--write-baseline', out],
      ['gate.js', '--baseline', input, '--write-baseline', input, '--skip-killed-from', input],
      ['*.js', '--sarif-out', alias],
      ['--json-out', alias],
      ['--lines', 'gate.js:1', '--json-out', alias],
      ['--list', '--json-out', alias],
    ]) {
      const result = run(root, ...args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Refusing.*(?:input|source)/);
      assert.equal(readFileSync(input, 'utf8'), '[]');
      assert.equal(readFileSync(source, 'utf8'), 'export const gate = x => x > 2;');
    }
    writeFileSync(join(root, 'targeted-mutation.config.json'), '{"skipKilledFrom":["prior.json"]}');
    assert.match(run(root, 'gate.js', '--checkpoint', out).stderr, /Refusing.*input/);
  });
}

test('allows an explicit baseline update and bypasses invalid config with --no-config', t => {
  const root = project(t);
  const input = join(root, 'prior.json');
  writeFileSync(input, '[]');
  writeFileSync(join(root, 'tmt.toml'), '[typo]\nx = false');
  const args = ['gate.js', '--list', '--baseline', input, '--write-baseline', input];
  assert.match(run(root, ...args).stderr, /tmt\.toml.*(?:typo|unknown)/is);
  const result = run(root, ...args, '--no-config');
  assert.equal(result.status, 0, result.stderr);
});

test('PICT shared TOML gate, language sections and CLI overrides', async t => {
  const root = project(t);
  const rows = readFileSync(new URL('../verification/pict/cross-lang.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
  assert.ok(rows.length);
  for (const row of rows) {
    const [scope, gate, foreign, override] = row.split('\t');
    const expected = gate === 'True';
    const prefix = scope === 'Top' ? '' : (scope === 'Override' ? `fail_on_gaps = ${!expected}\n` : '') + '[ts]\n';
    const suffix = foreign === 'None' ? '' : `\n[${foreign.toLowerCase()}]\nother_language_only = [1, 2]`;
    writeFileSync(join(root, 'tmt.toml'), `${prefix}fail_on_gaps = ${expected} # gate${suffix}`);
    const loaded = await loadProjectConfig(root);
    assert.equal(loaded?.source, 'tmt.toml', row);
    assert.equal(loaded.config.failOnGaps, expected, row);
    const flags = override === 'Default' ? {} : { [override === 'Enable' ? 'fail-on-gaps' : 'no-fail-on-gaps']: true };
    const { values } = mergeProjectConfig(loaded.config, flags, []);
    assert.equal(values['no-fail-on-gaps'] ? false : values['fail-on-gaps'], override === 'Default' ? expected : override === 'Enable', row);
  }
});

test('TOML supports real string and array syntax and rejects typos and ambiguous settings', async t => {
  const root = project(t);
  const load = (text: string) => {
    writeFileSync(join(root, 'tmt.toml'), text);
    return loadProjectConfig(root);
  };
  const config = await load("runner = 'node'\n[ts]\nfiles = [\n 'gate.js', # comment\n]\nafter_failed_trial = 'echo #'");
  assert.deepEqual(mergeProjectConfig(config.config, {}, []).files, ['gate.js']);
  assert.equal(config.config.afterFailedTrial, 'echo #');
  for (const text of ['[typo]', 'bad_key = true', '[ts]\nbad_key = false', '[ts]\nfail_on_gaps = "false"',
    'fail_on_gaps = 1\n[ts]\nfail_on_gaps = true', 'fail_on_gaps = true\nfailOnGaps = false', '[ts]\n[ts]', 'fail_on_gaps = ']) {
    await assert.rejects(load(text), /tmt\.toml/, text);
  }
});

for (const [file, content] of [['targeted-mutation.config.json', '{"runner":"node"}'],
  ['targeted-mutation.config.mjs', 'export default { runner: "node" };'],
  ['package.json', '{"targetedMutation":{"runner":"node"}}']]) {
  test(`TOML conflicts with ${file} only when it supplies applicable options`, async t => {
    const root = project(t);
    writeFileSync(join(root, file), content);
    const path = join(root, 'tmt.toml');
    writeFileSync(path, '[rust]\nunknown = true');
    assert.equal((await loadProjectConfig(root)).config.runner, 'node');
    writeFileSync(path, '[ts]\nfail_on_gaps = false');
    await assert.rejects(loadProjectConfig(root), /tmt\.toml.*(?:package|targeted-mutation)/);
    if (file.endsWith('.mjs')) {
      const loaded = await loadProjectConfig(root, { allowCodeConfig: false });
      assert.equal(loaded.source, 'tmt.toml');
      assert.equal(loaded.skippedCodeConfig, file);
    }
  });
}

test('a TOML gate controls the exit code and permits refreshing the same baseline', t => {
  const root = project(t);
  const input = join(root, 'prior.json');
  writeFileSync(input, '[]');
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'gate.test.js'), "import test from 'node:test'; import { gate } from './gate.js'; test('reach', () => { gate(3); });");
  writeFileSync(join(root, 'tmt.toml'), "[ts]\nrunner = 'node'\nfiles = ['gate.js']\ntests = ['gate.test.js']\nfail_on_gaps = false\nbaseline = 'prior.json'");
  const enforced = run(root, '--format', 'json', '--fail-on-gaps');
  assert.equal(enforced.status, 2, enforced.stderr);
  const result = run(root, '--format', 'json', '--write-baseline', input);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).gate.reason, 'fail-on-gaps-disabled');
  assert.ok(JSON.parse(readFileSync(input, 'utf8')).findings.length);
});

test('a TOML input cannot be overwritten through a hard link', t => {
  const root = project(t);
  const path = join(root, 'tmt.toml');
  const out = join(root, 'report.json');
  writeFileSync(path, '[ts]\nfail_on_gaps = true');
  linkSync(path, out);
  const result = run(root, '--list', 'gate.js', '--json-out', out);
  assert.match(result.stderr, /Refusing.*input/);
  assert.equal(readFileSync(path, 'utf8'), '[ts]\nfail_on_gaps = true');
});

for (const exclusion of ['--copy-exclude', '--copy-exclude-gitignore']) {
  test(`output checks honor ${exclusion} during discovery`, t => {
    const root = project(t);
    const ignored = join(root, 'ignored');
    mkdirSync(ignored);
    const args = exclusion === '--copy-exclude' ? [exclusion, 'ignored'] : [exclusion];
    if (exclusion === '--copy-exclude-gitignore') {
      assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
      writeFileSync(join(root, '.gitignore'), 'ignored/\n');
    }
    const out = join(root, 'report.json');
    // Even with elevated privileges, scanning the excluded directory would find a false collision.
    writeFileSync(join(ignored, 'other.js'), 'export const other = 0;');
    linkSync(join(ignored, 'other.js'), out);
    chmodSync(ignored, 0);
    try {
      const result = run(root, '--list', '--json-out', out, ...args);
      assert.equal(result.status, 0, result.stderr);
    } finally {
      chmodSync(ignored, 0o700);
    }
  });
}

test('line selection and discovery both protect re-included sources in nested worktrees', t => {
  const root = project(t);
  const nested = join(root, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, '.git'), 'gitdir: ../.git/worktrees/nested\n');
  writeFileSync(join(nested, 'calc.js'), 'export const calc = n => n > 1;');
  const args = ['--list', '--copy-exclude', 'nested', '--copy-include', 'nested/calc.js'];
  const lines = ['--lines', 'nested/calc.js:1'];
  const result = run(root, ...args, ...lines, '--json-out', join(root, 'safe.json'));
  assert.equal(result.status, 0, result.stderr);
  const out = join(root, 'alias.json');
  linkSync(join(nested, 'calc.js'), out);
  for (const scope of [lines, []]) {
    assert.match(run(root, ...args, ...scope, '--json-out', out).stderr, /Refusing.*source/);
  }
});

for (const file of ['package.json', 'targeted-mutation.config.json', 'tsconfig.json', 'vitest.config.mjs', 'test/gate.test.js']) {
  test(`output checks protect aliases of ${file} with explicit sources`, t => {
    const root = project(t);
    mkdirSync(join(root, 'test'));
    const input = join(root, file);
    const content = file.endsWith('.json') ? '{}' : 'export default {};';
    writeFileSync(input, content);
    const out = join(root, 'report.json');
    linkSync(input, out);
    for (const args of file.startsWith('test/') ? [['--test', file], ['--test', 'test/*.test.js'], []] : [[]]) {
      const result = run(root, 'gate.js', '--list', ...args, '--json-out', out);
      assert.match(result.stderr, /Refusing.*input/);
      assert.equal(readFileSync(input, 'utf8'), content);
    }
  });
}

test('outputs follow directory links before parent traversal in a symlink target', { skip: process.platform === 'win32' }, t => {
  const root = project(t);
  mkdirSync(join(root, 'data', 'child'), { recursive: true });
  symlinkSync('data/child', join(root, 'via'));
  const out = join(root, 'report.json');
  symlinkSync('via/../result.json', out);
  const target = join(root, 'data', 'result.json');
  const args = ['gate.js', '--list', '--json-out', out];
  assert.match(run(root, ...args, '--sarif-out', target).stderr, /Output paths must be distinct/);
  const direct = `${root}/via/../result.json`;
  assert.match(run(root, 'gate.js', '--list', '--json-out', direct, '--sarif-out', target).stderr, /Output paths must be distinct/);
  assert.equal(existsSync(target), false);
  writeFileSync(join(root, 'result.json'), '[]');
  const distinct = run(root, 'gate.js', '--list', '--baseline', join(root, 'result.json'), '--write-baseline', out);
  assert.equal(distinct.status, 0, distinct.stderr);
  const input = join(root, 'gate.test.js');
  writeFileSync(input, 'export {};');
  linkSync(input, target);
  assert.match(run(root, ...args).stderr, /Refusing.*input/);
  assert.equal(readFileSync(input, 'utf8'), 'export {};');
});

test('outputs cannot share a missing target through chained relative symlinks', t => {
  const root = project(t);
  const target = join(root, 'result.json');
  const alias = join(root, 'alias.json');
  symlinkSync('result.json', join(root, 'via.json'));
  symlinkSync('via.json', alias);
  for (const [a, b] of [[join(root, 'via.json'), target], [alias, target], [target, alias]]) {
    assert.match(run(root, 'gate.js', '--list', '--json-out', a, '--sarif-out', b).stderr, /Output paths must be distinct/);
    assert.equal(existsSync(target), false);
  }
});

test('a baseline can be refreshed through an alias of its parent directory', t => {
  const root = project(t);
  const dir = join(root, 'data');
  mkdirSync(dir);
  symlinkSync(dir, join(root, 'alias'), 'junction');
  const input = join(dir, 'prior.json');
  writeFileSync(input, '[]');
  const result = run(root, 'gate.js', '--list', '--baseline', input, '--write-baseline', join(root, 'alias', 'prior.json'));
  assert.equal(result.status, 0, result.stderr);
  const upper = join(dir, 'PRIOR.json');
  if (existsSync(upper)) {
    const refresh = run(root, 'gate.js', '--list', '--baseline', input, '--write-baseline', upper);
    assert.equal(refresh.status, 0, refresh.stderr);
  }
});

for (const command of ['analyze', 'doctor']) {
  test(`${command} ignores a nested TOML project marker with --no-config`, t => {
    const root = project(t);
    mkdirSync(join(root, 'pkg'));
    writeFileSync(join(root, 'pkg', 'tmt.toml'), '[ts]\nrunner = "node"');
    writeFileSync(join(root, 'pkg', 'a.js'), 'export const ok = x => x > 0;');
    const args = [cli, command, 'pkg', '--no-config', '--format', 'json'];
    if (command === 'analyze') args.push('--list');
    const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    if (command === 'analyze') assert.equal(report.extraction[0].file, 'pkg/a.js');
    else assert.equal(report.project, '.');
  });
}

test('only shared or TypeScript TOML settings mark a nested project root', t => {
  const root = project(t);
  mkdirSync(join(root, 'pkg'));
  const nested = { project: '.', files: ['pkg'] };
  assert.deepEqual(resolveAnalyzePositionals(['pkg'], root), nested);
  for (const text of ['[rust]\nfiles = []', '[rust]\n[go]', '# comment', '[ts]', 'fail_on_gaps = true', '[ts.node]\ntests = []']) {
    writeFileSync(join(root, 'pkg', 'tmt.toml'), text);
    const standalone = text.startsWith('[ts') || text.startsWith('fail');
    assert.deepEqual(resolveAnalyzePositionals(['pkg'], root), standalone ? { project: 'pkg', files: [] } : nested, text);
    assert.deepEqual(resolveAnalyzePositionals(['pkg'], root, true), nested, text);
  }
});

test('TOML runner tables normalize options, preserve worker names and respect CLI precedence', async t => {
  const root = project(t);
  const runners = ['vitest', 'playwright', 'node', 'e2e'];
  const path = join(root, 'tmt.toml');
  writeFileSync(path, ['baseline_timeout = 1', ...runners.map((runner, i) =>
    `[ts.${runner}]\nbaseline_timeout = ${i + 2}\nworker_env = { my_key = "value" }`)].join('\n'));
  const { config } = await loadProjectConfig(root);
  for (const [i, runner] of runners.entries()) {
    const { values } = mergeProjectConfig(config, { runner }, []);
    assert.equal(values['baseline-timeout'], String(i + 2));
    assert.deepEqual(values['worker-env'], ['my_key=value']);
    assert.equal(mergeProjectConfig(config, { runner, 'baseline-timeout': '9' }, []).values['baseline-timeout'], '9');
  }
  for (const setting of ['runner = "node"', 'baseline_timeout = 1\nbaselineTimeout = 2', 'unknown_key = 1']) {
    writeFileSync(path, '[ts.playwright]\n' + setting);
    await assert.rejects(loadProjectConfig(root), /tmt\.toml/);
  }
});

for (const file of ['src/helper.ts', 'src/tsconfig.json', '.specs/acceptance.js']) {
  test(`out-of-scope aliases cannot overwrite ${file}`, t => {
    const root = project(t);
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, '.specs'));
    writeFileSync(join(root, 'playwright.config.mjs'), "export default { testDir: './.specs', testMatch: '**/acceptance.js' };");
    writeFileSync(join(root, 'other.test.js'), 'export {};');
    const input = join(root, file);
    const content = file.endsWith('.json') ? '{}' : 'export const value = 3;';
    writeFileSync(input, content);
    for (const [name, link] of [['hard', linkSync], ['symbolic', symlinkSync]] as const) {
      const out = join(root, name + '.json');
      link(input, out);
      for (const extra of [[], ['--test', 'other.test.js']]) {
        const result = run(root, 'gate.js', '--list', '--runner', 'playwright', ...extra, '--json-out', out);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /Refusing.*input/);
        assert.equal(readFileSync(input, 'utf8'), content);
      }
    }
  });
}

test('checkpoint exclusions follow directory links before .. and track only the actual output', { skip: process.platform === 'win32' }, t => {
  const root = project(t);
  mkdirSync(join(root, 'data/child'), { recursive: true });
  symlinkSync('data/child', join(root, 'via'));
  const fixture = join(root, 'fixture.json');
  const target = join(root, 'data/fixture.json');
  writeFileSync(fixture, '1');
  const output = root + '/via/../fixture.json';
  const context = () => computeCampaignContextDetails([], { 'json-out': output }, root).context;
  const before = context();
  writeFileSync(target, '2');
  assert.equal(context(), before);
  writeFileSync(fixture, '3');
  assert.notEqual(context(), before);
  const alias = join(root, 'alias.json');
  symlinkSync('via/../new.json', alias);
  writeFileSync(join(root, 'new.json'), 'original');
  const result = run(root, 'gate.js', '--list', '--json-out', alias);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(readFileSync(join(root, 'data/new.json'), 'utf8')));
  assert.equal(readFileSync(join(root, 'new.json'), 'utf8'), 'original');
});

test('refreshes a prior JSON report in place but refuses a different entry for the same file', t => {
  const root = project(t);
  const report = join(root, 'prior.json');
  const alias = join(root, 'alias.json');
  writeFileSync(report, '{"mutants":[]}');
  linkSync(report, alias);
  const args = ['gate.js', '--list', '--skip-killed-from', report, '--json-out'];
  assert.match(run(root, ...args, alias).stderr, /Refusing.*input/);
  const result = run(root, ...args, report);
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(readFileSync(report, 'utf8'), '{"mutants":[]}');
});

test('Linux process substitution accepts both prior reports and baselines', { skip: process.platform !== 'linux' }, t => {
  const root = project(t);
  const result = spawnSync('bash', ['-c', '"$1" "$2" analyze "$3" gate.js --list --baseline <(echo "[]") --skip-killed-from <(echo \'{"mutants":[]}\')', 'bash', process.execPath, cli, root], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
});
