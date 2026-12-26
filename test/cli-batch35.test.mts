import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { editDistance, renderMarkdown, renderText } from '../src/cli-output.mjs';
import { validateAndExpandInputs } from '../src/project-config.mjs';

function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * limit);
  };
}

test('nearby source hints stay inside the project and within two edits', t => {
  assert.equal(editDistance('', 'ts'), 2);
  assert.equal(editDistance('ts', ''), 2);
  assert.equal(editDistance('vanila.ts', 'vanilla.ts'), 1);
  const base = mkdtempSync(join(tmpdir(), 'near-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  mkdirSync(root);
  symlinkSync(base, join(root, 'outside'), 'dir');
  const next = random(35);
  const missing = (path: string) => {
    try { validateAndExpandInputs(root, [path]); } catch (error) {
      const message = (error as Error).message;
      assert.doesNotMatch(message, /[\r\n\t\x1b]/);
      return message;
    }
    return assert.fail(path);
  };
  for (let i = 0; i < 100; i++) {
    const name = Array.from({ length: 5 + next(12) }, () => String.fromCharCode(97 + next(26))).join('') + '.ts';
    const count = 1 + next(2);
    const typo = '#'.repeat(count) + name.slice(count);
    mkdirSync(join(root, String(i)));
    writeFileSync(join(root, String(i), name), '');
    writeFileSync(join(base, name), '');
    assert.equal(missing(`${i}/${typo}`), `Source file not found: ${i}/${typo} (Did you mean "${i}/${name}"?)`);
    for (const path of [`../${typo}`, `outside/${typo}`, `${i}/###${name.slice(3)}`]) assert.doesNotMatch(missing(path), /Did you mean/);
  }
  writeFileSync(join(root, 'vanilla.ts'), '');
  writeFileSync(join(root, 'note.md'), '');
  assert.doesNotMatch(missing('note.ts'), /Did you mean/);
  assert.match(missing('note.m'), /"note.md"/);
  symlinkSync(join(root, 'vanilla.ts'), join(root, 'alias.ts'));
  assert.doesNotMatch(missing('alia.ts'), /Did you mean/);
  for (const name of ['tieB.ts', 'tieA.ts']) writeFileSync(join(root, name), '');
  assert.match(missing('tieC.ts'), /"tieA.ts"/);
  mkdirSync(join(root, 'folder.ts'));
  assert.doesNotMatch(missing('foldr.ts'), /Did you mean/);
  assert.match(missing('-file.ts'), /extra "--"/);
  assert.match(missing('vanill.ts'), /vanilla.ts/);
  symlinkSync(root, join(base, 'back'), 'dir');
  assert.doesNotMatch(missing('../back/vanila.ts'), /Did you mean/);
  // An external alias can contain the entire project path and still be outside it.
  const mirror = join(base, 'mirror', realpathSync(root));
  mkdirSync(dirname(mirror), { recursive: true });
  symlinkSync(root, mirror, 'dir');
  assert.doesNotMatch(missing(join(mirror, 'vanila.ts')), /Did you mean/);
  assert.match(missing('vanilla.t'), /vanilla.ts/);
  assert.match(missing('vanilla.'), /vanilla.ts/);
  writeFileSync(join(root, 'control\n.ts'), '');
  assert.match(missing('control.ts'), /control\?.ts/);
  writeFileSync(join(root, 'vanila.tsx'), '');
  assert.match(missing('vanilla.tsxx'), /"vanila.tsx"/);
  assert.match(missing('./vanilla.js'), /"vanilla.ts"/);
  assert.match(missing('vani\nla.ts'), /"vanilla.ts"/);
});

test('file rows cover distinct extracted sources with exact nonnegative counts', () => {
  const mutants = [{ location: { file: 'other.ts' }, status: 'killed' }];
  for (const files of [[], ['one.ts'], ['one.ts', 'one.ts']]) {
    const extraction = [...files.map(file => ({ file })), { path: 'diagnostic', file: 'skip.ts' }, {}];
    assert.doesNotMatch(renderText({ mutants, extraction }), /Files:/);
  }
  const next = random(350);
  for (let i = 0; i < 100; i++) {
    const files = Array.from({ length: 2 + next(9) }, (_, j) => `f${j}.ts`);
    const extraction = [...files, files[0]].map(file => ({ file, path: 'fast' }));
    extraction.push({ file: 'skip.ts', path: 'diagnostic' });
    const mutants = Array.from({ length: next(20) }, () => ({ status: 'killed', location: { file: files[next(files.length - 1)] } }));
    const output = renderText({ extraction, mutants, evaluation: mutants.length ? 'evaluated' : 'no_sites' });
    const rows = [...output.matchAll(/^  (\S+) +(\d+) edits /gm)].map(m => [m[1], Number(m[2])]);
    assert.deepEqual(rows.sort(), files.map(file => [file, mutants.filter(m => m.location.file === file).length]).sort());
  }
});

test('empty targeted scope recommends full once and preserves assertion reasons', () => {
  const report = { evaluation: 'no_sites', mutants: [], mutators: 'targeted', scannedFiles: 1 };
  assert.match(renderText(report), /--mutators full/);
  assert.equal(renderText({ ...report, noSitesReason: 'no-editable-expressions-in-changed-lines' }).match(/--mutators full/g)?.length, 1);
  for (const extra of [{ mutators: 'full' }, { profile: 'witnesses' }]) assert.doesNotMatch(renderText({ ...report, ...extra }), /--mutators full/);
  const summary = 'No assertion suggested: no reaching tests.';
  assert.ok(renderText({ ...report, evaluation: 'evaluated', assertionSuggestions: { suggested: 0, summary } }).includes(summary));
});

test('text and Markdown agree on analyzed files, hints and bounded summaries', () => {
  for (const render of [renderText, renderMarkdown]) {
    const report = { evaluation: 'no_sites', mutators: 'targeted' };
    const diagnostic = { file: 'broken.ts', path: 'diagnostic' };
    for (const extra of [{}, { scannedFiles: 1, extraction: [diagnostic] }, { scannedFiles: 1, noSitesHint: 'specific' }]) {
      assert.doesNotMatch(render({ ...report, ...extra }), /--mutators full/);
    }
    assert.match(render({ ...report, extraction: [diagnostic, { file: 'ok.ts', path: 'fast' }] }), /--mutators full/);
    const extraction = Array.from({ length: 12 }, (_, i) => ({ file: i + '.ts' }));
    const mutants = ['a\nb.ts', 'a\tb.ts'].map(file => ({ location: { file }, status: 'killed' }));
    const output = render({ evaluation: 'evaluated', mutants, extraction, assertionSuggestions: { suggested: 0, summary: 'No suggestions available' } });
    assert.match(output, /No suggestions available/);
    assert.equal(output.match(/a b\.ts/g)?.length, 2);
    assert.match(output, /and 2 more files with 0 edits/);
    assert.doesNotMatch(output, /11\.ts/);
  }
});

test('conventional reports retain selected sources without extraction records', async t => {
  const { analyzeConventional } = await import('../src/conventional.mjs');
  const root = mkdtempSync(join(tmpdir(), 'empty-sources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = ['first.ts', 'second.ts'];
  for (const file of files) writeFileSync(join(root, file), 'export const identity = x => x;');
  const report = await analyzeConventional(root, files, { mutators: 'targeted' });
  assert.deepEqual(report.extraction, []);
  assert.deepEqual(report.scannedFileList, files);
  for (const render of [renderText, renderMarkdown]) {
    const output = render(report);
    for (const file of files) assert.ok(output.includes(file));
    assert.match(output, /--mutators full/);
  }
});

test('file summaries cap only empty files and preserve Markdown counts', () => {
  const report = { evaluation: 'no_sites', mutators: 'targeted' };
  for (const render of [renderText, renderMarkdown]) {
    for (const count of [10, 11]) {
      const extraction = Array.from({ length: count }, (_, i) => ({ file: `empty-${i}.ts` }));
      const output = render({ ...report, extraction });
      assert.equal(output.match(/empty-\d+\.ts/g)?.length, 10);
      assert.equal(output.includes('... and 1 more file with 0 edits'), count === 11);
      assert.equal(output.includes('more file'), count === 11);
    }
    assert.doesNotMatch(render({ ...report, scannedFiles: 0 }), /--mutators full/);
    assert.doesNotMatch(render({ ...report, mutators: 'full', noSitesReason: 'no-editable-expressions-in-changed-lines' }), /use --mutators full/);
    assert.doesNotMatch(render({ ...report, scannedFiles: 2, extraction: [{ path: 'diagnostic' }] }), /--mutators full/);
    assert.doesNotMatch(render({ ...report, scannedFiles: 1, noSitesReason: 'no-source-files' }), /--mutators full/);
    assert.doesNotMatch(render({ ...report, scannedFiles: 1, mutators: 'full' }), /Try --mutators full/);
    assert.doesNotMatch(render({ ...report, scannedFiles: 1, profile: 'witnesses' }), /Try --mutators full/);
    assert.doesNotMatch(render({ ...report, scannedFiles: 1, shard: { index: 99, total: 100, totalCandidates: 4, selectedCandidates: 0 } }), /Try --mutators full/);
    assert.doesNotMatch(render({ ...report, scannedFiles: 2, profile: 'witnesses', extraction: [{ file: 'a.ts' }, { file: 'b.ts' }] }), /a\.ts/);
    assert.doesNotMatch(render({ ...report, assertionSuggestions: { suggested: 1, summary: 'hidden summary' } }), /hidden summary/);
  }
  assert.doesNotMatch(renderMarkdown(report), /\| File \|/);
  const location = { file: 'one.ts' };
  const simple = renderMarkdown({ mutants: [{ status: 'killed', location }] });
  assert.match(simple, /\| `one.ts` \| 1 \| 1 \| 0 \| 0 \|/);
  assert.doesNotMatch(simple, /Timeout|prior/);
  const specialMd = renderMarkdown({ extraction: [{ file: 'a|b.ts' }, { file: 'c`d.ts' }], mutants: [{ status: 'timeout', location: { file: 'a|b.ts' } }] });
  assert.ok(specialMd.includes('| `a\\|b.ts` | 1 | 0 | 0 | 1 | 0 |'));
  assert.ok(specialMd.includes("| `c'd.ts` | 0 | 0 | 0 | 0 | 0 |"));
  for (const file of ['', undefined]) {
    assert.match(renderMarkdown({ mutants: [{ status: 'killed', location: { file } }] }), /\(unknown\)/);
  }
  const prior = renderMarkdown({ extraction: [{ file: 'one.ts' }, { file: 'two.ts' }], mutants: [{ status: 'killed', evidence: 'prior-report', location }, { status: 'timeout', location }] });
  assert.match(prior, /\| Timeout \|/);
  assert.ok(prior.includes('| `one.ts` | 2 | 0 (+1 prior) | 0 | 1 | 0 |'));
});
