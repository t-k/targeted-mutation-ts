import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { decisionBinaryName } from '../ts/src/runtime-binaries.mts';
import { mainManifest, platformManifest } from './release-manifests.mts';

const { values } = parseArgs({ options: { only: { type: 'string' } } });
if (values.only && !['main', 'platform'].includes(values.only)) throw new Error('Expected --only main|platform');

const root = JSON.parse(readFileSync('package.json', 'utf8'));
const output = resolve('build/packages');
const syntax = 'build/typescript-syntax/';
mkdirSync(output, { recursive: true });

function run(command: string, args: string[], options: Partial<SpawnSyncOptionsWithStringEncoding> = {}): string {
  const shell = process.platform === 'win32' && command.endsWith('.cmd');
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120_000, shell, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')}: ${result.error?.message ?? result.stderr + result.stdout}`);
  return result.stdout;
}

function pack(staging: string, manifest: Record<string, unknown>): void {
  writeFileSync(join(staging, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const filename = run(npm, ['pack', '--ignore-scripts', '--silent'], { cwd: staging }).trim();
  const archive = join(output, filename);
  renameSync(join(staging, filename), archive);
  console.log(archive);
}

function staged(build: (staging: string) => void): void {
  const staging = mkdtempSync(join(resolve('build'), '.tmt-pack-'));
  try {
    build(staging);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function packMain() {
  for (const group of ['src', 'bin']) {
    for (const name of readdirSync(join('ts', group), { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.mts') || name.endsWith('.d.mts')) continue;
      const source = join('ts', group, name);
      const output = join(group, name.replace(/\.mts$/, '.mjs'));
      const generated = statSync(output, { throwIfNoEntry: false });
      if (!generated?.isFile() || generated.mtimeMs < statSync(source).mtimeMs) {
        throw new Error(`Missing or stale ${output} for ${source}. Run npm run build:ts before packing.`);
      }
    }
    for (const name of readdirSync(group, { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.mjs')) continue;
      const source = join('ts', group, name.replace(/\.mjs$/, '.mts'));
      if (!statSync(source, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Orphan ${join(group, name)} without ${source}. Run npm run build:ts before packing.`);
      }
    }
  }
  staged(staging => {
    const manifest = mainManifest(root);
    run(process.execPath, ['scripts/build-typescript-syntax.mts', join(staging, syntax)]);
    // Keep the compiler that produced the syntax parser private to the tool, even under a project-wide TypeScript override.
    const compiler = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
    if (JSON.parse(readFileSync(join(compiler, 'package.json'), 'utf8')).version !== '6.0.3') throw new Error('Packing requires TypeScript 6.0.3');
    cpSync(compiler, join(staging, 'build/typescript'), { recursive: true });
    const parser = createRequire(import.meta.url).resolve('smol-toml');
    const toml = join(staging, 'build/smol-toml');
    mkdirSync(toml, { recursive: true });
    copyFileSync(parser, join(toml, 'index.cjs'));
    copyFileSync(join(dirname(parser), '../LICENSE'), join(toml, 'LICENSE'));
    for (const file of manifest.files) {
      if (file === syntax || file === 'build/typescript/' || file === 'build/smol-toml/') continue;
      const target = join(staging, file);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(resolve(file), target, { recursive: true });
    }
    pack(staging, manifest);
  });
}

// The Lean toolchain ships the licenses of the libraries linked into the decision executable.
function leanLicenses(target: string): void {
  mkdirSync(target, { recursive: true });
  const cached = resolve('proof/lean/.lake/build/bin/lean-licenses');
  if (process.env.TMT_USE_CACHED_LEAN === '1' && existsSync(join(cached, 'LICENSE')) && existsSync(join(cached, 'LICENSES'))) {
    for (const file of ['LICENSE', 'LICENSES']) copyFileSync(join(cached, file), join(target, file));
  } else {
    const elan = resolve(homedir(), '.elan/bin', process.platform === 'win32' ? 'lake.exe' : 'lake');
    const lake = process.env.LAKE ?? (existsSync(elan) ? elan : 'lake');
    const prefix = run(lake, ['env', 'lean', '--print-prefix'], { cwd: resolve('proof/lean') }).trim();
    for (const file of ['LICENSE', 'LICENSES']) copyFileSync(join(prefix, file), join(target, file));
  }
  // Lean's notice file omits the GPL text that the LGPL incorporates and the libuv notice.
  for (const file of ['GPL-3.0.txt', 'libuv-LICENSE.txt', 'libuv-LICENSE-extra.txt']) copyFileSync(join('licenses', file), join(target, file));
}

function packPlatform() {
  staged(staging => {
    const manifest = platformManifest(root, process.platform, process.arch);
    const windows = process.platform === 'win32';
    const profile = windows ? [] : ['--pgo'];
    const built = spawnSync(process.execPath, ['scripts/build-native.mts', ...profile, '--output', join(staging, 'tmt.node')],
      { stdio: ['ignore', 2, 2] });
    if (built.status !== 0) throw new Error('The native extractor build failed');
    const filename = decisionBinaryName();
    const decisionBuild = join('build', filename);
    if (!existsSync(decisionBuild)) throw new Error('Run npm run build:lean before packing the platform package');
    const decide = join(staging, filename);
    copyFileSync(decisionBuild, decide);
    if (!windows) chmodSync(decide, 0o755);
    const stripped = spawnSync(windows ? 'llvm-strip' : 'strip', [decide], { encoding: 'utf8' });
    if (stripped.status !== 0) console.warn(`strip was not applied: ${stripped.error?.message ?? stripped.stderr}`);
    const answer = run(decide, [], { input: '[]', timeout: 15_000 });
    if (answer.trim() !== '[]') throw new Error(`The packed decision executable answered ${answer}`);
    leanLicenses(join(staging, 'lean'));
    for (const file of ['LICENSE', 'NOTICE']) copyFileSync(file, join(staging, file));
    writeFileSync(join(staging, 'README.md'), `# ${manifest.name}

Native parser and Lean decision executable of [${root.name}](${root.homepage}) for ${process.platform} ${process.arch}.

Install \`${root.name}\`. npm selects this package for a matching machine.
`);
    pack(staging, manifest);
  });
}

if (values.only !== 'platform') packMain();
if (values.only !== 'main') packPlatform();
