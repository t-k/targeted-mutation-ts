import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { decisionBinaryName } from '../src/runtime-binaries.mjs';
import { mainManifest, platformManifest } from './release-manifests.mjs';

const { values } = parseArgs({ options: { only: { type: 'string' } } });
if (values.only && !['main', 'platform'].includes(values.only)) throw new Error('Expected --only main|platform');

const root = JSON.parse(readFileSync('package.json', 'utf8'));
const output = resolve('build/packages');
const syntax = 'build/typescript-syntax/';
mkdirSync(output, { recursive: true });

function run(command, args, options = {}) {
  const shell = process.platform === 'win32' && command.endsWith('.cmd');
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120_000, shell, ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')}: ${result.error?.message ?? result.stderr + result.stdout}`);
  return result.stdout;
}

function pack(staging, manifest) {
  writeFileSync(join(staging, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const [{ filename }] = JSON.parse(run(npm, ['pack', '--ignore-scripts', '--json'], { cwd: staging }));
  const archive = join(output, filename);
  renameSync(join(staging, filename), archive);
  console.log(archive);
}

function staged(build) {
  const staging = mkdtempSync(join(resolve('build'), '.tmt-pack-'));
  try {
    build(staging);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const syntaxAssetNames = ['typescript-syntax.cjs', 'LICENSE.txt', 'ThirdPartyNoticeText.txt'];

function reusableSyntaxAssets() {
  const files = syntaxAssetNames.map(name => resolve(syntax, name));
  if (!files.every(file => existsSync(file))) return false;
  let tsEntry;
  try {
    tsEntry = createRequire(import.meta.url).resolve('typescript');
  } catch {
    return false;
  }
  const builtAt = Math.min(...files.map(file => statSync(file).mtimeMs));
  const inputs = [
    'package.json',
    'package-lock.json',
    'scripts/build-typescript-syntax.mjs',
    'src/typescript-extraction.mjs',
    'src/typescript-grammar.mjs',
    'src/typescript-bindings.mjs',
    'src/probe.mjs',
    'src/prototype.mjs',
    tsEntry,
  ];
  return inputs.every(input => existsSync(resolve(input)) && statSync(resolve(input)).mtimeMs <= builtAt);
}

function packMain() {
  staged(staging => {
    const manifest = mainManifest(root);
    if (reusableSyntaxAssets()) {
      const targetSyntax = join(staging, syntax);
      mkdirSync(targetSyntax, { recursive: true });
      for (const name of syntaxAssetNames) copyFileSync(resolve(syntax, name), join(targetSyntax, name));
    } else {
      run(process.execPath, ['scripts/build-typescript-syntax.mjs', join(staging, syntax)]);
    }
    for (const file of manifest.files) {
      if (file === syntax) continue;
      const target = join(staging, file);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(resolve(file), target, { recursive: true });
    }
    pack(staging, manifest);
  });
}

// The Lean toolchain ships the licenses of the libraries linked into the decision executable.
function leanLicenses(target) {
  const elan = resolve(homedir(), '.elan/bin', process.platform === 'win32' ? 'lake.exe' : 'lake');
  const lake = process.env.LAKE ?? (existsSync(elan) ? elan : 'lake');
  const prefix = run(lake, ['env', 'lean', '--print-prefix'], { cwd: resolve('proof/lean') }).trim();
  mkdirSync(target, { recursive: true });
  for (const file of ['LICENSE', 'LICENSES']) copyFileSync(join(prefix, file), join(target, file));
  // Lean's notice file omits the GPL text that the LGPL incorporates and the libuv notice.
  for (const file of ['GPL-3.0.txt', 'libuv-LICENSE.txt', 'libuv-LICENSE-extra.txt']) copyFileSync(join('licenses', file), join(target, file));
}

function packPlatform() {
  staged(staging => {
    const manifest = platformManifest(root, process.platform, process.arch);
    const windows = process.platform === 'win32';
    const profile = windows ? [] : ['--pgo'];
    const built = spawnSync(process.execPath, ['scripts/build-native.mjs', ...profile, '--output', join(staging, 'tmt.node')],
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
