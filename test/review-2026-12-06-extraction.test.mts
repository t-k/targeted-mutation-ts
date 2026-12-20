import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectComparisons } from '../src/analysis.mjs';
import { byteLocations, extract, extractFallback } from '../src/extract.mjs';
import { extractTypeScript } from '../src/typescript-extraction.mjs';
import { mainManifest, platformManifest, tarballName } from '../scripts/release-manifests.mts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function messages(result) {
  return (result.diagnostics ?? []).map(diagnostic => diagnostic.message);
}

// A1: the inclusive end of a right operand must land on a UTF-8 code-point boundary.
for (const [label, source, line, column] of [
  ['a multi-byte identifier', 'export function f(age: number, 上限: number) { return age < 上限; }\n', 1, 57],
  ['a four-byte identifier', 'export function f(age: number, 𠮷: number) { return age < 𠮷; }\n', 1, 57],
  ['a two-byte identifier on its own line', 'export const f = (age: number, é: number) => age <\n  é;\n', 1, 50],
]) {
  test(`operand scope accepts ${label} as the right operand`, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-a1-')));
    try {
      writeFileSync(join(root, 'age.ts'), source as any);
      const run = lines => collectComparisons(root, ['age.ts'], { lines })
        .subjects.flatMap(subject => subject.sites.map(site => [site.operator, site.location.line, site.location.column]));
      assert.deepEqual(run(undefined), [['<', line, column]]);
      // The last line of the right operand selects the comparison.
      const last = String(source).trimEnd().split('\n').length;
      assert.deepEqual(run([`age.ts:${last}`]), [['<', line, column]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('byteLocations agrees with the JavaScript fallback for code-point starts', () => {
  const source = Buffer.from('a < 上限\n< 𠮷');
  const offsets = [0, 2, 4, 7, 11, 13];
  const expected = offsets.flatMap(offset => {
    const lines = source.toString('utf8', 0, offset).split("\n");
    return [lines.length, lines.at(-1).length + 1];
  });
  assert.deepEqual([...byteLocations(source, offsets)], expected);
});

// A11: overload signatures of a private method are not duplicate private names.
test('private method overload signatures are not duplicate private names', () => {
  const source = 'export class A {\n  #accept(v: number): boolean;\n  #accept(v: string): boolean;\n  #accept(v: unknown) { return Number(v) > 1; }\n  static #s(): void;\n  static #s() {}\n  check(v: number) { return this.#accept(v); }\n}\n';
  for (const run of [extractTypeScript, (text, options) => extractFallback(Buffer.from(text), options), (text, options) => extract(Buffer.from(text), options)]) {
    const result = run(source, { file: 'a.ts' });
    assert.deepEqual(messages(result), []);
    assert.notEqual(result.path, 'diagnostic');
    assert.equal(result.candidates.length, 1);
  }
});

test('two private methods with bodies are still duplicate private names', () => {
  const result = extractTypeScript('export class A {\n  #a() { return 1 > 0; }\n  #a() {}\n}\n', { file: 'a.ts' });
  assert.equal(result.path, 'diagnostic');
  assert.deepEqual(messages(result), ["Duplicate private name '#a'"]);
});

// C24: Windows paths, exercised by presenting the script with win32 as its platform.
function asWindows(scratch, extra = '') {
  const preload = join(scratch, 'win32.cjs');
  writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: 'win32' });\n${extra}`);
  return preload;
}

test('publish-packages starts npm.cmd through the shell on Windows', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'tmt-review-c24-'));
  try {
    // A directory name with a space checks that the shell receives the tarball path as one argument.
    const packages = join(scratch, 'release packages');
    mkdirSync(packages);
    const root = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
    const manifests = [mainManifest(root), ...[['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'arm64'], ['linux', 'x64'],
      ['win32', 'x64']].map(([platform, arch]) => platformManifest(root, platform, arch))];
    for (const manifest of manifests) {
      const staging = join(scratch, 'staging', tarballName(manifest));
      mkdirSync(join(staging, 'package'), { recursive: true });
      writeFileSync(join(staging, 'package', 'package.json'), JSON.stringify(manifest));
      assert.equal(spawnSync('tar', ['-czf', join(packages, tarballName(manifest)), '-C', staging, 'package']).status, 0);
    }
    const tarball = join(packages, tarballName(manifests[0]));
    const log = join(scratch, 'calls.jsonl');
    const preload = asWindows(scratch, `
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const real = childProcess.spawnSync;
childProcess.spawnSync = function (command, args, options) {
  if (!/^npm/.test(command)) return real.call(this, command, args, options);
  require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify([command, args, !!options?.shell]) + '\\n');
  if (args[0] === 'view') return { status: 1, stdout: '', stderr: 'npm error code E404' };
  return { status: 0, stdout: '', stderr: '' };
};
syncBuiltinESMExports();
`);
    const run = spawnSync(process.execPath, ['-r', preload, resolve(ROOT, 'scripts/publish-packages.mts'), packages], {
      encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '' },
    });
    assert.equal(run.status, 0, run.stderr);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.length, 12);
    for (const [command, , shell] of calls) assert.deepEqual([command, shell], ['npm.cmd', true]);
    assert.deepEqual(calls.at(-1)[1], ['publish', `"${tarball}"`, '--access', 'public']);
    assert.deepEqual(calls.at(-2)[1], ['view', `${manifests[0].name}@${manifests[0].version}`, 'version', '--json']);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
