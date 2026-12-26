import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnoseProject, matchingTest } from '../src/doctor.mjs';
import { browserBaselineSummary, renderText, renderMarkdown } from '../src/cli-output.mjs';
import { computeShardSelection, candidateKey } from '../src/shard.mjs';
import { prepareBuiltinSwitches, targetedOrBoundary } from '../src/builtin-switches.mjs';
import * as instrumented from '../src/node-test-instrumented.mjs';

function random() {
  let state = 30421;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 0x100000000 * limit);
  };
}

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'undici30-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
  return root;
}

test('doctor prefers imports across files and labels name-only guesses', t => {
  const root = project(t);
  const rand = random();
  for (let i = 0; i < 21; i++) writeFileSync(join(root, 'test', i + '.js'), '');
  writeFileSync(join(root, 'test/utils.js'), "require('../other/cache')");
  for (let i = 0; i < 100; i++) {
    const direct = rand(5) !== 0;
    const name = rand(2) ? 'age' : 'behavior';
    for (const file of ['utils', 'age']) writeFileSync(join(root, file + '.js'), 'exports.f=x=>x>=18;\n'.repeat(1 + rand(5)));
    for (const file of ['age', 'behavior']) writeFileSync(join(root, 'test', file + '.js'),
      direct && file === name ? (rand(2) ? "require('../age')" : "import '../age.js'") : '');
    const { recommended } = diagnoseProject(root);
    if (direct) {
      assert.ok(recommended.command.endsWith(' age.js --runner node --test test/' + name + '.js --progress'), recommended.command);
      assert.ok(recommended.reason.includes('that test/' + name + '.js tests'));
    } else {
      assert.match(recommended.reason, /whose name matches test\/(age|utils)\.js/);
      assert.doesNotMatch(recommended.reason, /that test\/\S+ tests\b/);
    }
  }
});

test('large node next scopes to the recommended test and preserves explicit filters', t => {
  const repo = project(t);
  execFileSync('git', ['init', '--quiet', repo]);
  // Only rev-parse needs a branch tip. No history is read by doctor.
  writeFileSync(join(repo, '.git/HEAD'), 'a'.repeat(40) + '\n');
  writeFileSync(join(repo, 'age.js'), 'exports.f=x=>x>=18');
  writeFileSync(join(repo, 'test/behavior.js'), "require('../age')");
  const files = Array.from({ length: 100 }, (_, i) => 'test/' + i + '.test.js');
  for (const file of files.slice(0, 99)) writeFileSync(join(repo, file), '');
  assert.doesNotMatch(diagnoseProject(repo, [], { runner: 'node' }).next!.command, /--test/);
  writeFileSync(join(repo, files[99]), '');
  const explicit = diagnoseProject(repo, [], { runner: 'node', test: [...files, 'test/behavior.js'] });
  assert.equal(explicit.next!.command.split(' --test ').length, 102);
  assert.equal(explicit.recommended.command.split(' --test ').length, 102);
  const exclusions = diagnoseProject(repo, [], { runner: 'vitest', testArguments: ['!test/0.test.js'] });
  assert.equal(exclusions.recommended.command.split('--related').length, 2);
  const requestedMatched = diagnoseProject(repo, ['age.js'], { runner: 'node' });
  assert.match(requestedMatched.next!.command, /--test test\/behavior.js$/);
  assert.match(requestedMatched.next!.reason, /--test/);
  writeFileSync(join(repo, 'orphan.js'), 'exports.g=x=>x>1');
  const fallback = diagnoseProject(repo, ['orphan.js'], { runner: 'node' });
  assert.match(fallback.next!.command, /--test test\/0.test.js$/);
  assert.match(fallback.next!.reason, /--test/);
  // Config-sourced options.test (with empty CLI testArguments) must not be overridden by a single --test.
  const configSelected = diagnoseProject(repo, [], { runner: 'node', test: [...files, 'test/behavior.js'], testArguments: [] });
  assert.doesNotMatch(configSelected.next!.command, /--test/);
  assert.doesNotMatch(configSelected.next!.reason, /adjust --test/i);
  const cliArgOnly = diagnoseProject(repo, [], { runner: 'node', testArguments: ['test/1.test.js'] });
  assert.equal(cliArgOnly.next!.command.split(' --test ').length, 2);
  assert.match(cliArgOnly.next!.command, /--test test\/1.test.js$/);
  writeFileSync(join(repo, 'test/extra.test.js'), '');
  assert.doesNotMatch(diagnoseProject(repo, [], { runner: 'vitest' }).next!.command, /--test/);
  const nodeNext = diagnoseProject(repo, [], { runner: 'node' }).next!;
  assert.match(nodeNext.command, /--since .* --runner node --test test\/behavior.js$/);
  assert.match(nodeNext.reason, /adjust --test/i);
  assert.match(diagnoseProject(repo, [], { runner: 'node', test: ['test/1.test.js'] }).next!.command, /--test test\/1.test.js$/);
});

test('matchingTest ignores commented and type-only imports and prefers same-name among importers', t => {
  const root = project(t);
  writeFileSync(join(root, 'age.js'), 'exports.f=x=>x>=18;\n');
  writeFileSync(join(root, 'cache.js'), 'exports.c=x=>x>0;\n');
  writeFileSync(join(root, 'test/commented.js'), '// require("../age.js")\n/* import "../age.js" */\nconst s = "require(\'../age.js\')";\n');
  writeFileSync(join(root, 'test/type-only.ts'), 'import type { Foo } from "../age.js";\nimport { type Bar } from "../age.js";\nexport type { Foo, Bar };\n');
  writeFileSync(join(root, 'test/age.js'), '// name match only\n');
  const priority = new Map<string, number>();
  const cache = new Map<string, Set<string>>();
  const ageMatch = matchingTest('age.js', ['test/commented.js', 'test/type-only.ts', 'test/age.js'], priority, root, cache);
  assert.deepEqual(ageMatch, { test: 'test/age.js', imported: false, sameName: true });
  assert.equal(matchingTest('age.js', ['test/commented.js', 'test/type-only.ts'], priority, root), undefined);

  writeFileSync(join(root, 'test/a-integration.js'), 'require("../cache.js");\n');
  writeFileSync(join(root, 'test/cache.js'), 'require("../cache.js");\n');
  assert.equal(
    matchingTest('cache.js', ['test/a-integration.js', 'test/cache.js'], priority, root),
    'test/cache.js',
  );
  // Playwright testPriority still takes precedence over sameName when both import (regardless of input order).
  const pwPriority = new Map<string, number>([['test/a-integration.js', 3], ['test/cache.js', 1]]);
  assert.equal(
    matchingTest('cache.js', ['test/a-integration.js', 'test/cache.js'], pwPriority, root),
    'test/a-integration.js',
  );
  assert.equal(
    matchingTest('cache.js', ['test/cache.js', 'test/a-integration.js'], pwPriority, root),
    'test/a-integration.js',
  );
});

test('timeout advice appears once per format and workers are Vitest-only', () => {
  const rand = random();
  // PICT rows, followed by seeded variations of the limit and hint count.
  for (let i = 0; i < 108; i++) {
    const runner = i < 8 ? ['node','playwright','vitest','e2e'][i >> 1] : 'node';
    const markdown = i < 8 ? [1,2,4,6].includes(i) : Boolean(rand(2));
    const count = i < 8 ? 1 - i % 2 : rand(4);
    const hints = Array(count).fill('Increase --baseline-timeout <seconds> or narrow the suite with --test <file|glob>.');
    const report = { runner, evaluation: 'baseline_error', baseline: { status: 'timeout', timeoutSeconds: rand(200)+1, hints } };
    if (runner === 'e2e' || runner === 'playwright') {
      assert.equal(browserBaselineSummary(report.baseline).split('--baseline-timeout').length, 2);
    }
    const output = markdown ? renderMarkdown(report) : renderText(report);
    assert.equal(output.includes('--baseline-workers'), runner === 'vitest');
    for (const flag of ['--baseline-timeout', '--test']) assert.equal(output.split(flag).length, 2, output);
  }
});

test('unloaded advice requires all edits to be unreached in unloaded files and omits --config for node', () => {
  for (const render of [renderText, renderMarkdown]) {
    const base = {runner:'node', evaluation:'evaluated'};
    assert.doesNotMatch(render({...base, mutants:[], unloadedFiles:[]}), /did not load/);
    assert.doesNotMatch(render({...base, mutants:[{status:'unreached',location:{file:'a'}}], unloadedFiles:'a'}), /did not load/);
    for (const [status, file, warn] of [['unreached','a.js',true], ['unreached','b.js',false], ['killed','a.js',false]] as const) {
      const mutants = [{status:'unreached',location:{file:'a.js'}}, {status,location:{file}}];
      const output = render({runner:'node', evaluation:'evaluated', unloadedFiles:['a.js'], mutants});
      assert.equal(/did not load.*--test.*built output/.test(output), warn, output);
      assert.doesNotMatch(output, /--config/, output);
    }
    const vitestOut = render({runner:'vitest', evaluation:'evaluated', unloadedFiles:['a.js'], mutants:[{status:'unreached',location:{file:'a.js'}}]});
    assert.match(vitestOut, /did not load.*--test and --config/);
    // Text and Markdown both suppress the unconfirmed-source warning when all targets are already reported unloaded.
    const pwBoth = render({
      runner:'playwright', evaluation:'evaluated', sourceApplication:'unconfirmed',
      unloadedFiles:['a.js'], mutants:[{status:'unreached',location:{file:'a.js'}}],
    });
    assert.match(pwBoth, /did not load.*--test and --config/);
    assert.doesNotMatch(pwBoth, /no runtime switch observations were recorded/i);
    // Listed evaluation suppresses unloaded advice.
    assert.doesNotMatch(render({
      runner:'node', evaluation:'listed',
      unloadedFiles:['a.js'], mutants:[{status:'unreached',location:{file:'a.js'}}],
    }), /did not load/);
    // When not all targets are unloaded, Playwright unconfirmed-source warning renders iff sourceApplication === 'unconfirmed'.
    const pwUnconfirmed = render({
      runner:'playwright', evaluation:'evaluated', sourceApplication:'unconfirmed',
      mutants:[{status:'killed',location:{file:'a.js'}}],
    });
    assert.match(pwUnconfirmed, /no runtime switch observations were recorded/i);
    const pwConfirmed = render({
      runner:'playwright', evaluation:'evaluated', sourceApplication:'confirmed',
      mutants:[{status:'killed',location:{file:'a.js'}}],
    });
    assert.doesNotMatch(pwConfirmed, /no runtime switch observations were recorded/i);
    const nodeUnconfirmed = render({
      runner:'node', evaluation:'evaluated', sourceApplication:'unconfirmed',
      mutants:[{status:'killed',location:{file:'a.js'}}],
    });
    assert.doesNotMatch(nodeUnconfirmed, /no runtime switch observations were recorded/i);
  }
  // Non-node all-unreached fallback still mentions --config alongside --test.
  const vitestUnreached = renderText({
    runner:'vitest', evaluation:'evaluated', unloadedFiles:['a.js'],
    mutants:[{status:'unreached',location:{file:'a.js'}}, {status:'unreached',location:{file:'b.js'}}],
  });
  assert.match(vitestUnreached, /--config, --test/);
});

test('node shard switches cover exactly the selected lines including derived parents', t => {
  const root = project(t);
  const rand = random();
  const file = 'subject.js';
  for (let i = 0; i < 100; i++) {
    const lines = Array.from({length: 3 + rand(6)}, (_, j) => 'exports.f' + j + '=x=>x' + (rand(2) ? '>=' : '<') + rand(100) + ';');
    const input = Buffer.from('// 日本語\n' + lines.join('\n'));
    writeFileSync(join(root, file), input);
    const options = {runner:'node', 'exclude-rule': i % 2 ? ['comparison-boundary/v1'] : []};
    const run = (shard: string) => {
      const s = computeShardSelection(root, [file], {...options, shard})!;
      const keepShard = instrumented.nodeShardFilter(root, [file], {...options, shardKeys:s.keys, shardBoundaryKeys:s.boundarySwapKeys, derivedShardKeys:s.derivedKeys});
      const {mutants, sources} = prepareBuiltinSwitches([{file,input,selected:()=>true}], {targeted:true, shifts:true, keep:targetedOrBoundary, keepShard, excludeRules:options['exclude-rule']});
      const keys = [...s.keys,...(s.derivedKeys ?? [])];
      const offsets = keys.map(k=>Number(k.split(':')[1]));
      assert.deepEqual(mutants.flatMap(m=>m.parametric ? [m.parametric.at] : []).sort(), offsets.sort());
      for (const line of lines) {
        const at = input.indexOf(line) + line.indexOf('=>x') + 3;
        if (!offsets.includes(at)) assert.ok(!sources.length || sources[0].output.includes(line));
      }
      return keys;
    };
    const union = [...run('0/2'),...run('1/2')];
    assert.equal(new Set(union).size, union.length);
    assert.deepEqual(union.sort(), run('0/1').sort());
    assert.equal(union.length, lines.length);
  }
});

test('node shard verdicts match an unsharded run', t => {
  const root = project(t);
  // Batch 100 seeded cases into each CLI run so they share one baseline.
  const rand = random();
  const cases = Array.from({ length: 100 }, (_, i) => {
    const limit = rand(1000);
    const operator = rand(2) ? '>=' : '<';
    const x = limit + rand(3) - 1;
    return {
      source: `exports.f${i}=x=>x${operator}${limit};`,
      assertion: `assert.equal(subject.f${i}(${x}), ${operator === '>=' ? x >= limit : x < limit});`,
    };
  });
  writeFileSync(join(root, 'subject.js'), [...cases.map(c => c.source), 'exports.h=x=>x+1;'].join('\n'));
  writeFileSync(join(root, 'test/check.js'), `
    const subject = require('../subject');
    const assert = require('node:assert/strict');
    require('node:test')('edges', () => {
      ${cases.map(c => c.assertion).join('\n')}
      assert.equal(subject.h(1), 2);
    });
  `);
  const run = (shard?: string) => {
    const result = JSON.parse(execFileSync(process.execPath, ['bin/tmt.mjs','analyze',root,'subject.js','--runner','node','--format','json','--no-fail-on-gaps','--concurrency','1',...(shard ? ['--shard',shard] : [])], {encoding:'utf8'}));
    assert.equal(result.instrumented.status, 'passed');
    return result.mutants.map(m => candidateKey(m) + '=' + m.status).sort();
  };
  const all = run();
  assert.ok(all.length > 100);
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual(run('0/1'), all);
  assert.deepEqual([...run('0/2'), ...run('1/2')].sort(), all);
});

test('multi-file node shard does not report out-of-shard files as unloaded and union matches unsharded', t => {
  const root = project(t);
  writeFileSync(join(root, 'a.js'), 'exports.a = x => x >= 10;\n');
  writeFileSync(join(root, 'b.js'), 'exports.b = x => x < 5;\n');
  writeFileSync(join(root, 'test/both.js'), `
    const assert = require('node:assert/strict');
    const { a } = require('../a');
    const { b } = require('../b');
    require('node:test')('both', () => {
      assert.equal(a(10), true);
      assert.equal(a(9), false);
      assert.equal(b(4), true);
      assert.equal(b(5), false);
    });
  `);
  for (const mutators of ['targeted', 'full'] as const) {
    const run = (shard?: string) => JSON.parse(execFileSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'a.js', 'b.js', '--runner', 'node', '--mutators', mutators,
      '--format', 'json', '--no-fail-on-gaps', '--concurrency', '1', ...(shard ? ['--shard', shard] : []),
    ], { encoding: 'utf8' }));
    const all = run();
    const s0 = run('0/2');
    const s1 = run('1/2');
    for (const report of [all, s0, s1]) {
      assert.equal(report.instrumented.status, 'passed');
      assert.equal(report.unloadedFiles, undefined, `${mutators}: unexpected unloadedFiles ${JSON.stringify(report.unloadedFiles)}`);
    }
    const keyOf = (m: { location: { file: string; start: number; end: number }; rule?: string; mutatorName?: string; replacement: string; status: string }) =>
      `${candidateKey(m)}=${m.status}`;
    const union = [...s0.mutants.map(keyOf), ...s1.mutants.map(keyOf)].sort();
    assert.deepEqual(union, all.mutants.map(keyOf).sort(), `${mutators} shard union mismatch`);
  }
});
