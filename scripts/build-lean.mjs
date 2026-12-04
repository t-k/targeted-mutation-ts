import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { decisionBinaryName } from '../src/runtime-binaries.mjs';

const cwd = fileURLToPath(new URL('../proof/lean/', import.meta.url));
const filename = decisionBinaryName();
const builtBinary = resolve(cwd, '.lake/build/bin', filename);
const trackedConfigFiles = new Set(['lean-toolchain', 'lake-manifest.json', 'lakefile.toml']);

function latestInputMtimeMs(dir) {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.lake') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, latestInputMtimeMs(full));
    } else if (entry.isFile() && (entry.name.endsWith('.lean') || trackedConfigFiles.has(entry.name))) {
      latest = Math.max(latest, statSync(full).mtimeMs);
    }
  }
  return latest;
}

const binaryStat = statSync(builtBinary, { throwIfNoEntry: false });
const needsBuild = process.env.TMT_FORCE_LEAN_BUILD === '1' ||
  !binaryStat?.isFile() ||
  binaryStat.mtimeMs < latestInputMtimeMs(cwd);

if (needsBuild) {
  const elan = resolve(homedir(), '.elan/bin', process.platform === 'win32' ? 'lake.exe' : 'lake');
  const lake = process.env.LAKE ?? (existsSync(elan) ? elan : 'lake');
  const isBatchWrapper = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(lake);
  const built = isBatchWrapper
    ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${lake}" build"`],
      { cwd, stdio: 'inherit', windowsVerbatimArguments: true })
    : spawnSync(lake, ['build'], { cwd, stdio: 'inherit' });
  if (built.error) throw built.error;
  if (built.status !== 0) process.exit(built.status ?? 1);
}

const output = fileURLToPath(new URL('../build/', import.meta.url));
mkdirSync(output, { recursive: true });
copyFileSync(builtBinary, resolve(output, filename));
