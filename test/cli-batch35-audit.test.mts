import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('CLI reports skipped suggestions and sends audit progress only to stderr', t => {
  const root = mkdtempSync(join(tmpdir(), 'audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'gate.mjs', ...args], { encoding: 'utf8' });
  writeFileSync(join(root, 'gate.mjs'), 'export const gate = x => x;');
  assert.match(run('--suggest-assertions', '--format', 'text').stdout, /No assertion suggested: .*no edit sites/i);
  assert.match(run('--format', 'text').stdout, /--mutators full/);
  writeFileSync(join(root, 'gate.mjs'), 'export const gate = x => x >= 1;');
  writeFileSync(join(root, 'gate.test.mjs'), "import test from 'node:test'; import {gate} from './gate.mjs'; test('gate', () => gate(1));");
  for (const [format, ...flags] of [['json'], ['text', '--quiet'], ['json', '--progress', '--quiet'], ['text', '--progress'], ['text', '--progress', '--no-progress'], ['json', '--no-progress']]) {
    const result = run('--audit', '--runner', 'node', '--test', 'gate.test.mjs', '--no-fail-on-gaps', '--format', format, ...flags);
    assert.equal(result.status, 0, result.stderr);
    if (format === 'json') assert.equal(JSON.parse(result.stdout).evaluation, 'evaluated');
    if (flags.includes('--quiet') || flags.includes('--no-progress')) assert.doesNotMatch(result.stderr, /\[tmt\]/);
    else {
      assert.match(result.stderr, /Running \d+ mutant\(s\) \(est\. /);
      assert.match(result.stderr, /\d+\/\d+ completed/);
    }
  }
});
