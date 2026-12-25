import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('pack rejects stale and missing runtime outputs before staging', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pack-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'package.json'), '{}');
  for (const group of ['src', 'bin']) {
    mkdirSync(join(cwd, 'ts', group), { recursive: true });
    mkdirSync(join(cwd, group));
    const output = join(cwd, group, 'a.mjs');
    writeFileSync(join(cwd, 'ts', group, 'a.mts'), '');
    if (group === 'src') {
      writeFileSync(output, '');
      utimesSync(output, 1, 1);
    }
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/pack-runtime.mts', import.meta.url)), '--only', 'main'], { cwd, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /npm run build:ts/);
    assert.ok(result.stderr.includes(join(group, 'a.mjs')));
    writeFileSync(output, '');
  }
  for (const group of ['src', 'bin']) {
    const orphan = join(group, 'old.mjs');
    writeFileSync(join(cwd, orphan), '');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/pack-runtime.mts', import.meta.url)), '--only', 'main'], { cwd, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(orphan), result.stderr);
    rmSync(join(cwd, orphan));
  }
});
