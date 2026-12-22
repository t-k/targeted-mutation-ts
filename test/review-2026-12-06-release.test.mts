import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeCampaignContextDetails, openCheckpoint } from '../src/checkpoint.mjs';
import { renderSarif, sarifUriPrefix } from '../src/sarif.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const workflow = name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');

const table = name => {
  const [header, ...rows] = readFileSync(new URL(`../verification/pict/${name}.tsv`, import.meta.url), 'utf8').trim().split(/\r?\n/);
  const names = header.split('\t');
  return rows.map(row => Object.fromEntries(row.split('\t').map((value, index) => [names[index], value])));
};

function writeFiles(root, files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content as any);
  }
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const PROJECT_DIRS = {
  Top: { Plain: '' },
  Nested: { Plain: 'packages/app', NeedsEncoding: 'packages/my app#1' },
  Deep: { Plain: 'a/b/c', NeedsEncoding: 'a b/c#d/料金 e' },
};
const FILES = {
  Plain: { reported: 'src/cart.ts', onDisk: 'src/cart.ts' },
  Backslash: { reported: 'src\\cart.ts', onDisk: 'src/cart.ts' },
  NeedsEncoding: { reported: 'src/料金 #1.ts', onDisk: 'src/料金 #1.ts' },
};

for (const row of table('sarif-artifact-uri')) {
  test(`B4: SARIF uri is repository-root relative (${JSON.stringify(row)})`, () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-sarif-uri-')));
    try {
      if (row.Git === 'Yes') git(top, 'init', '-q');
      const projectDir = join(top, PROJECT_DIRS[row.Depth][row.Prefix]);
      const file = FILES[row.File];
      writeFiles(projectDir, { [file.onDisk]: 'export const x = 1;\n' });
      const uriPrefix = sarifUriPrefix(projectDir);
      const sarif = renderSarif({
        evaluation: 'evaluated',
        diagnostics: [{ kind: 'INPUT GAP', location: { file: file.reported, line: 1, column: 1 }, rule: 'comparison-boundary/v1' }],
      }, { version: '0.0.0', uriPrefix });
      const run = sarif.runs[0];
      const artifact = run.results[0].locations[0].physicalLocation.artifactLocation;
      assert.equal(artifact.uriBaseId, '%SRCROOT%');
      // Outside Git, the project root is the base.
      const base = row.Git === 'Yes' ? top : projectDir;
      assert.equal(fileURLToPath(new URL(artifact.uri, pathToFileURL(base + '/'))), resolve(projectDir, file.onDisk));
      assert.ok(!artifact.uri.includes(' ') && !artifact.uri.includes('#'), artifact.uri);
      // The run names the base without writing a local absolute path into the artifact.
      assert.ok(run.originalUriBaseIds['%SRCROOT%'].description.text);
      assert.ok(!JSON.stringify(sarif).includes(top), 'no absolute path in SARIF');
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });
}

test('B4: renderSarif without a prefix keeps project-relative uris', () => {
  const sarif = renderSarif({ diagnostics: [{ kind: 'INPUT GAP', location: { file: 'src/a.ts', line: 1 } }] });
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/a.ts');
});

test('B4: the CLI emits repository-root relative SARIF uris for a nested package', () => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-sarif-cli-')));
  try {
    git(top, 'init', '-q');
    const root = join(top, 'packages', 'app');
    writeFiles(root, {
      'package.json': '{ "type": "module" }',
      'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
      'test/limit.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import { isLarge } from '../src/limit.mjs';",
        "test('large', () => { assert.equal(isLarge(500), true); assert.equal(isLarge(1), false); });",
        '',
      ].join('\n'),
    });
    const run = spawnSync(process.execPath, [cli, 'analyze', '.', 'src/limit.mjs', '--runner', 'node', '--test', 'test/limit.test.mjs', '--format', 'sarif'],
      { cwd: root, encoding: 'utf8', timeout: 120_000 });
    const sarif = JSON.parse(run.stdout);
    const uris = sarif.runs[0].results.map(result => result.locations[0].physicalLocation.artifactLocation.uri);
    assert.ok(uris.length > 0, run.stderr);
    assert.deepEqual([...new Set(uris)], ['packages/app/src/limit.mjs']);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test('B7: the release publishes only after the CI suite and an ancestry check of the tag', () => {
  const release = workflow('release.yml');
  const ci = workflow('ci.yml');
  // ci.yml can be called from the release workflow.
  assert.match(ci.split(/\njobs:\n/)[0], /\n {2}workflow_call:/);
  assert.match(release, /\n {2}ci:\n(?: {4}.*\n)*? {4}uses: \.\/\.github\/workflows\/ci\.yml\n/);
  assert.match(release, /\n {2}tag-on-main:\n/);
  assert.match(release, /git merge-base --is-ancestor/);
  const needs = release.match(/\n {2}publish:\n(?: {4}.*\n)*? {4}needs: \[([^\]]*)\]/)?.[1].split(',').map(s => s.trim());
  assert.deepEqual(needs?.sort(), ['ci', 'package', 'tag-on-main', 'verify-c', 'verify-fstar', 'verify-tla']);
  // The README claims only what CI runs: the browser integration tests are local.
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.equal(ci.includes('test:e2e'), false);
  assert.match(readme, /`npm run test:e2e`\) run locally, not in CI/);
});

test('B8(a): a checkpoint reuses only outcome lines stamped with the current context', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-ckpt-stamp-')));
  try {
    const path = join(dir, 'ckpt.jsonl');
    const outcome = { status: 'killed' };
    writeFileSync(path, [
      { event: 'format', version: 1 },
      { event: 'campaign_started', context: 'C1', metadata: {} },
      // Written by a concurrent run under another context after this file's header was rewritten.
      { event: 'outcome', key: 'other', context: 'C2', outcome },
      // A line without a context cannot vouch for the context it was produced under.
      { event: 'outcome', key: 'unstamped', outcome },
      { event: 'outcome', key: 'mine', context: 'C1', outcome },
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    const store = openCheckpoint(path, 'C1');
    assert.equal(store.matched, true);
    assert.deepEqual(['other', 'unstamped', 'mine'].map(key => store.has(key)), [false, false, true]);
    assert.equal(store.reused, 1);
    store.record('fresh', { status: 'survived' });
    store.complete();
    const lines = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.slice(-2).map(line => line.context), ['C1', 'C1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B8(a): two runs under different contexts sharing a checkpoint never reuse each other\'s outcomes', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-ckpt-race-')));
  try {
    const path = join(dir, 'ckpt.jsonl');
    const first = openCheckpoint(path, 'C1');
    // The second run rewrites the header while the first is still running.
    const second = openCheckpoint(path, 'C2');
    first.record('k', { status: 'killed' });
    second.record('j', { status: 'survived' });
    const resumed = openCheckpoint(path, 'C2');
    assert.equal(resumed.matched, true);
    assert.equal(resumed.has('k'), false);
    assert.equal(resumed.has('j'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B8(b): a looping or dangling symbolic link does not stop the context hash', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-ckpt-loop-')));
  try {
    writeFiles(root, {
      'package.json': '{ "type": "module" }',
      'src/a.mjs': 'export const a = 1;\n',
    });
    // `stat` fails with ELOOP on these; before links were hashed such entries were skipped.
    symlinkSync('loop', join(root, 'src', 'loop'));
    symlinkSync('pong', join(root, 'src', 'ping'));
    symlinkSync('ping', join(root, 'src', 'pong'));
    symlinkSync('nowhere.txt', join(root, 'src', 'dangling'));
    const context = () => computeCampaignContextDetails([], {}, root);
    const before = context();
    assert.equal(typeof before.fixtureHash, 'string');
    assert.deepEqual(context(), before);
    // The link text still counts, even when it cannot be resolved.
    unlinkSync(join(root, 'src', 'loop'));
    symlinkSync('./loop', join(root, 'src', 'loop'));
    assert.notEqual(context().fixtureHash, before.fixtureHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B8(b): a symbolic link\'s target is part of the campaign context', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-ckpt-link-')));
  try {
    writeFiles(root, {
      'package.json': '{ "type": "module" }',
      'src/a.mjs': 'export const a = 1;\n',
      'fixtures/one.txt': 'one\n',
      'fixtures/two.txt': 'two\n',
      'shared/data.txt': 'v1\n',
      'fixtures/plain.txt': 'plain\n',
    });
    const link = join(root, 'fixtures', 'current');
    symlinkSync('one.txt', link);
    symlinkSync('../shared', join(root, 'fixtures', 'shared-dir'));
    const context = () => computeCampaignContextDetails([], {}, root);
    const before = context();
    unlinkSync(link);
    symlinkSync('two.txt', link);
    const retargeted = context();
    assert.notEqual(retargeted.fixtureHash, before.fixtureHash);
    // A link to a file also follows the file's content.
    writeFileSync(join(root, 'fixtures', 'two.txt'), 'changed\n');
    const edited = context();
    assert.notEqual(edited.fixtureHash, retargeted.fixtureHash);
    // Retargeting a link to a directory changes the context too, without walking through it.
    unlinkSync(join(root, 'fixtures', 'shared-dir'));
    symlinkSync('../src', join(root, 'fixtures', 'shared-dir'));
    assert.notEqual(context().fixtureHash, edited.fixtureHash);
    // Regular files still count as before.
    const linked = context();
    writeFileSync(join(root, 'fixtures', 'plain.txt'), 'edited\n');
    assert.notEqual(context().fixtureHash, linked.fixtureHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

