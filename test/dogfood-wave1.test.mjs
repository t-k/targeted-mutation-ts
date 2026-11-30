import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectReportUnusedTmtIgnores,
  matchTmtIgnore,
  tmtIgnoreDirectives,
} from '../src/baseline.mjs';
import { KNOWN_RULE_NAMES_LOWER, collectMutations } from '../src/builtin-mutations.mjs';
import { renderBuiltinSwitches } from '../src/builtin-switches.mjs';
import { renderText } from '../src/cli-output.mjs';
import { assessIsolatedPlaywrightPass } from '../src/playwright-plan.mjs';
import { assessTrial } from '../src/standard-plan.mjs';

test('W1-1 (OB-01): tmt:ignore[ignored-operand@leftCol] only ignores the left operand, not the sibling right operand', () => {
  const line2 = '  if (member.suspendedUntil != null && member.suspendedUntil > today) return false;';
  const leftCol = line2.indexOf('member.suspendedUntil') + 1;
  const rightCol = line2.lastIndexOf('member.suspendedUntil') + 1;
  const code = `// tmt:ignore[ignored-operand@${leftCol}] guard\n${line2}\n`;
  const muts = collectMutations(code, 'src/fees.ts', { targeted: true })
    .filter(m => m.name === 'ignored-operand/v1');
  assert.equal(muts.length, 2);
  const left = muts.find(m => m.targeted?.form === 'left');
  const right = muts.find(m => m.targeted?.form === 'right');
  assert.equal(left.ignored, 'guard', 'left operand at @leftCol must be ignored');
  assert.equal(right.ignored, undefined, `right operand at col ${rightCol} must NOT be ignored by @${leftCol}`);

  const codeRight = `// tmt:ignore[ignored-operand@${rightCol}] right only\n${line2}\n`;
  const mutsRight = collectMutations(codeRight, 'src/fees.ts', { targeted: true })
    .filter(m => m.name === 'ignored-operand/v1');
  assert.equal(mutsRight.find(m => m.targeted?.form === 'left').ignored, undefined);
  assert.equal(mutsRight.find(m => m.targeted?.form === 'right').ignored, 'right only');
});

test('W1-1 (OB-02): single-line chained a && b && c separates outer left-drop column from inner left-drop column', () => {
  const line2 = 'export const ok = (a: boolean, b: boolean, c: boolean) => a && b && c;';
  const colA = line2.indexOf('a &&') + 1;
  const secondAndCol = line2.lastIndexOf('&&') + 1;
  const code = `// tmt:ignore[ignored-operand@${colA}] inner only\n${line2}\n`;
  const leftMuts = collectMutations(code, 'src/chain.ts', { targeted: true })
    .filter(m => m.name === 'ignored-operand/v1' && m.targeted?.form === 'left');
  assert.equal(leftMuts.length, 2);
  const ignored = leftMuts.filter(m => m.ignored);
  const active = leftMuts.filter(m => !m.ignored);
  assert.equal(ignored.length, 1, 'only inner a && b left-drop should be ignored by @colA');
  assert.equal(active.length, 1, 'outer (a && b) && c left-drop should remain active');
  const activeCol = (active[0].reportOffset ?? active[0].start) - code.indexOf('\n') - 1 + 1;
  assert.equal(activeCol, secondAndCol);
});

test('W1-1 (OB-03): tmt:ignore accepts natural diff-facing :mutation selectors (Math.ceil, ||, ??)', () => {
  const code = [
    'export function f(x: number, y: number | null) {',
    '  const a = Math.round(x * 0.5); // tmt:ignore[rounding-swap:Math.ceil] half integers',
    '  const b = Math.min(x, 10); // tmt:ignore[extreme-swap:Math.max] bounded',
    '  const c = y ?? 3; // tmt:ignore[nullish-fallback:||] never falsy',
    '  return a + b + c;',
    '}',
  ].join('\n') + '\n';
  const muts = collectMutations(code, 'src/natural.ts', { targeted: true });
  const roundCeil = muts.find(m => m.name === 'rounding-swap/v1' && m.targeted?.form === 'ceil');
  const roundFloor = muts.find(m => m.name === 'rounding-swap/v1' && m.targeted?.form === 'floor');
  const minMax = muts.find(m => m.name === 'extreme-swap/v1' && m.targeted?.form === 'max');
  const fallbackOr = muts.find(m => m.name === 'nullish-fallback/v1' && m.targeted?.form === 'or');

  assert.equal(roundCeil?.ignored, 'half integers', 'rounding-swap:Math.ceil must match ceil form');
  assert.equal(roundFloor?.ignored, undefined, 'rounding-swap:Math.ceil must not ignore floor');
  assert.equal(minMax?.ignored, 'bounded', 'extreme-swap:Math.max must match max form');
  assert.equal(fallbackOr?.ignored, 'never falsy', 'nullish-fallback:|| must match or form');
});

test('W1-1 (OB-04): unused tmt:ignore warnings list available single-mutant selectors and suggest typos', () => {
  const code = [
    'export function f(x: number) {',
    '  return Math.round(x * 0.5); // tmt:ignore[rounding-swap:nope] wrong selector',
    '}',
  ].join('\n') + '\n';
  const warnings = collectReportUnusedTmtIgnores([['src/f.ts', code]], { mutants: [] }, {
    knownRules: KNOWN_RULE_NAMES_LOWER,
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /available on line 2:/);
  assert.match(warnings[0], /rounding-swap:ceil/);
  assert.match(warnings[0], /rounding-swap:floor/);

  const typoCode = 'export const g = (x: number) => Math.round(x); // tmt:ignore[roundng-swap] typo\n';
  const typoWarnings = collectReportUnusedTmtIgnores([['src/g.ts', typoCode]], { mutants: [] }, {
    knownRules: KNOWN_RULE_NAMES_LOWER,
  });
  assert.equal(typoWarnings.length, 1);
  assert.match(typoWarnings[0], /Did you mean "rounding-swap"/);
});

test('W1-2 (OB-05): full-mode baseline note() does not inflate hits on nested switches inside short-circuited RHS literals', () => {
  const code = [
    'export function pickIsbn(val) {',
    '  return val || "9780000000002";',
    '}',
    'export function firstTag(tag) {',
    '  return tag ?? "";',
    '}',
  ].join('\n') + '\n';
  const rendered = renderBuiltinSwitches(code, 'src/rhs.js', () => true, { targeted: true });
  const isbnLiteralMutant = rendered.mutants.find(m => m.mutatorName === 'StringLiteral' && m.original === '"9780000000002"');
  const emptyTagMutant = rendered.mutants.find(m => m.mutatorName === 'StringLiteral' && m.original === '""');
  assert.ok(isbnLiteralMutant, 'expected StringLiteral mutant on "9780000000002"');
  assert.ok(emptyTagMutant, 'expected StringLiteral mutant on ""');

  const prevStryker = globalThis.__stryker__;
  const sessionSym = Symbol.for('targeted-mutation-ts/session');
  const prevSession = globalThis[sessionSym];
  globalThis.__stryker__ = { currentTestId: 't1' };
  globalThis[sessionSym] = { phase: 'baseline' };
  try {
    const fn = new Function(`${rendered.output.replace(/export /g, '')}\nreturn { pickIsbn, firstTag };`);
    const { pickIsbn, firstTag } = fn();
    assert.equal(pickIsbn('9781861972712'), '9781861972712');
    // 1 non-nullish + 4 nullish -> "" is reached 4 times, NOT 5!
    assert.equal(firstTag('fiction'), 'fiction');
    assert.equal(firstTag(undefined), '');
    assert.equal(firstTag(null), '');
    assert.equal(firstTag(undefined), '');
    assert.equal(firstTag(null), '');

    const cov = globalThis.__stryker__.mutantCoverage ?? { static: {}, perTest: {} };
    const isbnHits = (cov.perTest?.t1?.[isbnLiteralMutant.id] ?? 0) + (cov.static?.[isbnLiteralMutant.id] ?? 0);
    const emptyTagHits = (cov.perTest?.t1?.[emptyTagMutant.id] ?? 0) + (cov.static?.[emptyTagMutant.id] ?? 0);
    assert.equal(isbnHits, 0, 'short-circuited RHS literal must have 0 hits in baseline');
    assert.equal(emptyTagHits, 4, 'RHS literal reached 4 times must have exactly 4 hits (not 5)');

    // Targeted probe for `val || "9780000000002"` must still know RHS value ("9780000000002") differed from "9781861972712".
    const leftDrop = rendered.mutants.find(m => m.mutatorName === 'ignored-operand/v1' && m.location.line === 2 && m.targeted?.form === 'left');
    assert.ok(leftDrop);
    assert.equal(globalThis.__stryker__.observed[leftDrop.id].tests.t1[1], 1, 'left-drop should still record differ via raw literal');
  } finally {
    globalThis.__stryker__ = prevStryker;
    globalThis[sessionSym] = prevSession;
  }
});

test('W1-2 (OB-06): unstable statusReason distinguishes 0 hits from test-inventory mismatch and workerStops includes file:line', () => {
  const expected = new Map([['t1', { id: 't1', name: 'test 1', file: 'test/a.test.ts', project: '' }]]);
  const zeroHits = assessTrial(
    { snapshot: { tests: [{ id: 't1', name: 'test 1', file: 'test/a.test.ts', project: '', status: 'passed' }], reason: 'passed', errors: [] }, records: [] },
    expected,
  );
  assert.equal(zeroHits.status, 'unstable');
  assert.match(zeroHits.statusReason, /not reached when re-run|0 hits|did not reach/i);

  const missingTest = assessTrial(
    { snapshot: { tests: [], reason: 'passed', errors: [] }, records: [{ hits: 2 }] },
    expected,
  );
  assert.equal(missingTest.status, 'unstable');
  assert.match(missingTest.statusReason, /different set of tests|test inventory/i);

  const pwZero = assessIsolatedPlaywrightPass({
    isoPass: { status: 'passed', totalHits: 0, tests: [{ id: 'p1', status: 'passed' }] },
    plan: { hitLimit: 1000 },
    passedTests: new Set(['p1']),
    expectedTestIds: ['p1'],
  });
  assert.equal(pwZero.status, 'unstable');
  assert.match(pwZero.statusReason, /not reached when re-run|did not reach/i);

  const text = renderText({
    runner: 'vitest',
    baseline: { tests: [{ id: 't1' }] },
    mutants: [
      { id: '1e78d9d6c4ac38a2', status: 'unstable', location: { file: 'src/ui/loan-panel.ts', line: 38, column: 41 }, rule: 'StringLiteral', original: '"abc"', replacement: '""' },
    ],
    diagnostics: [],
    trials: {
      isolated: 1,
      fallbackReasons: { 'control-differs': 1 },
      workerStops: [{ detail: 'control-hits-changed', count: 1, file: 'test/loan-panel.test.ts', test: 'checks a book out', expectedHits: 1, actualHits: 0, mutants: ['1e78d9d6c4ac38a2'] }],
    },
  });
  assert.match(text, /src\/ui\/loan-panel\.ts:38/);
});
