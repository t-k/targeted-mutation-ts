import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { renderText } from '../src/cli-output.mjs';
import { diagnoseProject } from '../src/doctor.mjs';
import { summarizeWorkerStops } from '../src/standard-plan.mjs';

const require = createRequire(import.meta.url);
const vitestDir = dirname(require.resolve('vitest/package.json'));

function withTempProject<T>(files: Record<string, string>, action: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'tmt-batch32-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    if (existsSync(join(root, 'node_modules')) && !existsSync(join(root, 'node_modules/vitest'))) {
      symlinkSync(vitestDir, join(root, 'node_modules/vitest'), 'dir');
    }
    return action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runAnalyze(root: string, ...args: string[]): any {
  const run = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, ...args, '--format', 'json'], {
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.ok(run.stdout, `analyze produced no stdout; stderr:\n${run.stderr}`);
  return JSON.parse(run.stdout);
}

// Seeded deterministic PRNG (Mulberry32) for zero-dependency property-based tests.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('P1-1: Vitest warm session preserves external-module afterEach(cleanup) without duplicating local hooks', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'rtl-cleanup-fixture', type: 'module', devDependencies: { vitest: '^4.0.0' } }),
    'vitest.config.mjs': 'export default { test: { testTimeout: 5000 } };',
    // Simulates @testing-library/react: registers afterEach(cleanup) once at module evaluation time.
    'node_modules/fake-testing-library/package.json': JSON.stringify({
      name: 'fake-testing-library',
      type: 'module',
      exports: './index.mjs',
    }),
    'node_modules/fake-testing-library/index.mjs': `import { afterEach } from 'vitest';
const KEY = Symbol.for('tmt-fake-tl-mounted');
const DUP_KEY = Symbol.for('tmt-fake-tl-runs-since-render');
function mounted() {
  if (!Array.isArray(globalThis[KEY])) globalThis[KEY] = [];
  return globalThis[KEY];
}
export function cleanup() {
  globalThis[DUP_KEY] = (globalThis[DUP_KEY] ?? 0) + 1;
  if (globalThis[DUP_KEY] > 1) {
    throw new Error('Duplicate external cleanup invocation: ' + globalThis[DUP_KEY]);
  }
  mounted().length = 0;
}
export function render(label) {
  globalThis[DUP_KEY] = 0;
  mounted().push(label);
}
export function getByText(label) {
  const matches = mounted().filter(item => item === label);
  if (matches.length !== 1) {
    throw new Error('Found multiple elements with the text: ' + label + ' (count=' + matches.length + ')');
  }
  return matches[0];
}
afterEach(() => {
  cleanup();
});
`,
    'src/badge.ts': `export function badgeLabel(count: number, active: boolean): string {
  if (!active) return 'off';
  if (count > 10) return 'high';
  if (count > 0) return 'low';
  return 'empty';
}
`,
    'test/badge.test.ts': `import { afterEach, expect, it } from 'vitest';
import { getByText, render } from 'fake-testing-library';
import { badgeLabel } from '../src/badge';

let localRunsSinceTest = 0;
afterEach(() => {
  localRunsSinceTest++;
  if (localRunsSinceTest > 1) {
    throw new Error('Duplicate local afterEach invocation: ' + localRunsSinceTest);
  }
});

it('renders high badge', () => {
  localRunsSinceTest = 0;
  render(badgeLabel(15, true));
  expect(getByText('high')).toBe('high');
});

it('renders low badge', () => {
  localRunsSinceTest = 0;
  render(badgeLabel(5, true));
  expect(getByText('low')).toBe('low');
});

it('renders empty badge', () => {
  localRunsSinceTest = 0;
  render(badgeLabel(0, true));
  expect(getByText('empty')).toBe('empty');
});

it('renders off badge', () => {
  localRunsSinceTest = 0;
  render(badgeLabel(5, false));
  expect(getByText('off')).toBe('off');
});
`,
  };

  withTempProject(files, root => {
    const warm = runAnalyze(root, 'src/badge.ts', '--concurrency', '1');
    const isolated = runAnalyze(root, 'src/badge.ts', '--isolated-trials', '--concurrency', '1');
    assert.equal(warm.evaluation, 'evaluated');
    assert.equal(isolated.evaluation, 'evaluated');
    assert.equal(warm.trials.isolated, 0, `expected zero isolated fallback, got: ${JSON.stringify(warm.trials)}`);
    assert.ok(warm.trials.inWorker > 0, `expected warm inWorker trials, got: ${JSON.stringify(warm.trials)}`);

    const verdictKey = (m: any) => `${m.location.file}:${m.edit}:${m.replacement}`;
    const warmMap = new Map(warm.mutants.map((m: any) => [verdictKey(m), m.status]));
    const isoMap = new Map(isolated.mutants.map((m: any) => [verdictKey(m), m.status]));
    assert.equal(warmMap.size, isoMap.size);
    for (const [key, status] of isoMap) {
      assert.equal(warmMap.get(key), status, `mismatch for ${key}`);
    }
  });
});

test('P1-1: workerStops records and renders sanitized first error line on control-failed', () => {
  const stops = summarizeWorkerStops([
    {
      module: JSON.stringify(['', '/proj/test/a.test.ts']),
      stop: 'm1',
      reason: 'control',
      detail: 'control-failed',
      failedTests: ['t1'],
      error: '\u001b[31mFound multiple elements\u0007\nsecond line detail\u001b[0m',
    },
  ], new Map([['t1', { id: 't1', file: 'test/a.test.ts', name: 'renders tooltip' }]]), '/proj');

  assert.equal(stops.length, 1);
  assert.equal(stops[0].error, 'Found multiple elements?');
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(stops[0].error!));

  const rendered = renderText({
    runner: 'vitest',
    evaluation: 'evaluated',
    mutants: [{ id: 'm1', status: 'killed', location: { file: 'src/a.ts', line: 12 } }],
    diagnostics: [],
    trials: {
      inWorker: 0,
      isolated: 1,
      fallbackReasons: { 'control-differs': 1 },
      workerStops: stops,
    },
  });
  assert.match(rendered, /Worker stops:/);
  assert.match(rendered, /control-failed x1: test\/a\.test\.ts > renders tooltip .*Found multiple elements\?/);
});

test('P1-1: real Vitest control-failed captures first error line in workerStops', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'control-fail-msg-fixture', type: 'module', devDependencies: { vitest: '^4.0.0' } }),
    'vitest.config.mjs': 'export default { test: { testTimeout: 5000 } };',
    'src/leak.ts': `export function check(n: number): number {
  if (n > 5) {
    (globalThis as any).__leakedCounter = ((globalThis as any).__leakedCounter ?? 0) + 1;
    return n;
  }
  return 0;
}
`,
    'test/leak.test.ts': `import { expect, it } from 'vitest';
import { check } from '../src/leak';
it('expects fresh counter', () => {
  check(10);
  if ((globalThis as any).__leakedCounter !== 1) {
    throw new Error('Leaked state detected\\nadditional stack context');
  }
  expect(check(2)).toBe(0);
});
`,
  };
  withTempProject(files, root => {
    const report = runAnalyze(root, 'src/leak.ts', '--concurrency', '1');
    assert.equal(report.evaluation, 'evaluated');
    const stops = report.trials?.workerStops ?? [];
    assert.ok(stops.length >= 1, `expected workerStops, got: ${JSON.stringify(report.trials)}`);
    assert.equal(stops[0].detail, 'control-failed');
    assert.equal(stops[0].error, 'Leaked state detected');
  });
});

test('P2-1: doctor recommends subpackage root when monorepo root lacks Vitest config', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'monorepo-root', workspaces: ['packages/*'], devDependencies: { vitest: '^4.0.0' } }),
    'packages/dom/package.json': JSON.stringify({ name: '@repo/dom' }),
    'packages/dom/vite.config.mts': 'export default { test: { environment: "jsdom" } };',
    'packages/dom/src/utils/getViewportRect.ts': `export function getViewportRect(width: number, height: number) {
  if (width > 0 && height > 0) return { width, height };
  return { width: 0, height: 0 };
}
`,
    'packages/dom/test/getViewportRect.test.ts': `import { expect, it } from 'vitest';
import { getViewportRect } from '../src/utils/getViewportRect';
it('returns rect', () => { expect(getViewportRect(10, 20)).toEqual({ width: 10, height: 20 }); });
`,
  };

  withTempProject(files, root => {
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'fetch', '-q', '--depth=1', process.cwd(), 'HEAD']);
    execFileSync('git', ['-C', root, 'update-ref', 'HEAD', 'FETCH_HEAD']);
    const report = diagnoseProject(root, [], { projectArgument: '.' });
    assert.match(report.next!.command, /analyze packages\/dom --since HEAD/);
    assert.equal(report.runner.name, 'vitest');
    assert.equal(
      report.recommended.command,
      'npx targeted-mutation analyze packages/dom src/utils/getViewportRect.ts --related --progress',
    );
    // Non-dot project argument preserves the prefix before subpackage relative path.
    const prefixed = diagnoseProject(root, ['packages/dom/src/utils/getViewportRect.ts'], { projectArgument: 'repo' });
    assert.match(prefixed.next!.command, /analyze repo\/packages\/dom --since HEAD/);
    assert.equal(
      prefixed.recommended.command,
      'npx targeted-mutation analyze repo/packages/dom src/utils/getViewportRect.ts --related --progress',
    );
  });

  // When root already has a vitest config, doctor must NOT rewrite the command to a subpackage root.
  withTempProject({
    ...files,
    'vitest.config.mts': 'export default {};',
  }, root => {
    const report = diagnoseProject(root, ['packages/dom/src/utils/getViewportRect.ts'], { projectArgument: '.' });
    assert.equal(
      report.recommended.command,
      'npx targeted-mutation analyze . packages/dom/src/utils/getViewportRect.ts --related --progress',
    );
  });

  // When requested files span two different subpackages, doctor keeps the root invocation.
  withTempProject({
    ...files,
    'packages/core/package.json': JSON.stringify({ name: '@repo/core' }),
    'packages/core/vite.config.mts': 'export default {};',
    'packages/core/src/compute.ts': 'export function compute(x: number) { return x > 0 ? x + 1 : 0; }\n',
  }, root => {
    const report = diagnoseProject(root, ['packages/dom/src/utils/getViewportRect.ts', 'packages/core/src/compute.ts'], { projectArgument: '.' });
    assert.equal(
      report.recommended.command,
      'npx targeted-mutation analyze . packages/dom/src/utils/getViewportRect.ts packages/core/src/compute.ts --related --progress',
    );
  });
});

test('P2-1: doctor preserves root invocation with --config when subpackage has external tsconfig', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'monorepo-root', workspaces: ['packages/*'], devDependencies: { vitest: '^4.0.0' } }),
    'tsconfig.base.json': JSON.stringify({ compilerOptions: { strict: true } }),
    'packages/dom/package.json': JSON.stringify({ name: '@repo/dom' }),
    'packages/dom/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.base.json' }),
    'packages/dom/vite.config.mts': 'export default { test: { environment: "jsdom" } };',
    'packages/dom/src/utils/getViewportRect.ts': `export function getViewportRect(width: number, height: number) {
  if (width > 0 && height > 0) return { width, height };
  return { width: 0, height: 0 };
}
`,
    'packages/dom/test/getViewportRect.test.ts': `import { expect, it } from 'vitest';
import { getViewportRect } from '../src/utils/getViewportRect';
it('returns rect', () => { expect(getViewportRect(10, 20)).toEqual({ width: 10, height: 20 }); });
`,
  };

  withTempProject(files, root => {
    const report = diagnoseProject(root, [], { projectArgument: '.' });
    assert.equal(report.runner.name, 'vitest');
    assert.equal(
      report.recommended.command,
      'npx targeted-mutation analyze . packages/dom/src/utils/getViewportRect.ts --related --config packages/dom/vite.config.mts --progress',
    );
  });
});

test('P2-2: doctor --runner playwright excludes globals:true Vitest unit tests when Playwright tests exist', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'mixed-suite', devDependencies: { '@playwright/test': '^1.65.0', vitest: '^4.0.0' } }),
    'playwright.config.ts': 'export default { webServer: { command: "vite dev", url: "http://localhost:3000" } };',
    'src/svgOffsetParent.ts': `export function svgOffsetParent(n: number) {
  if (n > 10) return n + 1;
  if (n > 5) return n - 1;
  return 0;
}
`,
    // Vitest globals:true unit test — no vitest import, directly imports source!
    'test/unit/svgOffsetParent.test.ts': `import { svgOffsetParent } from '../../src/svgOffsetParent';
describe('svgOffsetParent', () => {
  it('handles values', () => { expect(svgOffsetParent(12)).toBe(13); });
});
`,
    // Real Playwright E2E tests.
    ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [
      `test/visual/case${i}.spec.ts`,
      `import { expect, test } from '@playwright/test';\ntest('visual ${i}', async ({ page }) => { await expect(page).toHaveURL(/.*/); });\n`,
    ])),
    'test/visual/svgOffsetParent.spec.ts': `import { expect, test } from '@playwright/test';
test('visual svgOffsetParent', async ({ page }) => { await expect(page).toHaveURL(/.*/); });
`,
  };

  withTempProject(files, root => {
    const report = diagnoseProject(root, [], { runner: 'playwright' });
    assert.equal(report.size.testFiles, 22);
    assert.doesNotMatch(report.recommended.command, /test\/unit\/svgOffsetParent\.test\.ts/);
    assert.match(report.recommended.command, /--test\s+['"]?test\/visual\/svgOffsetParent\.spec\.ts/);
  });
});

test('P2-2: doctor --runner playwright falls back when no test imports @playwright/test directly', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'custom-wrapper-only', devDependencies: { '@playwright/test': '^1.65.0' } }),
    'playwright.config.ts': 'export default { webServer: { command: "vite dev", url: "http://localhost:3000" } };',
    'src/calc.ts': 'export function calc(n: number) { return n > 0 ? n + 1 : 0; }\n',
    'e2e/calc.spec.ts': "import { customTest } from '@company/custom-pw-wrapper';\ncustomTest('works', async () => {});\n",
  };

  withTempProject(files, root => {
    const report = diagnoseProject(root, [], { runner: 'playwright' });
    assert.equal(report.size.testFiles, 1);
  });
});

test('P2-4: arithmetic-swap/v1 skips * <-> / when RHS is always ±1 without affecting standard profile', () => {
  const code = `export function align(commonAlign: number, alignment: string, scale: number) {
  const a = commonAlign * (alignment === 'end' ? 1 : -1);
  const b = commonAlign / (alignment === 'end' ? -1 : 1);
  const c = commonAlign * 1;
  const d = commonAlign / -1;
  const e = commonAlign * (alignment === 'end' ? 2 : -1);
  const f = commonAlign + 1;
  const g = commonAlign - 1;
  const h = commonAlign * ~1;
  return a + b + c + d + e + f + g + h + scale;
}
`;
  const targeted = collectMutations(code, 'align.ts', { targeted: true });
  const arithByLine = (line: number) => targeted
    .filter(m => m.name === 'arithmetic-swap/v1' && code.slice(0, m.start).split('\n').length === line)
    .map(m => m.targeted?.form);

  assert.deepEqual(arithByLine(2), ['+']);
  assert.deepEqual(arithByLine(3), ['%']);
  assert.deepEqual(arithByLine(4), ['+']);
  assert.deepEqual(arithByLine(5), ['%']);
  assert.deepEqual(arithByLine(6), ['/', '+']);
  // Non-mul/div operators (+, -) and non-+/- unary operators (~1) must still keep their * / / swaps.
  assert.deepEqual(arithByLine(7), ['-', '*']);
  assert.deepEqual(arithByLine(8), ['+', '/']);
  assert.deepEqual(arithByLine(9), ['/', '+']);

  // Standard profile (StrykerJS parity) must still emit ArithmeticOperator * <-> / on every line.
  const standard = collectMutations(code, 'align.ts', { targeted: false });
  const stdByLine = (line: number) => standard
    .filter(m => m.name === 'ArithmeticOperator' && code.slice(0, m.start).split('\n').length === line)
    .map(m => m.arithmeticSwap);

  assert.deepEqual(stdByLine(2), ['/']);
  assert.deepEqual(stdByLine(3), ['*']);
  assert.deepEqual(stdByLine(4), ['/']);
  assert.deepEqual(stdByLine(5), ['*']);
  assert.deepEqual(stdByLine(6), ['/']);
});

test('PBT (150 iterations): ±1 ternary exclusion soundness for arithmetic-swap/v1 and standard non-interference', () => {
  const rand = mulberry32(0xba7c3201);
  const unitLeaves = ['1', '-1', '+1', '(1)', '(-1)', '1.0', '-1.0'];
  const nonUnitLeaves = ['2', '-2', '0', '3', '-3', '0.5', '10'];

  function genExpr(depth: number, onlyUnit: boolean): { text: string; hasNonUnit: boolean } {
    if (depth === 0 || rand() < 0.35) {
      if (onlyUnit) {
        return { text: unitLeaves[Math.floor(rand() * unitLeaves.length)], hasNonUnit: false };
      }
      const pickNonUnit = rand() < 0.5;
      const pool = pickNonUnit ? nonUnitLeaves : unitLeaves;
      return { text: pool[Math.floor(rand() * pool.length)], hasNonUnit: pickNonUnit };
    }
    const left = genExpr(depth - 1, onlyUnit);
    const right = genExpr(depth - 1, onlyUnit);
    const cond = `c${depth}`;
    let expr = `(${cond} ? ${left.text} : ${right.text})`;
    if (rand() < 0.25) expr = `(${expr})`;
    if (rand() < 0.2) expr = `-(${expr})`;
    return { text: expr, hasNonUnit: left.hasNonUnit || right.hasNonUnit };
  }

  for (let i = 0; i < 150; i++) {
    const onlyUnit = i % 2 === 0;
    const op = rand() < 0.5 ? '*' : '/';
    const inverse = op === '*' ? '/' : '*';
    const other = op === '*' ? '+' : '%';
    const depth = Math.floor(rand() * 3) + 1;
    let built = genExpr(depth, onlyUnit);
    if (!onlyUnit && !built.hasNonUnit) {
      // Ensure at least one branch contains a non-±1 literal when testing non-unit expressions.
      built = { text: `(c1 ? ${built.text} : ${nonUnitLeaves[i % nonUnitLeaves.length]})`, hasNonUnit: true };
    }
    const source = `export function f(x: number, c1: boolean, c2: boolean, c3: boolean) {\n  return x ${op} ${built.text};\n}\n`;

    const targeted = collectMutations(source, 'pbt.ts', { targeted: true })
      .filter(m => m.name === 'arithmetic-swap/v1')
      .map(m => m.targeted?.form);

    if (onlyUnit) {
      assert.ok(!targeted.includes(inverse), `iter ${i}: unexpected ${inverse} swap for unit expr ${built.text}`);
      assert.ok(targeted.includes(other), `iter ${i}: missing ${other} swap for unit expr ${built.text}`);
    } else {
      assert.ok(targeted.includes(inverse), `iter ${i}: expected ${inverse} swap for non-unit expr ${built.text}`);
      assert.ok(targeted.includes(other), `iter ${i}: missing ${other} swap for non-unit expr ${built.text}`);
    }

    const standard = collectMutations(source, 'pbt.ts', { targeted: false })
      .filter(m => m.name === 'ArithmeticOperator')
      .map(m => m.arithmeticSwap);
    assert.ok(standard.includes(inverse), `iter ${i}: standard profile lost ${inverse} for ${built.text}`);
  }
});

test('PBT (120 iterations): doctor --runner playwright separates Playwright imports from globals:true unit tests', () => {
  const rand = mulberry32(0xba7c3202);
  const pwStyles = [
    "import { test } from '@playwright/test';",
    "import { chromium } from 'playwright';",
    "const { test } = require('@playwright/test');",
    "const { chromium } = require('playwright');",
  ];

  for (let i = 0; i < 120; i++) {
    const pwCount = i % 6 === 0 ? 0 : 1 + Math.floor(rand() * 4);
    const unitCount = 1 + Math.floor(rand() * 4);
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: `pbt-pw-${i}`, devDependencies: { '@playwright/test': '^1.65.0', vitest: '^4.0.0' } }),
      'playwright.config.ts': 'export default { webServer: { command: "vite dev", url: "http://localhost:3000" } };',
      'src/target.ts': 'export function target(n: number) { return n > 0 ? n + 1 : 0; }\n',
    };
    for (let p = 0; p < pwCount; p++) {
      const style = pwStyles[Math.floor(rand() * pwStyles.length)];
      files[`e2e/pw_${p}.spec.ts`] = `${style}\ntest('pw ${p}', async () => {});\n`;
    }
    for (let u = 0; u < unitCount; u++) {
      const importsSource = rand() < 0.7 ? "import { target } from '../src/target';\n" : '';
      files[`unit/unit_${u}.test.ts`] = `${importsSource}describe('u${u}', () => { it('ok', () => { expect(1).toBe(1); }); });\n`;
    }

    withTempProject(files, root => {
      const report = diagnoseProject(root, [], { runner: 'playwright' });
      if (pwCount > 0) {
        assert.equal(report.size.testFiles, pwCount, `iter ${i}: expected ${pwCount} playwright tests`);
        assert.doesNotMatch(report.recommended.command, /unit\/unit_\d+\.test\.ts/, `iter ${i}: leaked unit test`);
      } else {
        assert.equal(report.size.testFiles, unitCount, `iter ${i}: expected fallback to ${unitCount} tests`);
      }
    });
  }
});

test('Playwright keeps alias and two-hop fixtures alongside confirmed tests', () => {
  for (const [alias, deep, unit] of [[true, true, true], [false, false, false], [true, false, false], [false, true, false], [false, false, true]]) {
    withTempProject({
      'package.json': '{}',
      'src/value.ts': 'export const value = 1',
      'direct.spec.ts': "import { test } from '@playwright/test'",
      'fixtures.ts': "export { test } from '@playwright/test'",
      'wrapper.ts': "export { test } from './fixtures'",
      ...(alias ? { 'alias.spec.ts': "import { test } from '@alias/fixtures'" } : {}),
      ...(deep ? { 'deep.spec.ts': "import { test } from './wrapper'" } : {}),
      ...(unit ? { 'unit.test.ts': "import { value } from './src/value'; it('unit', () => expect(value).toBe(1))" } : {}),
    }, root => {
      assert.equal(diagnoseProject(root, [], { runner: 'playwright' }).size.testFiles, 1 + Number(alias) + Number(deep));
    });
  }
});

test('warm trials preserve setup/external/local order and kill non-Error throws', () => {
  withTempProject({
    'package.json': '{"type":"module","devDependencies":{"vitest":"^4"}}',
    'vitest.config.mjs': "export default { test: { setupFiles: ['./setup.ts'], sequence: { hooks: 'list' } } }",
    'setup.ts': "import { afterEach } from 'vitest'; globalThis.order = []; afterEach(() => { globalThis.order.push('setup') })",
    'node_modules/order-lib/package.json': '{"type":"module","exports":"./index.mjs"}',
    'node_modules/order-lib/index.mjs': "import { afterEach } from 'vitest'; afterEach(() => { globalThis.order.push('external') })",
    'src/value.ts': 'export function positive(n: number) { return n > 0 }',
    'value.test.ts': `import { afterEach, it, expect } from 'vitest';
import 'order-lib';
import { positive } from './src/value';
afterEach(() => { expect(globalThis.order.splice(0)).toEqual(['setup', 'external']) });
it('boundary', () => { if (positive(0)) throw { status: 404 } });`,
  }, root => {
    const report = runAnalyze(root, 'src/value.ts', '--concurrency', '1');
    assert.equal(report.trials.isolated, 0, JSON.stringify(report.trials));
    assert.ok(report.mutants.some((m: any) => m.status === 'killed'));
  });
});

test('a mutation skipping a conditional external helper does not restore its hook', () => {
  withTempProject({
    'package.json': '{"type":"module","devDependencies":{"vitest":"^4"}}',
    'node_modules/conditional-lib/package.json': '{"type":"module","exports":"./index.mjs"}',
    'node_modules/conditional-lib/index.mjs': "import { afterEach } from 'vitest'; export function registerHook() { afterEach(() => { if (!globalThis.enabled) throw Error('stale hook') }) }",
    'src/value.ts': 'export const enabled = 1 === 1;',
    'value.test.ts': `import { it } from 'vitest';
import { registerHook } from 'conditional-lib';
import { enabled } from './src/value';
globalThis.enabled = enabled;
if (enabled) registerHook();
it('works either way', () => {});`,
  }, root => {
    const report = runAnalyze(root, 'src/value.ts', '--concurrency', '1');
    assert.equal(report.trials.isolated, 0, JSON.stringify(report.trials));
    assert.ok(report.mutants.length > 0);
    assert.ok(report.mutants.every((m: any) => m.status === 'survived'), JSON.stringify(report.mutants));
  });
});

test('Vitest 5 static hook APIs replay only collection-time module hooks and keep trial events small', () => {
  withTempProject({
    'runner.mjs': readFileSync(new URL('../src/standard-runner.mjs', import.meta.url), 'utf8'),
    'node_modules/vitest/package.json': '{"type":"module","exports":"./index.mjs"}',
    'node_modules/vitest/index.mjs': `export const vi = new Proxy({}, { get: () => () => {} });
export const suite = { on(name, fn) { suite.hooks[name].push(fn) } };
export class TestRunner {
  static getCurrentSuite() { return suite }
  static getSuiteHooks(file) { return file.hooks }
  config = {};
  moduleRunner = {};
  workerState = { evaluatedModules: { idToModuleMap: new Map() } };
  injectValue() { return this.state }
  importFile(path) { return import(path) }
}`,
    'node_modules/lib/auto.mjs': "import { suite } from 'vitest'; suite.on('afterEach', 'auto')",
    'node_modules/lib/helper.mjs': "import { suite } from 'vitest'; export function register() { suite.on('afterEach', 'conditional') }",
    'node_modules/lib/late.mjs': "import { suite } from 'vitest'; suite.on('afterEach', 'late')",
    '(suite)/entry.mjs': `import '../node_modules/lib/auto.mjs';
import { register } from '../node_modules/lib/helper.mjs';
function setup() { register() }
setup();`,
    'api.mjs': `import { suite } from 'vitest';
import assert from 'node:assert/strict';
export function getCurrentSuite() { throw Error('expected static API') }
export function getHooks() { throw Error('expected static API') }
let count = 0;
export async function startTests(paths, runner) {
  suite.hooks = { afterEach: [] };
  await runner.importFile(paths[0], 'collect');
  const file = { hooks: suite.hooks, tasks: [], mode: 'run' };
  runner.onCollected([file]);
  assert.deepEqual(file.hooks.afterEach, ['auto']);
  await import('./node_modules/lib/late.mjs');
  if (!count++) file.result = { errors: [Object.assign(Object.create(null), { status: 404 })] };
  return [file];
}`,
    'main.mjs': `import Runner from './runner.mjs';
import { suite } from 'vitest';
import { resolve } from 'node:path';
const runner = new Runner();
const path = resolve('(suite)/entry.mjs');
runner.workerState.evaluatedModules.idToModuleMap.set(path, { importers: new Set() });
suite.hooks = { afterEach: [] };
await runner.onBeforeCollect([path]);
await runner.importFile(path, 'collect');
runner.onCollected([]);
runner.state = { phase: 'trials', runnerEntry: resolve('api.mjs'), events: 'events',
  plans: { [JSON.stringify(['', path])]: [{ id: 'm', tests: [], hits: 0 }] } };
await runner.onBeforeCollect([path]);`,
  }, root => {
    execFileSync(process.execPath, ['main.mjs'], { cwd: root });
    const events = readFileSync(join(root, 'events'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const trial = events.find(event => event.id === 'm');
    assert.ok(trial, JSON.stringify(events));
    assert.deepEqual(trial.errors, ['{"status":404}']);
    assert.ok(!('failureMessages' in trial));
  });
});
