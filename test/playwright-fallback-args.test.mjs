import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildPlaywrightTestArgs, exactTestFilters, testFilters } from '../src/playwright.mjs';

const { createFiltersFromArguments } = createRequire(import.meta.url)('playwright/lib/common').suiteUtils;

test('buildPlaywrightTestArgs separates variadic --project flags from positional test filters', () => {
  const single = buildPlaywrightTestArgs({
    wrapper: '/tmp/work/.tmt-pw.config.mts',
    timeout: 60_000,
    outputDir: '/tmp/out/results',
    projects: ['chromium'],
    filters: ['e2e/tmt-prebuilt\\.spec\\.ts'],
  });
  assert.ok(single.includes('--project=chromium'), `expected --project=chromium, got ${JSON.stringify(single)}`);
  assert.ok(!single.includes('--project'), 'must not pass bare --project before positional filters');
  const projectIndex = single.indexOf('--project=chromium');
  const outputIndex = single.indexOf('--output');
  const filterIndex = single.indexOf('e2e/tmt-prebuilt\\.spec\\.ts');
  assert.ok(projectIndex < outputIndex && outputIndex < filterIndex, `expected --output between --project and filters: ${JSON.stringify(single)}`);

  const multiple = buildPlaywrightTestArgs({
    wrapper: '/tmp/work/.tmt-pw.config.mts',
    timeout: 30_000,
    outputDir: '/tmp/out/results',
    projects: ['chromium', 'firefox'],
    filters: ['e2e/a\\.spec\\.ts', 'e2e/b\\.spec\\.ts'],
  });
  assert.deepEqual(
    multiple.filter(arg => arg.startsWith('--project=')),
    ['--project=chromium', '--project=firefox'],
  );
  assert.deepEqual(multiple.slice(-2), ['e2e/a\\.spec\\.ts', 'e2e/b\\.spec\\.ts']);
});

test('testFilters escapes regex metacharacters in relative paths', () => {
  const filters = testFilters(process.cwd(), ['package.json']);
  assert.deepEqual(filters, ['package\\.json']);
});

test('exactTestFilters anchors resolved paths to prevent suffix matches and leading-dash CLI flag collisions', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-pw-exact-filter-')));
  try {
    mkdirSync(join(root, 'e2e'), { recursive: true });
    mkdirSync(join(root, 'nested/e2e'), { recursive: true });
    writeFileSync(join(root, 'e2e/selected.spec.ts'), '');
    writeFileSync(join(root, 'nested/e2e/selected.spec.ts'), '');
    writeFileSync(join(root, '-dash.spec.ts'), '');

    const [topFilter, dashFilter] = exactTestFilters(root, ['e2e/selected.spec.ts', '-dash.spec.ts']);
    assert.ok(!dashFilter.startsWith('-'), 'anchored filter must not start with a dash');
    const top = createFiltersFromArguments([topFilter]);
    assert.ok(top.fileFilter(join(root, 'e2e/selected.spec.ts')));
    assert.ok(!top.fileFilter(join(root, 'nested/e2e/selected.spec.ts')));
    assert.ok(createFiltersFromArguments([dashFilter]).fileFilter(join(root, '-dash.spec.ts')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const filterCases = readFileSync(new URL('../verification/pict/playwright-exact-filters.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of filterCases) {
  const [name, variant, count] = row.split('\t');
  test(`Playwright exact selection: ${name} ${variant} ${count}`, t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-exact-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = { Plain: 'cart.spec.ts', Brackets: '[cart]+(id).spec.ts', Dash: '-cart.spec.ts', Unicode: '商品cart.spec.ts' }[name];
    const selected = count === 'One' ? [file] : [file, 'other.spec.ts'];
    for (const path of selected) writeFileSync(join(root, path), '');
    const candidate = { Exact: file, Case: file.replace('cart', 'Cart'), Nested: join('more', file), Suffix: file + '.old' }[variant];
    const { fileFilter } = createFiltersFromArguments(exactTestFilters(root, selected));
    for (const path of selected) assert.ok(fileFilter(join(root, path)));
    assert.equal(fileFilter(join(root, candidate)), variant === 'Exact');
    assert.ok(fileFilter(join(root, file)));
  });
}
