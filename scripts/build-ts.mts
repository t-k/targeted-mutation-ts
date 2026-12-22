import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'pulsec';

const root = fileURLToPath(new URL('..', import.meta.url));
const extraArgs = process.argv.slice(2);
const noEmit = extraArgs.includes('--noEmit');
const forceTsc = extraArgs.includes('--tsc');

const outputGroups = [
  { srcDir: resolve(root, 'ts/bin'), outDir: resolve(root, 'bin') },
  { srcDir: resolve(root, 'ts/src'), outDir: resolve(root, 'src') },
];

function pruneStaleOutputs(): void {
  for (const { srcDir, outDir } of outputGroups) {
    if (!existsSync(srcDir) || !existsSync(outDir)) continue;
    const expected = new Set(
      readdirSync(srcDir)
        .filter(entry => entry.endsWith('.mts'))
        .map(entry => entry.slice(0, -4) + '.mjs'),
    );
    for (const existing of readdirSync(outDir)) {
      if (!existing.endsWith('.mjs')) continue;
      if (!expected.has(existing)) {
        rmSync(join(outDir, existing), { force: true });
      }
    }
  }
}

if (noEmit || forceTsc) {
  const require = createRequire(import.meta.url);
  const ts7Dir = dirname(require.resolve('typescript-7/package.json'));
  const tsc = resolve(ts7Dir, 'bin/tsc');
  const tscArgs = extraArgs.filter(arg => arg !== '--tsc');
  const configs = noEmit && !tscArgs.some(arg => arg === '-p' || arg === '--project')
    ? ['tsconfig.json', 'tsconfig.scripts.json', 'tsconfig.all.json']
    : ['tsconfig.json'];
  for (const config of configs) {
    const result = spawnSync(process.execPath, [tsc, '-p', resolve(root, config), ...tscArgs], {
      cwd: root,
      stdio: 'inherit',
      env: process.env,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  }
  if (!process.exitCode && !noEmit) {
    pruneStaleOutputs();
    if (process.platform !== 'win32') {
      const binEntry = resolve(root, 'bin/tmt.mjs');
      if (existsSync(binEntry)) chmodSync(binEntry, 0o755);
    }
  }
} else {
  let failed = false;
  for (const { srcDir, outDir } of outputGroups) {
    mkdirSync(outDir, { recursive: true });
    for (const entry of readdirSync(srcDir).sort()) {
      if (!entry.endsWith('.mts')) continue;
      const srcPath = join(srcDir, entry);
      const outPath = join(outDir, entry.slice(0, -4) + '.mjs');
      const source = readFileSync(srcPath, 'utf8');
      const result = compile(source, { file: srcPath, target: 'esnext', module: 'preserve' });
      if (result.code === null) {
        failed = true;
        for (const diag of result.diagnostics ?? []) {
          process.stderr.write(`${srcPath}: ${diag.message ?? JSON.stringify(diag)}\n`);
        }
        continue;
      }
      writeFileSync(outPath, result.code, 'utf8');
    }
  }
  if (failed) {
    process.exitCode = 1;
  } else {
    pruneStaleOutputs();
    if (process.platform !== 'win32') {
      const binEntry = resolve(root, 'bin/tmt.mjs');
      if (existsSync(binEntry)) chmodSync(binEntry, 0o755);
    }
  }
}
