import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as vitest from '../src/vitest.mjs';

const rows = readFileSync(new URL('../verification/pict/vitest-exact-specs.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of rows) {
  const [first, selection, path, order] = row.split('\t');
  test(`Vitest spec selection: ${row.replaceAll('\t', ' ')}`, t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-specs-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const names = [first === 'Named' ? 'one' : '', 'two'];
    const files = ['foo[0].test.ts', 'bar.test.ts'];
    for (const file of files) writeFileSync(join(root, file), '');
    const specs = names.flatMap(name => files.map(file => ({ project: { name }, moduleId: join(root, file) })));
    if (order === 'Reversed') specs.reverse();
    const selected = names.map((name, i) => ({ project: name || undefined, file: path === 'Absolute' ? join(root, files[i]) : files[i] }));
    if (selection === 'Single') selected.pop();
    if (selection === 'Repeated') selected.push(selected[0]);
    if (selection === 'Missing') {
      selected[1].project = 'unknown';
      assert.throws(() => vitest.selectVitestSpecs(root, specs, selected), /Vitest test selection mismatch.*unknown/);
      return;
    }
    const result = vitest.selectVitestSpecs(root, specs, selected);
    const expected = specs.filter(spec => {
      const index = names.indexOf(spec.project.name);
      return (selection !== 'Single' || !index) && spec.moduleId === join(root, files[index]);
    });
    assert.deepEqual(result, expected);
    assert.equal(vitest.selectVitestSpecs(root, specs), specs);
  });
}
