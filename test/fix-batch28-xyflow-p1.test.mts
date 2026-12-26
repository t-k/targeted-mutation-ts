import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { diagnoseProject, shellArgument } from '../src/doctor.mjs';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { analyze, reachabilityProbeOffset } from '../src/analysis.mjs';
import { tmtIgnoreLineSymbol } from '../src/baseline.mjs';
import * as pw from '../src/playwright.mjs';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'xyflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function random() {
  let state = 281;
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * n);
  };
}

test('doctor selects the first runnable config and scopes alternatives from the workspace', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'package.json'), '{"workspaces":["tests/*"]}');
  const dir = join(root, 'tests/playwright');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'playwright.a.config.ts'), '/* export default {} */ export function shared() {} // module.exports = {}');
  writeFileSync(join(dir, 'playwright.react.config.ts'), 'export default {}');
  writeFileSync(join(dir, 'playwright.svelte.config.ts'), 'module.exports = {}');
  for (const external of [false, true]) {
    if (external) {
      writeFileSync(join(dir, 'tsconfig.json'), '{"extends":"../../tsconfig.json"}');
      writeFileSync(join(dir, 'app.ts'), 'export const ok = n => n > 1');
    }
    const report = diagnoseProject(dir, [], { projectArgument: 'tests/playwright' });
    assert.deepEqual(report.runner.configFiles, ['playwright.react.config.ts', 'playwright.svelte.config.ts']);
    assert.match(report.recommended.command, /analyze \. .*--config tests\/playwright\/playwright.react.config.ts/);
    assert.match(report.warnings.find(w => w.code === 'playwright-config')!.suggestion!, /--config tests\/playwright\/playwright.svelte.config.ts/);
    if (!external) {
      assert.match(report.warnings.find(w => w.code === 'no-sources')!.suggestion!, /workspace root.*--config tests\/playwright\/playwright.react.config.ts/);
      assert.doesNotMatch(report.recommended.command, /analyze \. tests\/playwright /);
    }
  }
});

test('only empty browser packages switch to the workspace without tsconfig references', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'package.json'), '{"workspaces":["pkg"]}');
  const dir = join(root, 'pkg');
  mkdirSync(dir);
  const options = { projectArgument: 'pkg' };
  writeFileSync(join(dir, 'e2e.config.ts'), 'export default {}');
  const e2e = diagnoseProject(dir, [], { ...options, runner: 'e2e' });
  assert.match(e2e.recommended.command, /analyze \. --runner e2e --config pkg\/e2e.config.ts/);
  const node = diagnoseProject(dir, [], { ...options, runner: 'node' });
  assert.match(node.recommended.command, /analyze pkg /);
  assert.equal(node.warnings.find(w => w.code === 'no-sources')?.suggestion, 'Name the files to analyze.');
  writeFileSync(join(dir, 'playwright.a.config.ts'), 'export default {}');
  writeFileSync(join(dir, 'app.ts'), 'export const f = n => n > 1');
  const local = diagnoseProject(dir, [], { ...options, runner: 'playwright' });
  assert.match(local.recommended.command, /analyze pkg .*--config playwright.a.config.ts/);
});

test('doctor uses AST for custom Playwright configs, preserves standard names, and warns when only helpers exist', t => {
  const root = fixture(t);

  // Standard playwright.config.ts is never excluded even without a detectable default export.
  const stdDir = join(root, 'std');
  mkdirSync(stdDir);
  writeFileSync(join(stdDir, 'playwright.config.ts'), 'export function helperOnly() {}');
  const stdReport = diagnoseProject(stdDir);
  assert.deepEqual(stdReport.runner.configFiles, ['playwright.config.ts']);

  // Custom configs: AST distinguishes real default exports from string literals, comments, type-only exports, and non-default CJS assignments.
  const astDir = join(root, 'ast');
  mkdirSync(astDir);
  writeFileSync(join(astDir, 'playwright.01-helper-str.config.ts'), 'export const text = "export default {}"; export const glob = "**/*.setup.ts";');
  writeFileSync(join(astDir, 'playwright.01b-helper-type.config.ts'), 'type C = {}; export type { C as default }; export { default as helper } from "./base";');
  writeFileSync(join(astDir, 'playwright.01c-helper-cjs.config.ts'), 'other.exports = {}; module.other = {}; exports.helper = {}; other.default = {}; module.exports.helper = {}; a.b.exports = {}; if (a === b) {}');
  writeFileSync(join(astDir, 'playwright.02-fn.config.ts'), 'export default function makeConfig() { return {}; }');
  writeFileSync(join(astDir, 'playwright.03-reexport.config.ts'), 'export { default } from "./base";');
  writeFileSync(join(astDir, 'playwright.04-named.config.ts'), 'const c = {}; export { c as default };');
  writeFileSync(join(astDir, 'playwright.05-ts-assign.config.ts'), 'const c = {}; export = c;');
  writeFileSync(join(astDir, 'playwright.06-cjs.config.ts'), 'if (process.env.CI) { module.exports = {}; }');
  writeFileSync(join(astDir, 'playwright.07-cjs-default.config.ts'), 'exports.default = {};');
  writeFileSync(join(astDir, 'playwright.07b-cjs-mod-default.config.ts'), 'module.exports.default = {};');
  writeFileSync(join(astDir, 'playwright.08-unparseable.config.ts'), 'export const broken = {{{;');
  const astReport = diagnoseProject(astDir);
  assert.deepEqual(astReport.runner.configFiles, [
    'playwright.02-fn.config.ts',
    'playwright.03-reexport.config.ts',
    'playwright.04-named.config.ts',
    'playwright.05-ts-assign.config.ts',
    'playwright.06-cjs.config.ts',
    'playwright.07-cjs-default.config.ts',
    'playwright.07b-cjs-mod-default.config.ts',
    'playwright.08-unparseable.config.ts',
  ]);

  // When every candidate is a helper without a default export, do not auto-select --config; emit playwright-config warning only.
  const helperDir = join(root, 'helpers');
  mkdirSync(helperDir);
  writeFileSync(join(helperDir, 'playwright.a.config.ts'), 'export const setup = "**/*.setup.ts";');
  writeFileSync(join(helperDir, 'playwright.b.config.ts'), 'export const msg = "module.exports = {}";');
  writeFileSync(join(helperDir, 'app.ts'), 'export const f = n => n > 1;');
  const helperReport = diagnoseProject(helperDir, [], { runner: 'playwright' });
  assert.deepEqual(helperReport.runner.configFiles, []);
  assert.doesNotMatch(helperReport.recommended.command, /--config/);
  const warn = helperReport.warnings.find(w => w.code === 'playwright-config');
  assert.ok(warn);
  assert.match(warn.suggestion!, /Pass --config <path>/);
});

test('shellArgument round-trips control characters and quotes through /bin/bash and zsh', () => {
  assert.equal(shellArgument("a'b\\c\n"), "$'a\\'b\\\\c\\012'");
  assert.equal(shellArgument('a\u0080b'), "$'a\\302\\200b'");
  const cases = [
    "a\nb\tc'd\\e",
    'lead\x010\x077\x1b[31mred\x1b[0m',
    'del\x7f0c1\u0080\u0085\u009b7end',
    "mix'\\'\r\n\f\v012",
  ];
  const shells = ['/bin/bash', ...(spawnSync('zsh', ['-c', 'exit 0']).status === 0 ? ['zsh'] : [])];
  for (const shell of shells) {
    for (const input of cases) {
      const quoted = shellArgument(input);
      assert.doesNotMatch(quoted, /[\u0000-\u001f\u007f-\u009f]/);
      assert.doesNotMatch(quoted, /\\u[0-9a-f]{4}/i);
      const out = execFileSync(shell, ['-c', `printf '%s' ${quoted}`], { encoding: 'utf8' });
      assert.equal(out, input, `${shell} failed to round-trip ${JSON.stringify(input)} via ${quoted}`);
    }
  }
});

test('doctor PBT keeps control characters out of commands and preserves config selection', t => {
  const rnd = random();
  const root = fixture(t);
  for (let i = 0; i < 120; i++) {
    const dir = join(root, String(i));
    mkdirSync(dir);
    const name = "playwright.b'" + String.fromCharCode(1 + rnd(31)) + i + '.config.ts';
    writeFileSync(join(dir, name), ['exports.default = {}', 'module.exports = {}', 'export default {}'][rnd(3)]);
    writeFileSync(join(dir, 'playwright.z.config.ts'), 'export default {}');
    if (rnd(2)) writeFileSync(join(dir, 'playwright.a.config.ts'), '// exports.default = {}');
    const report = diagnoseProject(dir);
    assert.equal(report.runner.configFiles[0], name);
    assert.match(report.recommended.command, /--config \$'playwright\.b/);
    assert.doesNotMatch(report.recommended.command, /[\x00-\x1f]/);
  }
});

test('typeof PICT and PBT keep standard strings and suppress only active pure duplicates', () => {
  function check(op: string, left: boolean, pure: boolean, enabled: boolean, value: string) {
    const a = pure ? 'typeof n' : 'typeof f()';
    const b = JSON.stringify(value);
    const text = left ? `${a} ${op} ${b}` : `${b} ${op} ${a}`;
    for (const targeted of [true, false]) {
      const mutations = collectMutations(text, 'x.ts', { targeted, excludeRules: enabled ? [] : ['equality-constant/v1'] });
      assert.equal(mutations.some(m => m.name === 'StringLiteral' && m.replacement === '""'), !(targeted && pure && enabled), text);
      if (targeted && enabled) assert.ok(mutations.some(m => m.name === 'equality-constant/v1' && m.targeted?.form === String(op.startsWith('!'))));
    }
  }
  const strings = (expr: string) => collectMutations(expr, 'x.ts', { targeted: true }).filter(m => m.name === 'StringLiteral');
  assert.equal(strings("typeof n === ''")[0].replacement, '"tmt-mutated"');
  assert.equal(strings("n === 'number'").length, 1);
  // NoSubstitutionTemplateLiteral on typeof is suppressed in targeted/full, preserved in standard, and empty template keeps `tmt-mutated`.
  assert.equal(strings('typeof n === `number`').length, 0);
  assert.equal(strings('`number` === typeof n').length, 0);
  assert.equal(collectMutations('typeof n === `number`', 'x.ts', { targeted: false }).filter(m => m.name === 'StringLiteral').length, 1);
  assert.equal(strings('typeof n === ``')[0].replacement, '`tmt-mutated`');
  assert.equal(strings('typeof n === `${x}`').length, 1);
  for (const op of ['===', '==', '!==', '!=']) {
    for (const form of ['true', 'false']) {
      const edits = strings(`typeof n ${op} 'number' // tmt:ignore[equality-constant:${form}] intentional`);
      assert.equal(edits.length, Number(form === String(op.startsWith('!'))));
    }
  }
  const ops = { eq: '==', ne: '!=', strictEq: '===', strictNe: '!==' };
  for (const row of readFileSync(new URL('../verification/pict/xyflow-typeof.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1)) {
    const [op, side, operand, rule] = row.split('\t');
    check(ops[op], side === 'left', operand === 'pure', rule === 'on', 'number');
  }
  const rnd = random();
  for (let i = 0; i < 120; i++) check(Object.values(ops)[rnd(4)], Boolean(rnd(2)), true, true, String(rnd(9999)));
});

test('warm ETA PBT includes control and fixed costs without doubling serverStatic', () => {
  const rnd = random();
  for (let i = 0; i < 120; i++) {
    const reached = rnd(10000), count = rnd(20) + 1, fixed = rnd(5000), staticMs = rnd(10000);
    const estimate = pw.warmTrialMs(reached, count, fixed, staticMs);
    assert.equal(estimate, staticMs + 2 * reached + count * fixed);
    assert.ok(pw.warmTrialMs(reached + 1, count, fixed, staticMs) >= estimate);
    assert.ok(pw.warmTrialMs(reached, count + 1, fixed, staticMs) >= estimate);
    assert.ok(pw.warmTrialMs(reached, count, fixed + 1, staticMs) >= estimate);
    assert.equal(pw.warmTrialMs(reached, count, fixed, staticMs + 100) - estimate, 100);
  }
  assert.equal(pw.warmTrialMs(0, 0, 0), 0);
  assert.equal(pw.warmTrialMs(0, 0, 0, 5000), 5000);
});

test('unrelated Playwright fallback and audit never enable reachability probes', async () => {
  for (const audit of [false, true]) {
    const progress: string[] = [];
    await analyzeOperators('.', [], { runner: 'playwright', audit, onProgress: msg => progress.push(msg) }, {
      analyze: (_root, _files, options) => {
        assert.ok(!options.probeReachability);
        return { evaluation: 'no_sites', mutants: [], diagnostics: [] };
      },
      analyzePlaywrightSession: async () => ({ evaluation: 'unsupported_session', unsupportedReason: 'worker-stopped' }),
    } as any);
    assert.doesNotMatch(progress.join(' '), /prebuilt/i);
  }
});

test('fallback probes each file once and skips only unchanged passing suites', async t => {
  const root = fixture(t);
  const pkg = join(root, 'node_modules/@playwright/test');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"@playwright/test","version":"1.65.0"}');
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, 'playwright.config.js'), 'module.exports = {}');
  const files = ['dist.js', 'live.js', 'single.js'];
  const source = 'exports.ok = n => n >= 1; exports.hi = n => n < 5; // trailing';
  const single = 'exports.ok = n => n >= 1;';
  for (const file of files) writeFileSync(join(root, file), file === 'single.js' ? single : source);
  const log = join(root, 'runs');
  writeFileSync(join(pkg, 'cli.js'), `
const fs = require('node:fs');
const changed = ${JSON.stringify(files)}.find(f => fs.readFileSync(f,'utf8') !== (f === 'single.js' ? ${JSON.stringify(single)} : ${JSON.stringify(source)}));
const probe = changed && fs.readFileSync(changed,'utf8').includes('__tmt_reachability_probe__');
fs.appendFileSync(${JSON.stringify(log)}, (changed || 'baseline') + (probe ? ':probe' : '') + '\\n');
const pass = changed === undefined || changed === 'dist.js';
const tests = [{projectName:'chromium',status:pass?'expected':'unexpected',results:[{status:pass?'passed':'failed',retry:0,errors:[]}]}];
const specs = [{id:'a',file:'a.spec.js',title:'a',tests}];
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,JSON.stringify({config:{rootDir:process.cwd(),projects:[{name:'chromium'}]},suites:[{title:'a',file:'a.spec.js',specs}],errors:[]}));
process.exitCode = pass ? 0 : 1;`);
  const hook = `node -e "if(require('fs').readFileSync(process.argv[1],'utf8').endsWith('live.js:probe\\n')) setTimeout(()=>require('fs').appendFileSync(process.argv[1],'reset\\n'),150)" ${JSON.stringify(log)}`;
  const progress: string[] = [];
  const report = await analyzeOperators(root, files, { runner: 'playwright', 'after-failed-trial': hook, onProgress: msg => progress.push(msg) }, {
    analyze, analyzePlaywrightSession: async () => ({ evaluation: 'unsupported_session', unsupportedReason: 'no-runtime-switch-observations' }),
  } as any);
  assert.match(progress.slice(0, progress.indexOf('Running baseline tests...')).join(' '), /prebuilt/i);
  assert.equal(report.evaluation, 'incomplete', JSON.stringify(report.baseline));
  assert.equal(report.sourceApplication, 'unconfirmed');
  const runs = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(runs[runs.indexOf('live.js:probe') + 1], 'reset');
  for (const file of files) {
    const edits = report.mutants.filter(m => m.location.file === file);
    assert.equal(edits.length, file === 'single.js' ? 1 : 2);
    assert.equal(runs.filter(r => r === file + ':probe').length, file === 'single.js' ? 0 : 1);
    assert.equal(runs.filter(r => r === file).length, file !== 'dist.js' ? edits.length : 0);
    assert.ok(edits.every(m => m.status === (file !== 'dist.js' ? 'killed' : 'unevaluated')));
    assert.equal(readFileSync(join(root, file), 'utf8'), file === 'single.js' ? single : source);
  }
  assert.doesNotMatch(progress.join(' '), /survived/);

  const controller = new AbortController();
  const interrupted = await analyze(root, ['dist.js'], {
    runner: 'playwright', mutators: 'targeted', probeReachability: true, signal: controller.signal,
    onProgress: msg => { if (msg.startsWith('Trials: 1/')) controller.abort('SIGINT'); },
  });
  assert.equal(interrupted.evaluation, 'incomplete');
  assert.match(interrupted.mutants[0].statusReason, /reachability probe/);
  assert.match(interrupted.mutants[0].statusReason, /prebuilt bundle|module load errors/);
  assert.match(interrupted.mutants[1].statusReason, /Interrupted by signal/);
});

test('reachabilityProbeOffset inserts after directives/imports before CJS early return and falls back on parse errors', () => {
  const cjsEarly = Buffer.from("'use strict';\nif (globalThis.__early) return;\nexports.a = 1;\n");
  const cjsAt = reachabilityProbeOffset('early.cjs', cjsEarly);
  assert.ok(cjsAt > cjsEarly.indexOf("'use strict'"));
  assert.ok(cjsAt <= cjsEarly.indexOf('if (globalThis.__early) return;'));
  // Executing the probed CJS throws before reaching the early return.
  const probedCjs = Buffer.concat([cjsEarly.subarray(0, cjsAt), Buffer.from("\n;throw new Error('__tmt_reachability_probe__');\n"), cjsEarly.subarray(cjsAt)]).toString('utf8');
  assert.throws(() => new Function('exports', probedCjs)({}), /__tmt_reachability_probe__/);

  const esm = Buffer.from("/* 日本語コメント */\n'use strict';\nimport a from './a.js';\nimport type { T } from './t.js';\nexport const x = 1;\n");
  const esmAt = reachabilityProbeOffset('mod.ts', esm);
  const esmBefore = esm.subarray(0, esmAt).toString('utf8');
  const esmAfter = esm.subarray(esmAt).toString('utf8');
  assert.match(esmBefore, /import type \{ T \} from '\.\/t\.js';$/);
  assert.match(esmAfter, /^\nexport const x = 1;/);

  const shebang = Buffer.from("#!/usr/bin/env node\nconst x = 1;\n");
  const shebangAt = reachabilityProbeOffset('cli.js', shebang);
  assert.equal(shebang.subarray(0, shebangAt).toString('utf8'), '#!/usr/bin/env node\n');

  const broken = Buffer.from('export const = {{{;');
  assert.equal(reachabilityProbeOffset('broken.ts', broken), broken.length);
});

test('reachability probe inserts at top-level executable position and preserves audit-ignores, priorKilled, and incomplete evaluation', async t => {
  const root = fixture(t);
  const pkg = join(root, 'node_modules/@playwright/test');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"@playwright/test","version":"1.65.0"}');
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, 'playwright.config.js'), 'module.exports = {}');

  const cjsFile = `'use strict';\nexports.a = n => n >= 1;\nexports.b = n => n < 5;\n`;
  // Unchanged file with an audit-ignored mutant and a sampledPrior mutant.
  const ignoredAndPrior = `exports.a = n => n >= 1; // tmt:ignore[comparison-boundary/v1] intentional\nexports.b = n => n < 5;\n`;
  writeFileSync(join(root, 'cjs-top.js'), cjsFile);
  writeFileSync(join(root, 'ignored-prior.js'), ignoredAndPrior);

  const probeLog = join(root, 'probe-log.json');
  writeFileSync(join(pkg, 'cli.js'), `
const fs = require('node:fs');
const cjs = fs.readFileSync('cjs-top.js', 'utf8');
const ign = fs.readFileSync('ignored-prior.js', 'utf8');
let pass = true;
if (cjs.includes('__tmt_reachability_probe__')) {
  const log = fs.existsSync(${JSON.stringify(probeLog)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(probeLog)}, 'utf8')) : {};
  log['cjs-top.js'] = cjs;
  fs.writeFileSync(${JSON.stringify(probeLog)}, JSON.stringify(log));
  try { new Function('exports', cjs)({}); pass = true; } catch { pass = false; }
} else if (cjs !== ${JSON.stringify(cjsFile)}) {
  pass = false;
} else if (ign.includes('__tmt_reachability_probe__')) {
  // Simulate prebuilt bundle: probe passes!
  pass = true;
}
const tests = [{projectName:'chromium',status:pass?'expected':'unexpected',results:[{status:pass?'passed':'failed',retry:0,errors:[]}]}];
const specs = [{id:'a',file:'a.spec.js',title:'a',tests}];
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,JSON.stringify({config:{rootDir:process.cwd(),projects:[{name:'chromium'}]},suites:[{title:'a',file:'a.spec.js',specs}],errors:[]}));
process.exitCode = pass ? 0 : 1;`);

  const cjsReport = await analyze(root, ['cjs-top.js'], { runner: 'playwright', mutators: 'targeted', probeReachability: true });
  assert.equal(cjsReport.evaluation, 'evaluated');
  assert.ok(cjsReport.mutants.every(m => m.status === 'killed'));
  const logged = JSON.parse(readFileSync(probeLog, 'utf8'));
  const probeIdx = logged['cjs-top.js'].indexOf('__tmt_reachability_probe__');
  const directiveIdx = logged['cjs-top.js'].indexOf("'use strict'");
  const exportIdx = logged['cjs-top.js'].indexOf('exports.a');
  assert.ok(probeIdx > directiveIdx && probeIdx < exportIdx, `probe must be after directive and before first statement: ${logged['cjs-top.js']}`);

  // Direct analyze() call with audit-ignores + skipKilledMap + sample-prior-killed on an unchanged file.
  const swapOffset = ignoredAndPrior.indexOf('<');
  const priorMap = new Map([
    [`ignored-prior.js:swap:${swapOffset}:<=`, { tests: [{ name: 't' }] }],
  ]);
  const direct = await analyze(root, ['ignored-prior.js'], {
    runner: 'playwright',
    mutators: 'targeted',
    probeReachability: true,
    'audit-ignores': true,
    skipKilledMap: priorMap,
    'sample-prior-killed': 1,
  });
  assert.equal(direct.evaluation, 'incomplete');
  const ignoredMutant = direct.mutants.find(m => m.location.line === 1);
  assert.equal(ignoredMutant.status, 'ignored');
  assert.equal(ignoredMutant.evidence, 'ignored');
  assert.equal(ignoredMutant.auditStatus, 'unevaluated');
  assert.ok(ignoredMutant[tmtIgnoreLineSymbol]);
  const sampledMutant = direct.mutants.find(m => m.location.line === 2);
  assert.equal(sampledMutant.status, 'unevaluated');
  assert.deepEqual(sampledMutant.priorKilled, { status: 'killed', tests: [{ name: 't' }] });
});

test('no-runtime-switch-observations emits stderr warning once without --progress and keeps --format json stdout valid', async t => {
  const root = fixture(t);
  const pkg = join(root, 'node_modules/@playwright/test');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"@playwright/test","version":"1.65.0"}');
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, 'playwright.config.js'), 'module.exports = {}');
  writeFileSync(join(root, 'dist.js'), 'exports.ok = n => n >= 1; exports.hi = n => n < 5;');
  writeFileSync(join(pkg, 'cli.js'), `
const fs = require('node:fs');
const tests = [{projectName:'chromium',status:'expected',results:[{status:'passed',retry:0,errors:[]}]}];
const specs = [{id:'a',file:'a.spec.js',title:'a',tests}];
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,JSON.stringify({config:{rootDir:process.cwd(),projects:[{name:'chromium'}]},suites:[{title:'a',file:'a.spec.js',specs}],errors:[]}));
process.exitCode = 0;`);

  // Subprocess without --progress: stderr gets the warning once before source-rewrite, stdout stays valid JSON.
  const script = `
import { analyzeOperators } from ${JSON.stringify(new URL('../src/operator-analysis.mjs', import.meta.url).href)};
import { analyze } from ${JSON.stringify(new URL('../src/analysis.mjs', import.meta.url).href)};
const report = await analyzeOperators(${JSON.stringify(root)}, ['dist.js'], { runner: 'playwright' }, {
  analyze,
  analyzePlaywrightSession: async () => ({ evaluation: 'unsupported_session', unsupportedReason: 'no-runtime-switch-observations' }),
});
process.stdout.write(JSON.stringify(report) + '\\n');
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const warnings = run.stderr.match(/Warning: Playwright may be serving a prebuilt bundle\./g) ?? [];
  assert.equal(warnings.length, 1, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.evaluation, 'incomplete');
  assert.equal(parsed.sessionFallbackReason, 'no-runtime-switch-observations');
});

test('doctor prefers nested standard playwright.config over alphabetical custom config, falls back past root helpers, and handles bracket CJS / type-only / shadowed module', async t => {
  // 1. Nested standard config beats alphabetically earlier custom config; root helper falls back to nested configs.
  const nested = fixture(t);
  writeFileSync(join(nested, 'package.json'), JSON.stringify({ devDependencies: { '@playwright/test': '1.65.1' } }));
  writeFileSync(join(nested, 'playwright.helper.config.ts'), 'export const base = { retries: 1 };\n');
  mkdirSync(join(nested, 'e2e'), { recursive: true });
  writeFileSync(join(nested, 'e2e/playwright.a.config.ts'), 'export default { testDir: "./" };\n');
  writeFileSync(join(nested, 'e2e/playwright.config.ts'), 'export default { testDir: "./", webServer: { command: "npm start", url: "http://127.0.0.1:3000" } };\n');
  writeFileSync(join(nested, 'e2e/smoke.spec.ts'), 'import { test } from "@playwright/test"; test("ok", () => {});\n');
  mkdirSync(join(nested, 'src'), { recursive: true });
  writeFileSync(join(nested, 'src/a.ts'), 'export const f = (n: number) => n >= 1;\n');
  const r1 = await diagnoseProject(nested, [], { projectArgument: '.' });
  assert.match(r1.recommended.command, /--config e2e\/playwright\.config\.ts\b/);
  assert.equal(r1.warnings.some(w => w.code === 'playwright-webserver'), false);

  // 2. Bracket CJS export is runnable; type-only export default interface and shadowed module param are excluded.
  const cjsEdge = fixture(t);
  writeFileSync(join(cjsEdge, 'package.json'), JSON.stringify({ devDependencies: { '@playwright/test': '1.65.1' } }));
  writeFileSync(join(cjsEdge, 'playwright.01-typeonly.config.ts'), 'export default interface Config { retries: number }\n');
  writeFileSync(join(cjsEdge, 'playwright.02-shadow.config.ts'), 'export function helper(module: { exports: unknown }) { module.exports = { retries: 1 }; }\n');
  writeFileSync(join(cjsEdge, 'playwright.03-bracket.config.cjs'), 'module["exports"] = { webServer: { command: "npm start", url: "http://127.0.0.1:3000" } };\n');
  mkdirSync(join(cjsEdge, 'src'), { recursive: true });
  writeFileSync(join(cjsEdge, 'src/a.ts'), 'export const f = (n: number) => n >= 1;\n');
  const r2 = await diagnoseProject(cjsEdge, [], { projectArgument: '.' });
  assert.deepEqual(r2.runner.configFiles, ['playwright.03-bracket.config.cjs']);
  assert.match(r2.recommended.command, /--config playwright\.03-bracket\.config\.cjs\b/);
});

test('probeReachability marks evaluation incomplete when all skipped edits are audit-ignored', async t => {
  const root = fixture(t);
  const pkg = join(root, 'node_modules/@playwright/test');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"@playwright/test","version":"1.65.0"}');
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, 'playwright.config.js'), 'module.exports = {}');
  writeFileSync(join(root, 'all-ignored.js'), [
    'exports.a = n => n >= 1; // tmt:ignore reason-a',
    'exports.b = n => n < 5; // tmt:ignore reason-b',
  ].join('\n'));
  writeFileSync(join(pkg, 'cli.js'), `
const fs = require('node:fs');
const tests = [{projectName:'chromium',status:'expected',results:[{status:'passed',retry:0,errors:[]}]}];
const specs = [{id:'a',file:'a.spec.js',title:'a',tests}];
fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,JSON.stringify({config:{rootDir:process.cwd(),projects:[{name:'chromium'}]},suites:[{title:'a',file:'a.spec.js',specs}],errors:[]}));
process.exitCode = 0;`);

  const report = await analyze(root, ['all-ignored.js'], {
    runner: 'playwright',
    mutators: 'targeted',
    probeReachability: true,
    'audit-ignores': true,
  });
  assert.equal(report.evaluation, 'incomplete');
  assert.equal(report.mutants.length, 2);
  assert.ok(report.mutants.every(m => m.status === 'ignored' && m.auditStatus === 'unevaluated'));
});
