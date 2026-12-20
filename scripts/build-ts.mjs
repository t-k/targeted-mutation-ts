import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const ts7Dir = dirname(require.resolve('typescript-7/package.json'));
const tsc = resolve(ts7Dir, 'bin/tsc');
const extraArgs = process.argv.slice(2);
const noEmit = extraArgs.includes('--noEmit');

const result = spawnSync(process.execPath, [tsc, '-p', resolve(root, 'tsconfig.json'), ...extraArgs], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});

if (result.error) throw result.error;
if (result.status !== 0) {
  process.exitCode = result.status ?? 1;
} else if (!noEmit && process.platform !== 'win32') {
  const binEntry = resolve(root, 'bin/tmt.mjs');
  if (existsSync(binEntry)) chmodSync(binEntry, 0o755);
}
