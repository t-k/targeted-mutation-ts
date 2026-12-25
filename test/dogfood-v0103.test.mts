import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectReportUnusedTmtIgnores,
  matchTmtIgnore,
  tmtIgnoreDirectives,
} from '../src/baseline.mjs';
import { KNOWN_RULE_NAMES_LOWER, collectMutations } from '../src/builtin-mutations.mjs';
import { renderBuiltinSwitches } from '../src/builtin-switches.mjs';
import { formatSessionFailure, renderText } from '../src/cli-output.mjs';
import {
  detectSubdirProjectBaselineHints,
  mergeProjectConfig,
  resolveAnalyzePositionals,
} from '../src/project-config.mjs';
import { openReasons, workerStopDetails } from '../src/standard-plan.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const repoNodeModules = fileURLToPath(new URL('../node_modules', import.meta.url));
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

test('New 1: subdir with colocated *.test.tsx or __tests__ defaults PROJECT to "." and emits subdir baseline hint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-subdir-colocated-'));
  try {
    mkdirSync(join(dir, 'src/features/tags/__tests__'), { recursive: true });
    mkdirSync(join(dir, 'packages/app/src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'console-app' }));
    writeFileSync(join(dir, 'src/features/tags/tag-filter.tsx'), 'export const ok = (n: number) => n > 0;\n');
    writeFileSync(join(dir, 'src/features/tags/tag-filter.test.tsx'), 'export {};\n');
    writeFileSync(join(dir, 'src/features/tags/__tests__/extra.test.tsx'), 'export {};\n');
    writeFileSync(join(dir, 'packages/app/package.json'), JSON.stringify({ name: 'sub-app' }));
    writeFileSync(join(dir, 'packages/app/src/index.ts'), 'export const x = 1;\n');

    assert.deepEqual(
      resolveAnalyzePositionals(['src/features/tags'], dir),
      { project: '.', files: ['src/features/tags'] },
    );
    assert.deepEqual(
      resolveAnalyzePositionals(['packages/app'], dir),
      { project: 'packages/app', files: [] },
    );

    const hints = detectSubdirProjectBaselineHints(
      {
        status: 'error',
        fileErrors: [{ file: 'tag-filter.test.tsx', message: "Cannot find package '@/paraglide/messages'" }],
      } as any,
      'src/features/tags',
      [],
      dir,
    );
    assert.equal(hints.length, 1);
    assert.match(hints[0], /targeted-mutation analyze \. src\/features\/tags/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('New 2: unknown config key error includes running targeted-mutation version', () => {
  assert.throws(() => mergeProjectConfig({ unknownKeyName: true }, {}, [], { sourceName: 'targeted-mutation.config.json' }), (error: Error) => {
    assert.match(error.message, /unknown key "unknownKeyName"/);
    assert.ok(error.message.includes(`targeted-mutation ${pkgVersion}`), error.message);
    return true;
  });
});

test('New 3: multiline logical chain reports each dropped operand on its own line so tmt:ignore does not hide siblings', () => {
  const src = [
    'export function isSensitive(s: string) {',
    '  return (',
    '    s.startsWith("a") ||',
    '    s.startsWith("b") ||',
    '    // tmt:ignore[ignored-operand] subsumed by next branch',
    '    s.endsWith("foo.bar") ||',
    '    s.endsWith("bar")',
    '  );',
    '}',
  ].join('\n');
  const rendered = renderBuiltinSwitches(Buffer.from(src), 'mask.ts', () => true, { targeted: true });
  const ignoredOps = rendered.mutants.filter(m => m.mutatorName === 'ignored-operand/v1');
  const onLine6 = ignoredOps.filter(m => m.location.line === 6);
  const onLine3 = ignoredOps.filter(m => m.location.line === 3);
  const onLine4 = ignoredOps.filter(m => m.location.line === 4);
  const onLine7 = ignoredOps.filter(m => m.location.line === 7);

  assert.ok(onLine6.length >= 1, 'expected ignored-operand on line 6');
  assert.ok(onLine6.every(m => m.status === 'ignored' && m.statusReason === 'subsumed by next branch'));
  assert.ok(onLine3.length >= 1 && onLine3.every(m => m.status !== 'ignored'), 'line 3 must stay active');
  assert.ok(onLine4.length >= 1 && onLine4.every(m => m.status !== 'ignored'), 'line 4 must stay active');
  assert.ok(onLine7.length >= 1 && onLine7.every(m => m.status !== 'ignored'), 'line 7 must stay active');
});

test('New 3 & Go New 7: rule@col, rule:mutation, and inline /* tmt:ignore[...] */ scope to a single mutant on a line', () => {
  // rule:mutation for ConditionalExpression:true keeps ConditionalExpression:false active.
  const src1 = 'export const check = (role: string | undefined, set: Set<string>) => role !== undefined && set.has(role); // tmt:ignore[ConditionalExpression:true] only true branch equivalent\n';
  const muts1 = collectMutations(src1, 'a.ts', { targeted: false });
  const condTrue = muts1.filter(m => m.name === 'ConditionalExpression' && m.replacement === 'true');
  const condFalse = muts1.filter(m => m.name === 'ConditionalExpression' && m.replacement === 'false');
  assert.ok(condTrue.length > 0 && condTrue.every(m => m.ignored === 'only true branch equivalent'));
  assert.ok(condFalse.length > 0 && condFalse.every(m => m.ignored === undefined));

  // Inline block comment before one operand hides only that operand's right-drop mutation.
  const src2 = 'export const any = (a: boolean, b: boolean, c: boolean) => a || /* tmt:ignore[ignored-operand] subsumed */ b || c;\n';
  const muts2 = collectMutations(src2, 'b.ts', { targeted: true });
  const ignoredOp2 = muts2.filter(m => m.name === 'ignored-operand/v1');
  const ignoredOnes = ignoredOp2.filter(m => m.ignored === 'subsumed');
  const activeOnes = ignoredOp2.filter(m => m.ignored === undefined);
  assert.equal(ignoredOnes.length, 1);
  assert.ok(activeOnes.length >= 2);

  // rule@col hides only the mutation at that 1-based column.
  const src3 = 'export const any = (a: boolean, b: boolean) => a || b;\n';
  const colOfB = src3.indexOf('b;') + 1;
  const src3Tagged = `export const any = (a: boolean, b: boolean) => a || b; // tmt:ignore[ignored-operand@${colOfB}] right only\n`;
  const muts3 = collectMutations(src3Tagged, 'c.ts', { targeted: true }).filter(m => m.name === 'ignored-operand/v1');
  assert.equal(muts3.filter(m => m.ignored === 'right only').length, 1);
  assert.equal(muts3.filter(m => m.ignored === undefined).length, 1);
});

test('New 6: JSX standalone {/* tmt:ignore[...] */} works, trailing JS comments work, and JSX text // tmt:ignore is never treated as a comment', () => {
  const tsx = [
    'export function Badge(props: { label?: string; count: number }) {',
    '  const hasCount = props.count > 0; // tmt:ignore[comparison-boundary] trailing JS comment',
    '  return (',
    '    <div>',
    '      {/* tmt:ignore[nullish-fallback] empty string intentionally falls back */}',
    '      <span>{props.label ?? "none"}</span>',
    '      <span>{props.count >= 10 ? "big" : "small"}</span> // tmt:ignore not a comment in JSX text',
    '    </div>',
    '  );',
    '}',
  ].join('\n');
  const directives = tmtIgnoreDirectives(tsx, undefined, 'badge.tsx');
  assert.equal(matchTmtIgnore(directives, 1, 'comparison-boundary/v1'), 'trailing JS comment');
  assert.equal(matchTmtIgnore(directives, 5, 'nullish-fallback/v1'), 'empty string intentionally falls back');
  assert.equal(matchTmtIgnore(directives, 6, 'comparison-boundary/v1'), undefined);

  const muts = collectMutations(tsx, 'badge.tsx', { dialect: 'tsx', targeted: true });
  const fallback = muts.filter(m => m.name === 'nullish-fallback/v1');
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].ignored, 'empty string intentionally falls back');

  // Line 7 JSX text `// tmt:ignore` must NOT suppress the `>=` comparison on line 7.
  const line7Offset = tsx.indexOf('props.count >= 10');
  const line7Muts = muts.filter(m => m.start >= line7Offset && m.start < line7Offset + 20);
  assert.ok(line7Muts.length > 0 && line7Muts.every(m => m.ignored === undefined));
});

test('Codex Round 1 regressions: Stryker/bare multiline compat, --list ignored comparison, unused directive isolation, subdir hint escaping, and per-lane workerStopDetails', () => {
  // Must Fix #4: Stryker disable next-line and bare tmt:ignore still suppress multiline logical right-drop.
  const strykerSrc = [
    '// Stryker disable next-line all: keep compat',
    'export const x = (a: boolean, b: boolean) => a ||',
    '  b;',
  ].join('\n');
  const strykerMuts = collectMutations(strykerSrc, 's.ts', { targeted: true });
  assert.ok(strykerMuts.length > 0 && strykerMuts.every(m => m.ignored === 'keep compat'));

  const bareSrc = [
    '// tmt:ignore bare compat',
    'export const y = (a: boolean, b: boolean) => a ||',
    '  b;',
  ].join('\n');
  const bareMuts = collectMutations(bareSrc, 'b.ts', { targeted: true });
  assert.ok(bareMuts.length > 0 && bareMuts.every(m => m.ignored === 'bare compat'));

  // Must Fix #5: unused directive on an unrelated line never borrows another directive's default reason.
  const twoDirectives = [
    '// tmt:ignore[ignored-operand:right]',
    'export const noop = 1;',
    '// tmt:ignore[ignored-operand:left]',
    'export const real = (a: boolean, b: boolean) => a || b;',
  ].join('\n');
  const renderedTwo = renderBuiltinSwitches(Buffer.from(twoDirectives), 'two.ts', () => true, { targeted: true });
  const twoWarnings = collectReportUnusedTmtIgnores([['two.ts', twoDirectives]], { mutants: renderedTwo.mutants }, {
    knownRules: KNOWN_RULE_NAMES_LOWER,
  });
  assert.equal(twoWarnings.length, 1);
  assert.match(twoWarnings[0], /two\.ts:1/);

  // Must Fix #3 & #2: --list marks ignored comparison-boundary as ignored and emits no unused warning;
  // inline /* tmt:ignore[comparison-threshold] */ before RHS also suppresses threshold mutations.
  const dir = mkdtempSync(join(tmpdir(), 'tmt-r1-list-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'r1-list-proj', type: 'module' }));
    writeFileSync(join(dir, 'src/cmp.ts'), [
      'export const f = (a: number) => a >= 10; // tmt:ignore[comparison-boundary] listed ignored',
      'export const g = (a: number) => /* tmt:ignore[comparison-boundary] inline prefix */ a >= 5;',
    ].join('\n') + '\n');

    const listed = spawnSync(process.execPath, [
      cli, 'analyze', '--list', '--format', 'json', 'src/cmp.ts',
    ], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(listed.stderr.includes('Unused tmt:ignore'), false, listed.stderr);
    const listReport = JSON.parse(listed.stdout);
    const boundaries = listReport.mutants.filter(m => m.rule === 'comparison-boundary/v1');
    assert.equal(boundaries.length, 2);
    assert.ok(boundaries.every(m => m.status === 'ignored'), JSON.stringify(boundaries));

    // Should Fix #1: subdir hint preserves negated `!pattern` and absolute paths; `../package.json` does not resolve inside subdir.
    mkdirSync(join(dir, 'src/sub'), { recursive: true });
    writeFileSync(join(dir, 'src/sub/a.ts'), 'export const a = 1;\n');
    assert.deepEqual(
      resolveAnalyzePositionals(['src/sub', '../package.json'], dir),
      { project: '.', files: ['src/sub', '../package.json'] },
    );
    const hints = detectSubdirProjectBaselineHints(
      { status: 'error', errors: ['Failed to resolve import "@/foo"'] } as any,
      'src/sub',
      ['!*.test.ts', '/abs/other.ts'],
      dir,
    );
    assert.equal(hints.length, 1);
    assert.match(hints[0], /!src\/sub\/\*\.test\.ts/);
    assert.match(hints[0], /\/abs\/other\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Should Fix #2: per-lane workerStopDetails maps each lane's unanswered mutants to that lane's stop detail,
  // and later rounds overwrite earlier round details for reassigned mutants.
  const entry = id => ({ id, hits: 1, hitLimit: 100, static: false, tests: ['t1'] });
  const plans = { a: ['t1', 'm1', 't2', 'm2'].map(entry) };
  const events = [
    { module: 'a', stop: 't1', reason: 'control', detail: 'control-failed', laneIds: ['t1', 'm1'] },
    { module: 'a', stop: 't2', reason: 'control', detail: 'control-timeout', laneIds: ['t2', 'm2'] },
    { module: 'a', stop: 't3', reason: 'control', detail: 'control-hits-changed', laneIds: ['t3', 'm1'] },
  ];
  assert.deepEqual(Object.fromEntries(workerStopDetails(plans, events)), {
    m1: 'control-hits-changed',
    m2: 'control-timeout',
  });

  // Round 2 Should Fix #1: multiple inline directives on the same line are tracked independently by comment span key.
  const sameLineTwo = 'export const any = (a: boolean, b: boolean, c: boolean) => a || /* tmt:ignore[ignored-operand:right] ok */ b || /* tmt:ignore[nullish-fallback] unused */ c;\n';
  const renderedSameLine = renderBuiltinSwitches(Buffer.from(sameLineTwo), 'inline.ts', () => true, { targeted: true });
  const sameLineWarnings = collectReportUnusedTmtIgnores([['inline.ts', sameLineTwo]], { mutants: renderedSameLine.mutants }, {
    knownRules: KNOWN_RULE_NAMES_LOWER,
  });
  assert.equal(sameLineWarnings.length, 1);
  assert.match(sameLineWarnings[0], /nullish-fallback/);

  // Round 2 Must Fix: --runner node honors tmt:ignore on comparison-boundary without executing or emitting unused warnings.
  const nodeDir = mkdtempSync(join(tmpdir(), 'tmt-node-ignore-'));
  try {
    mkdirSync(join(nodeDir, 'src'), { recursive: true });
    mkdirSync(join(nodeDir, 'test'), { recursive: true });
    writeFileSync(join(nodeDir, 'package.json'), JSON.stringify({ name: 'node-ignore-proj', type: 'module' }));
    writeFileSync(join(nodeDir, 'src/check.mjs'), [
      '// tmt:ignore[comparison-boundary] boundary waived',
      'export const ok = n => n >= 10;',
    ].join('\n') + '\n');
    writeFileSync(join(nodeDir, 'test/check.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { ok } from '../src/check.mjs';",
      "test('ok', () => { assert.equal(ok(20), true); assert.equal(ok(0), false); });",
    ].join('\n') + '\n');
    const nodeRun = spawnSync(process.execPath, [
      cli, 'analyze', '--runner', 'node', '--test', 'test/check.test.mjs', '--format', 'json', 'src/check.mjs',
    ], { cwd: nodeDir, encoding: 'utf8', timeout: 30_000 });
    assert.equal(nodeRun.status, 2, nodeRun.stderr);
    assert.equal(nodeRun.stderr.includes('Unused tmt:ignore'), false, nodeRun.stderr);
    const nodeReport = JSON.parse(nodeRun.stdout);
    assert.equal(nodeReport.evaluation, 'evaluated');
    const boundaryMutants = nodeReport.mutants.filter(m => m.rule === 'comparison-boundary/v1');
    assert.ok(boundaryMutants.length >= 1 && boundaryMutants.every(m => m.status === 'ignored'), JSON.stringify(nodeReport.mutants));
    assert.equal(nodeReport.diagnostics.filter(d => d.rule === 'comparison-boundary/v1').length, 0);
  } finally {
    rmSync(nodeDir, { recursive: true, force: true });
  }
});

test('New 4: comparison-boundary/v1 and comparison-threshold/v1 honor tmt:ignore[rule] independently in Vitest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-cmp-ignore-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'cmp-ignore-proj', type: 'module' }));
    symlinkSync(repoNodeModules, join(dir, 'node_modules'), 'junction');
    writeFileSync(join(dir, 'src/serialize.ts'), [
      'export function clampOffset(offset: number): string {',
      '  if (offset === 0 || offset === 1) return "small";',
      '  // tmt:ignore[comparison-boundary/v1, comparison-threshold/v1] offset 0 and 1 handled above',
      '  return offset > 0 ? "pos" : "neg";',
      '}',
      'export function partialIgnore(offset: number): string {',
      '  // tmt:ignore[comparison-boundary/v1] only boundary ignored',
      '  return offset >= 10 ? "high" : "low";',
      '}',
    ].join('\n') + '\n');
    writeFileSync(join(dir, 'test/serialize.test.ts'), [
      "import { expect, it } from 'vitest';",
      "import { clampOffset, partialIgnore } from '../src/serialize.ts';",
      "it('covers serialize', () => {",
      '  expect(clampOffset(0)).toBe("small");',
      '  expect(clampOffset(1)).toBe("small");',
      '  expect(clampOffset(5)).toBe("pos");',
      '  expect(clampOffset(-2)).toBe("neg");',
      '  expect(partialIgnore(5)).toBe("low");',
      '  expect(partialIgnore(20)).toBe("high");',
      '});',
    ].join('\n') + '\n');

    const run = spawnSync(process.execPath, [
      cli, 'analyze', 'src/serialize.ts', '--format', 'json',
    ], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    assert.equal(run.status, 2, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.evaluation, 'evaluated');

    // Line 4: both comparison-boundary/v1 and comparison-threshold/v1 must be ignored, no gap on line 4.
    const line4Mutants = report.mutants.filter(m => m.location.line === 4);
    assert.ok(line4Mutants.some(m => m.rule === 'comparison-boundary/v1' && m.status === 'ignored'));
    const line4Gaps = report.diagnostics.filter(d => d.location.line === 4);
    assert.equal(line4Gaps.length, 0, JSON.stringify(line4Gaps));

    // Line 8: comparison-boundary/v1 is ignored, while comparison-threshold/v1 still survives and reports a gap.
    const line8Mutants = report.mutants.filter(m => m.location.line === 8);
    assert.ok(line8Mutants.some(m => m.rule === 'comparison-boundary/v1' && m.status === 'ignored'));
    assert.ok(line8Mutants.some(m => m.rule === 'comparison-threshold/v1' && m.status === 'survived'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('New 4 & New 6: unused tmt:ignore and unknown rule names produce warnings', () => {
  const src = [
    '// tmt:ignore[no-such-rule/v1] typo',
    'export const a = (x: number) => x >= 10;',
    '// tmt:ignore[nullish-fallback] no nullish operator here',
    'export const b = 42;',
  ].join('\n');
  const warnings = collectReportUnusedTmtIgnores([['src/a.ts', src]], { mutants: [] }, {
    knownRules: KNOWN_RULE_NAMES_LOWER,
  });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /unknown rule.*no-such-rule\/v1/);
  assert.match(warnings[1], /Unused tmt:ignore\[nullish-fallback\] at src\/a\.ts:3/);
});

test('New 5: workerStopDetails aggregates sub-reasons and renderText shows breakdown inside worker-stopped', () => {
  const entry = id => ({ id, hits: 1, hitLimit: 100, static: false, tests: ['t1'] });
  const plans = {
    a: ['triggerA', 'afterA1', 'afterA2'].map(entry),
    b: ['triggerB', 'afterB1'].map(entry),
  };
  const events = [
    { module: 'a', stop: 'triggerA', reason: 'control', detail: 'control-failed' },
    { module: 'b', stop: 'triggerB', reason: 'control', detail: 'control-timeout' },
  ];
  assert.deepEqual(Object.fromEntries(openReasons(plans, events)), {
    triggerA: 'control-differs',
    afterA1: 'worker-stopped',
    afterA2: 'worker-stopped',
    triggerB: 'control-differs',
    afterB1: 'worker-stopped',
  });
  assert.deepEqual(Object.fromEntries(workerStopDetails(plans, events)), {
    afterA1: 'control-failed',
    afterA2: 'control-failed',
    afterB1: 'control-timeout',
  });

  const text = renderText({
    runner: 'vitest',
    evaluation: 'evaluated',
    mutants: [],
    diagnostics: [],
    trials: {
      isolated: 5,
      fallbackReasons: { 'worker-stopped': 3, 'control-differs': 2 },
      workerStopReasons: { 'control-failed': 2, 'control-timeout': 1 },
    },
  });
  assert.match(text, /Isolated fallback \(5 edits\): 3 worker-stopped \(2 edits after control-failed, 1 edit after control-timeout\), 2 control-differs\./);
});

test('New 7: formatSessionFailure and renderText include activeMutants when a session crashes', () => {
  const failure = formatSessionFailure({
    runnerLabel: 'Vitest',
    events: [{
      error: 'Unhandled rejection in Vitest session: connect ECONNREFUSED 127.0.0.1:3000',
      activeMutants: [{ id: 'm-42', file: 'src/lib/fetch.ts', line: 88 }],
    }],
    run: { status: 1, stderr: 'Error: connect ECONNREFUSED 127.0.0.1:3000' },
  });
  assert.deepEqual(failure.activeMutants, [{ id: 'm-42', file: 'src/lib/fetch.ts', line: 88 }]);
  const text = renderText({
    runner: 'vitest',
    evaluation: 'incomplete',
    mutants: [],
    diagnostics: [],
    sessionFailure: failure,
  });
  assert.match(text, /Session failure: Unhandled rejection in Vitest session: connect ECONNREFUSED 127\.0\.0\.1:3000 \(while evaluating: src\/lib\/fetch\.ts:88 \[m-42\]\)/);
});

test('PICT matrix: verification/pict/dogfood-v0103-ignore.tsv covers all 24 placement x selector x rule combinations', () => {
  const tsv = readFileSync(new URL('../verification/pict/dogfood-v0103-ignore.tsv', import.meta.url), 'utf8').trim();
  const rows = tsv.split('\n').slice(1).map(line => line.split('\t'));
  assert.equal(rows.length, 24);

  const ruleMap = {
    ComparisonBoundary: { name: 'comparison-boundary/v1', mutation: '>', form: undefined },
    ComparisonThreshold: { name: 'comparison-threshold/v1', mutation: '11', form: undefined },
    LogicalChainOperand: { name: 'ignored-operand/v1', mutation: 'right', form: 'right' },
    NullishFallback: { name: 'nullish-fallback/v1', mutation: 'or', form: 'or' },
    BuiltinSyntax: { name: 'ConditionalExpression', mutation: 'true', form: undefined },
  };

  for (const [placement, selector, ruleFamily] of rows) {
    const info = ruleMap[ruleFamily];
    const targetCol = placement === 'InlineExprBlock' ? 28 : 10;
    const selectorText = selector === 'BareAll' ? ''
      : selector === 'RuleName' ? `[${info.name}]`
      : selector === 'RuleAtCol' ? `[${info.name}@${targetCol}]`
      : `[${info.name}:${info.mutation}]`;
    let src;
    let targetLine;
    let offset = 0;
    if (placement === 'StandaloneAbove') {
      src = `// tmt:ignore${selectorText} pict-reason\nconst x = a || b;\n`;
      targetLine = 1;
    } else if (placement === 'TrailingLine') {
      src = `const x = a || b; // tmt:ignore${selectorText} pict-reason\n`;
      targetLine = 0;
    } else if (placement === 'JsxStandaloneBlock') {
      src = `export const C = () => (\n  <div>\n    {/* tmt:ignore${selectorText} pict-reason */}\n    <span>{a ?? b}</span>\n  </div>\n);\n`;
      targetLine = 3;
    } else {
      const prefix = `const x = a || /* tmt:ignore${selectorText} pict-reason */ `;
      offset = prefix.length;
      src = `${prefix}b;\n`;
      targetLine = 0;
    }
    const directives = tmtIgnoreDirectives(src, undefined, 'pict.tsx');
    const matched = matchTmtIgnore(directives, targetLine, info.name, {
      column: targetCol,
      replacement: info.mutation,
      form: info.form,
      offset,
    });
    assert.equal(matched, 'pict-reason', `Failed PICT row: ${placement} / ${selector} / ${ruleFamily}`);
  }
});

test('all declined node edits suggest skipping warm trials', () => {
  const text = renderText({ runner: 'node', trials: { isolated: 3, inWorker: 0, fallbackReasons: { 'cannot-run-again': 3 } } });
  assert.match(text, /Isolated fallback \(3 edits\).*cannot-run-again.*--isolated-trials/);
});

test('isolated advice requires a warm attempt', () => {
  for (const reason of ['worker-env', 'after-failed-trial', 'unsupported-node', 'control-differs', 'worker-stopped']) {
    const text = renderText({ runner: 'node', trials: { isolated: 1, inWorker: 0, fallbackReasons: { [reason]: 1 } } });
    assert.equal(text.includes('--isolated-trials'), ['control-differs', 'worker-stopped'].includes(reason), reason);
  }
});
