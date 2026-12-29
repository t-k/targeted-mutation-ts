import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decisionBinaryName } from '../src/runtime-binaries.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const target = `${process.platform}-${process.arch}`;
const platformName = `@targeted-mutation/tmt-${target}`;
const decision = decisionBinaryName();
const windows = process.platform === 'win32';
const cliArgs = process.argv.slice(2);
const portable = cliArgs.includes('--portable');
const positionals = cliArgs.filter(arg => arg !== '--portable');
const tarball = resolve(positionals[0] ?? `build/packages/targeted-mutation-${version}.tgz`);
const platformTarball = portable ? null : resolve(positionals[1] ?? `build/packages/targeted-mutation-tmt-${target}-${version}.tgz`);
const fixture = resolve('fixtures/eligibility');
const cwd = mkdtempSync(join(tmpdir(), 'tmt pack test-'));
const npm = windows ? 'npm.cmd' : 'npm';
const combinations = readFileSync(new URL('../verification/pict/runtime-dependencies.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));

function invoke(command: string, args: string[], options?: Partial<SpawnSyncOptionsWithStringEncoding>): SpawnSyncReturns<string> {
  const shell = windows && command.endsWith('.cmd');
  return spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 240_000, shell, ...options });
}

function run(command: string, args: string[], options?: Partial<SpawnSyncOptionsWithStringEncoding>): string {
  const result = invoke(command, args, options);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
  return result.stdout;
}

try {
  cpSync(fixture, join(cwd, 'fixture'), { recursive: true });
  cpSync(tarball, join(cwd, 'main-runtime.tgz'));
  const project: { name: string; version: string; private: boolean; overrides?: Record<string, string> } = { name: 'tmt-pack-test', version: '1.0.0', private: true };
  if (!portable) {
    cpSync(platformTarball!, join(cwd, 'native-runtime.tgz'));
    // Point npm at the staged archive while leaving the native dependency transitive.
    project.overrides = { [platformName]: 'file:./native-runtime.tgz' };
  }
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(project));
  const platformPackage = join(cwd, 'node_modules', platformName);
  const install = (...packages: string[]) => {
    run(npm, ['install', ...packages, '--no-audit', '--no-fund']);
    if (portable && existsSync(platformPackage)) rmSync(platformPackage, { recursive: true, force: true });
  };
  install('--save-exact', 'typescript@7.1.2');
  install('./main-runtime.tgz');
  assert.equal(run(process.execPath, ['-p', "require('typescript/package.json').version"]).trim(), '7.1.2');
  assert.equal(run(process.execPath, ['--input-type=module', '-e', "import { loadTypeScript } from './node_modules/targeted-mutation/src/typescript-compiler.mjs'; console.log(loadTypeScript().version)"]).trim(), '6.0.3');
  run(npm, ['install', './main-runtime.tgz', 'typescript@6.0.3', '--no-audit', '--no-fund', ...(portable ? ['--omit=optional'] : [])]);
  const installed = join(cwd, 'node_modules/targeted-mutation');
  assert.match(readFileSync(join(installed, 'NOTICE'), 'utf8'), /build\/typescript\/ and build\/typescript-syntax\//);
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  let platformManifest = null;
  if (!portable) {
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
    if (windows) env.PATH = join(process.env.SystemRoot!, 'System32');
    // Unload the addon before moving or removing its directory on Windows.
    const exports = JSON.parse(run(process.execPath, ['--eval',
      'console.log(JSON.stringify(Object.keys(require(process.argv[1]))))', join(platformPackage, 'tmt.node')], { env }));
    assert.ok(exports.includes('parse') && exports.includes('locations'));
    assert.ok(!exports.includes('syntax') && !exports.includes('standalone'));
    assert.equal(run(join(platformPackage, decision), [], { input: '[]', env }).trim(), '[]');
    const home = homedir();
    const repoRoot = resolve('.');
    const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pathVariants = (value: string) => {
      const slash = value.replaceAll('\\', '/');
      return slash === value ? [value] : [value, slash];
    };
    const patternFlags = windows ? 'gi' : 'g';
    // Lean's prebuilt runtime and LLVM C++/unwind libraries are compiled on GitHub Actions under <home>/.../lean4/lean4/ or lean-llvm/lean-llvm/.
    const leanUpstream = new RegExp(`(?:${pathVariants(home).map(escapeRegExp).join('|')})[\\\\/](?:actions-runner[\\\\/]_work|_work|work)[\\\\/](?:lean4[\\\\/]lean4|lean-llvm[\\\\/]lean-llvm)[\\\\/]`, patternFlags);
    const repoPattern = new RegExp(`(?:${pathVariants(repoRoot).map(escapeRegExp).join('|')})`, windows ? 'i' : '');
    const homeSnippet = new RegExp(`(?:${pathVariants(home).map(escapeRegExp).join('|')})[^\\0\\r\\n"']{0,120}`, patternFlags);
    for (const binary of ['tmt.node', decision]) {
      const text = readFileSync(join(platformPackage, binary)).toString('latin1');
      assert.equal(repoPattern.test(text), false, `${binary} records the build repository path`);
      const scrubbed = binary === decision ? text.replace(leanUpstream, '') : text;
      const leaks = [...scrubbed.matchAll(homeSnippet)].slice(0, 5).map(m => m[0]);
      assert.equal(leaks.length, 0, `${binary} records the build machine's home directory: ${leaks.join(', ')}`);
    }
    for (const file of ['LICENSE', 'NOTICE', 'lean/LICENSE', 'lean/LICENSES', 'lean/GPL-3.0.txt', 'lean/libuv-LICENSE.txt', 'lean/libuv-LICENSE-extra.txt']) assert.ok(readFileSync(join(platformPackage, file)).length, file);
    platformManifest = JSON.parse(readFileSync(join(platformPackage, 'package.json'), 'utf8'));
    assert.equal(manifest.optionalDependencies[platformManifest.name], version);
  }
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.bundleDependencies, undefined);
  const bundledCompiler = join(installed, 'build/typescript');
  const bundledVersion = () => JSON.parse(readFileSync(join(bundledCompiler, 'package.json'), 'utf8')).version;
  // Use a fresh module cache after each install, including when the version changes at the same path.
  const compilerVersion = (dir: string) => run(process.execPath, ['-p', "require('typescript/package.json').version"], { cwd: dir }).trim();
  assert.equal(bundledVersion(), '6.0.3');
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.license, 'Apache-2.0');
  assert.match(readFileSync(join(installed, 'LICENSE'), 'utf8'), /Apache License/);
  for (const absent of ['build/tmt.node', 'build/tmt-decide', 'build/tmt-decide.exe', 'evidence']) assert.equal(existsSync(join(installed, absent)), false, absent);
  const binSuffix = windows ? '.cmd' : '';
  for (const command of ['targeted-mutation', 'tmts']) {
    assert.equal(run(join('node_modules/.bin', `${command}${binSuffix}`), ['--version']).trim(), version);
  }
  assert.equal(existsSync(join(installed, 'build/typescript-cache')), false);
  const syntax = join(installed, 'build/typescript-syntax');
  assert.match(readFileSync(join(syntax, 'typescript-syntax.cjs'), 'utf8'), /Copyright \(c\) Microsoft Corporation/);
  assert.match(readFileSync(join(syntax, 'LICENSE.txt'), 'utf8'), /Apache License/);
  assert.ok(readFileSync(join(syntax, 'ThirdPartyNoticeText.txt')).length);
  const lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8'));
  // The lockfile also lists the other platforms' optional packages, which npm does not install here.
  const expectedInstalled = portable
    ? ['node_modules/targeted-mutation', 'node_modules/typescript']
    : [`node_modules/${platformName}`, 'node_modules/targeted-mutation', 'node_modules/typescript'];
  assert.equal(lock.packages['node_modules/targeted-mutation/node_modules/typescript'], undefined);
  assert.deepEqual(Object.keys(lock.packages).filter(path => path.startsWith('node_modules/') && existsSync(join(cwd, path))).sort(),
    expectedInstalled.sort());
  if (!portable) {
    const nativeDependency = lock.packages[`node_modules/${platformName}`];
    assert.equal(nativeDependency.optional, true);
    assert.equal(nativeDependency.version, version);
    assert.deepEqual(platformManifest.os, [process.platform]);
    assert.deepEqual(platformManifest.cpu, [process.arch]);
    if (process.platform === 'linux') assert.deepEqual(platformManifest.libc, ['glibc']);
  }
  mkdirSync(join(installed, 'node_modules/unrelated'), { recursive: true });
  const entry = join(installed, 'bin/tmt.mjs');
  assert.match(run(process.execPath, [entry, '--help']), /^Usage: targeted-mutation /);
  // Only the private parser is available before installing the test runners.
  assert.ok(existsSync(join(installed, 'build/smol-toml/index.cjs')));
  const configured = join(cwd, 'configured');
  mkdirSync(configured);
  writeFileSync(join(configured, 'tmt.toml'), '[ts]\nrunner = "node"\nfiles = ["gate.js"]\n');
  writeFileSync(join(configured, 'gate.js'), 'export const gate = n => n > 2;');
  const preview = JSON.parse(run(process.execPath, [entry, 'analyze', 'configured', '--list', '--format', 'json']));
  assert.equal(preview.runner, 'node');
  assert.equal(preview.extraction[0].file, 'gate.js');
  writeFileSync(join(cwd, 'broad.ts'), 'export const a = {}; export const b = a <number>().value < 2;');
  const hook = join(cwd, 'reject-full-parser.mjs');
  writeFileSync(hook, `import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  if (url.endsWith('/typescript/lib/typescript.js')) throw new Error('Full compiler loaded during extraction');
  return next(url, context);
} });\n`);
  const broad = JSON.parse(run(process.execPath, ['--import', pathToFileURL(hook).href, entry, 'extract', 'broad.ts']));
  assert.equal(broad.path, 'fallback');
  assert.equal(broad.fallback, 'typescript');
  if (!portable) assert.equal(broad.metrics.astNodes, 0);
  else assert.equal(broad.reason, 'native-unavailable');
  assert.deepEqual(broad.candidates.map((candidate: { operator: string }) => candidate.operator), ['<']);
  writeFileSync(join(cwd, 'module.ts'), 'import { limit } from "./settings"; export function ready(n: number): boolean { return n < limit; }');
  const module = JSON.parse(run(process.execPath, [entry, 'extract', 'module.ts']));
  assert.equal(module.path, portable ? 'fallback' : 'fast');
  if (portable) assert.equal(module.reason, 'native-unavailable');
  assert.deepEqual(module.candidates.map((candidate: { operator: string }) => candidate.operator), ['<']);
  const condition = 'for (let i = 0; i < values.length; i++) {}';
  writeFileSync(join(cwd, 'control.ts'), condition);
  const nativeControl = JSON.parse(run(process.execPath, [entry, 'extract', 'control.ts']));
  assert.equal(nativeControl.path, portable ? 'fallback' : 'fast');
  writeFileSync(join(cwd, 'ambient.ts'), 'declare const values: Array<number>;\n' + condition);
  const nativeScript = JSON.parse(run(process.execPath, [entry, 'extract', 'ambient.ts', '--mode', 'script']));
  assert.equal(nativeScript.path, portable ? 'fallback' : 'fast');
  assert.deepEqual(nativeScript.candidates.map((candidate: { operator: string }) => candidate.operator), ['<']);
  writeFileSync(join(cwd, 'compatibility.ts'), 'namespace Model { export type Value = number; }\n' + condition);
  const compatibilityControl = JSON.parse(run(process.execPath, [entry, 'extract', 'compatibility.ts', '--mode', 'script']));
  assert.equal(compatibilityControl.fallback, 'typescript');
  assert.deepEqual(nativeControl.candidates.map((candidate: { operator: string }) => candidate.operator), ['<']);
  assert.deepEqual(compatibilityControl.candidates.map((candidate: { operator: string }) => candidate.operator), ['<']);
  writeFileSync(join(cwd, 'fixture/src/strict.ts'), 'export const positive = (count: number) => count > 0;');
  writeFileSync(join(cwd, 'fixture/test/strict.test.ts'), "import { expect, it } from 'vitest'; import { positive } from '../src/strict'; it('checks two', () => expect(positive(2)).toBe(true));");
  cpSync(resolve('fixtures/witnesses'), join(cwd, 'witnesses'), { recursive: true });
  const profiles: Record<string, string[]> = {
    Targeted: ['fixture', 'src/eligibility.ts', '--test', 'test/eligibility.test.ts', '--spec', 'spec.json', '--deterministic', '--audit'],
    Full: ['fixture', 'src/eligibility.ts', '--mutators', 'full', '--test', 'test/eligibility.test.ts'],
    Witnesses: ['witnesses', 'src/queries.ts', '--witnesses', '--test', 'test/queries.test.ts', '--lines', 'src/queries.ts:5-5'],
  };
  // npm 10's #loadPeerSet crashes on vitest@4.1.x optional @vitejs/devtools-vitest peer cycles unless peer auto-install is skipped here.
  install('vitest@4.1.12', '--legacy-peer-deps');
  // Built-in targeted and full profiles need no external instrumenter package.
  assert.equal(existsSync(join(cwd, 'node_modules/@stryker-mutator')), false);
  const builtIn = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', 'fixture', 'src/eligibility.ts', '--mutators', 'full', '--test', 'test/eligibility.test.ts']));
  assert.deepEqual([builtIn.evaluation, builtIn.operatorExecution], ['evaluated', 'session']);
  assert.ok(builtIn.mutants.some((mutant: { mutatorName?: string; status: string }) => mutant.mutatorName === 'ArrowFunction' && mutant.status === 'killed'));
  assert.ok(builtIn.mutants.some((mutant: { mutatorName?: string; replacement?: string; status: string }) => mutant.mutatorName === 'EqualityOperator' && mutant.replacement === 'age < 18' && mutant.status === 'killed'));
  assert.ok(builtIn.mutants.some((mutant: { rule?: string; status: string }) => mutant.rule === 'comparison-boundary/v1' && mutant.status === 'survived'));
  // The default targeted profile runs from the installed files too, with --suggest-assertions.
  const targeted = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', 'fixture', 'src/eligibility.ts', '--suggest-assertions',
    '--test', 'test/eligibility.test.ts']));
  assert.deepEqual([targeted.evaluation, targeted.operatorExecution, targeted.mutators], ['evaluated', 'session', 'targeted']);
  assert.ok(targeted.mutants.some((mutant: { rule?: string; status: string }) => mutant.rule === 'comparison-boundary/v1' && mutant.status === 'survived'));
  const vitest = join(cwd, 'node_modules/vitest');
  const hiddenVitest = join(cwd, 'hidden-vitest');
  const hiddenPlatform = join(cwd, 'hidden-platform');
  const activeCombinations = portable ? combinations.filter(([, , nativeState]) => nativeState === 'Absent') : combinations;
  for (const [profile, runner, nativeState] of activeCombinations) {
    if (runner === 'Missing') renameSync(vitest, hiddenVitest);
    if (!portable && nativeState === 'Absent') renameSync(platformPackage, hiddenPlatform);
    const localModules = join(cwd, profiles[profile][0], 'node_modules');
    if (runner === 'HoistedWithLocalModules') mkdirSync(localModules);
    const result = spawnSync(process.execPath, [entry, 'analyze', ...profiles[profile]],
      { cwd, encoding: 'utf8', timeout: 240_000 });
    if (runner === 'HoistedWithLocalModules') rmSync(localModules, { recursive: true });
    if (!portable && nativeState === 'Absent') renameSync(hiddenPlatform, platformPackage);
    if (runner === 'Missing') renameSync(hiddenVitest, vitest);
    if (runner === 'Missing') {
      assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr);
      assert.match(result.stderr, /Install Vitest/);
      continue;
    }
    // Every profile leaves a gap in its fixture, which fails the run unless --no-fail-on-gaps is given.
    assert.equal(result.status, 2, result.error?.message ?? result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.evaluation, 'evaluated');
    if (profile === 'Targeted') {
      assert.equal(report.extraction[0].path, nativeState === 'Present' ? 'fast' : 'fallback');
      assert.equal(report.mutants[0].status, 'survived');
      assert.equal(report.mutants[0].audit.status, 'agreed');
      assert.equal(report.mutants[0].evidence, nativeState === 'Present' ? 'predicted' : 'reexecuted');
    } else if (profile === 'Witnesses') {
      assert.ok(report.diagnostics.some((gap: { rule?: string; verification?: { status: string } }) => gap.rule === 'first-to-last-index/v1' && gap.verification?.status === 'confirmed'));
    } else {
      assert.ok(report.mutants.some((mutant: { mutatorName?: string; status: string }) => mutant.mutatorName === 'ArrowFunction' && mutant.status === 'killed'));
    }
  }
  const ordered = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', 'witnesses', 'src/text-order.ts',
    '--witnesses', '--test', 'test/text-order.test.ts', '--spec', 'order-spec.json']));
  assert.ok(ordered.diagnostics.some((gap: { rule?: string; verification?: { status: string } }) => gap.rule === 'substitute-sort-key/v1' && gap.verification?.status === 'confirmed'));
  const discovered = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', 'witnesses', 'src/contracts.ts',
    '--witnesses', '--test', 'test/contracts.test.ts']));
  assert.ok(discovered.diagnostics.some((gap: { rule?: string; verification?: { status: string } }) => gap.rule === 'paired-source/v1' && gap.verification?.status === 'confirmed'));
  assert.ok(discovered.diagnostics.some((gap: { borrowedFrom?: { method: string }; verification?: { status: string } }) => gap.borrowedFrom?.method === 'get' && gap.verification?.status === 'confirmed'));
  if (!portable) {
    const wrongArch = process.arch === 'arm64' ? 'x64' : 'arm64';
    const mismatch = mkdtempSync(join(cwd, 'mismatch-'));
    writeFileSync(join(mismatch, 'package.json'), JSON.stringify({
      name: 'tmt-platform-mismatch', version: '1.0.0', os: platformManifest.os, cpu: [wrongArch],
    }));
    const filename = run(npm, ['pack', '--ignore-scripts', '--silent'], { cwd: mismatch }).trim();
    const denied = invoke(npm, ['install', `file:${relative(cwd, join(mismatch, filename))}`, '--no-audit', '--no-fund']);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /EBADPLATFORM/);
    // Without a platform package both extraction and analysis fall back seamlessly to TypeScript.
    renameSync(platformPackage, hiddenPlatform);
    try {
      const portableExtract = JSON.parse(run(process.execPath, [entry, 'extract', 'module.ts']));
      assert.equal(portableExtract.path, 'fallback');
      assert.equal(portableExtract.reason, 'native-unavailable');
      assert.deepEqual(portableExtract.candidates.map((candidate: { operator: string }) => candidate.operator), ['<']);
      const portableAnalyze = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', ...profiles.Targeted]));
      assert.equal(portableAnalyze.evaluation, 'evaluated');
      assert.equal(portableAnalyze.extraction[0].path, 'fallback');
    } finally {
      renameSync(hiddenPlatform, platformPackage);
    }
  }
  // Also exercise the unbundled checkout path with the oldest supported compiler and no matching projection.
  const withoutBundle = (check: () => void) => {
    const hidden = join(cwd, 'hidden-compiler');
    renameSync(bundledCompiler, hidden);
    try {
      check();
    } finally {
      renameSync(hidden, bundledCompiler);
    }
  };
  install('typescript@5.9.3');
  assert.equal(compilerVersion(cwd), '5.9.3');
  assert.equal(bundledVersion(), '6.0.3');
  withoutBundle(() => {
    const older = JSON.parse(run(process.execPath, [entry, 'extract', 'broad.ts']));
    assert.equal(older.fallback, 'typescript');
    assert.deepEqual(older.candidates.map((candidate: { operator: string }) => candidate.operator), ['<']);
    const olderAnalysis = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', ...profiles.Targeted]));
    assert.equal(olderAnalysis.mutants[0].evidence, portable ? 'reexecuted' : 'predicted');
    assert.equal(olderAnalysis.mutants[0].audit.status, 'agreed');
  });
  // Verify the packed runtime also works end-to-end with Vitest 5.
  install('vitest@5.1.2');
  const vitest5BuiltIn = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', 'fixture', 'src/eligibility.ts', '--mutators', 'full', '--test', 'test/eligibility.test.ts']));
  assert.deepEqual([vitest5BuiltIn.evaluation, vitest5BuiltIn.operatorExecution], ['evaluated', 'session']);
  const vitest5Targeted = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', 'fixture', 'src/eligibility.ts', '--suggest-assertions', '--test', 'test/eligibility.test.ts']));
  assert.deepEqual([vitest5Targeted.evaluation, vitest5Targeted.operatorExecution, vitest5Targeted.mutators], ['evaluated', 'session', 'targeted']);
  const vitest5Audit = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', ...profiles.Targeted]));
  assert.equal(vitest5Audit.mutants[0].evidence, portable ? 'reexecuted' : 'predicted');
  assert.equal(vitest5Audit.mutants[0].audit.status, 'agreed');

  // Real TypeScript 7 consumers keep their own tsc, including when every ordinary TypeScript dependency is overridden.
  const tsc = (...args: string[]) => run(join('node_modules/.bin', `tsc${binSuffix}`), args).trim();
  const typed = join(cwd, 'typed');
  mkdirSync(join(typed, 'src'), { recursive: true });
  writeFileSync(join(typed, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(typed, 'src/target.ts'), "export function pick(x: string | null) { return x === null ? 'empty' : x; }\n");
  const setOptions = (compilerOptions: Record<string, unknown>) => writeFileSync(join(typed, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true, ...compilerOptions } }));
  setOptions({ strict: true, target: 'esnext', module: 'nodenext' });
  const nullishEdits = (...flags: string[]) => {
    const report = JSON.parse(run(process.execPath, [entry, 'analyze', 'typed', 'src/target.ts', '--list', '--format', 'json', ...flags]));
    return report.mutants.filter((mutant: { rule?: string }) => mutant.rule === 'nullish-equality/v1').length;
  };
  const dependency = join(cwd, 'node_modules/uses-ts');
  mkdirSync(join(cwd, 'uses-ts'));
  writeFileSync(join(cwd, 'uses-ts/package.json'),
    JSON.stringify({ name: 'uses-ts', version: '1.0.0', dependencies: { typescript: '6.0.3' } }));
  run(npm, ['pack', './uses-ts', '--silent']);
  const checkVersions = (version: string, other: string) => {
    assert.equal(compilerVersion(cwd), version);
    assert.equal(tsc('--version'), `Version ${version}`);
    assert.equal(bundledVersion(), '6.0.3');
    assert.equal(compilerVersion(dependency), other);
    assert.deepEqual([nullishEdits(), nullishEdits('--no-type-check')], [0, 1]);
  };
  install('--save-exact', 'typescript@7.0.2', './uses-ts-1.0.0.tgz');
  checkVersions('7.0.2', '6.0.3');
  const manifestPath = join(cwd, 'package.json');
  const withOverrides = (overrides: Record<string, unknown>) => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, overrides: { ...project.overrides, ...overrides } }));
    install();
  };
  withOverrides({ typescript: '$typescript' });
  checkVersions('7.0.2', '7.0.2');
  // A damaged or unbundled installation must still explain an incompatible compiler.
  withoutBundle(() => {
    const forced = invoke(process.execPath, [entry, 'analyze', 'typed', 'src/target.ts', '--list', '--format', 'json']);
    assert.equal(forced.status, 1, forced.stdout + forced.stderr);
    assert.match(forced.stderr, /needs the JavaScript API of TypeScript 5\.9 or 6, but its `typescript` dependency resolved to typescript@7\.0\.2 at /);
    assert.ok(forced.stderr.includes(`at ${realpathSync(join(cwd, 'node_modules/typescript'))}, which does not provide that API.`), forced.stderr);
    assert.match(forced.stderr, /Reinstall the npm package to restore the bundled TypeScript 6 compiler\./);
    assert.doesNotMatch(forced.stderr, /override/);
  });
  // Existing projects can retain the exemption from previous releases.
  withOverrides({ typescript: '$typescript', 'targeted-mutation': { typescript: '^6.0.3' } });
  checkVersions('7.0.2', '7.0.2');

  // Install the CLI after TypeScript, as an existing project would. Adding a renamed dependency can otherwise replace .bin/tsc.
  run(npm, ['uninstall', 'targeted-mutation', '--no-audit', '--no-fund']);
  withOverrides({});
  install('--save-exact', 'typescript@7.1.2');
  assert.equal(tsc('--version'), 'Version 7.1.2');
  install('./main-runtime.tgz');
  setOptions({ target: 'es2026', module: 'esnext', lib: ['esnext'] });
  checkVersions('7.1.2', '6.0.3');
  withOverrides({ typescript: '$typescript' });
  checkVersions('7.1.2', '7.1.2');
  writeFileSync(join(typed, 'src/source.ts'), [
    'import source wasm from "./lib.wasm";',
    'export { wasm };',
    'export const load = () => import.source("./lib.wasm");',
    'export const ready = (n: number) => n >= 18;',
    'export const empty = (text: string | null) => text === null;',
  ].join('\n'));
  writeFileSync(join(typed, 'src/formats.d.ts'), [
    'declare module "*.txt" with { type: "text"\n mode: "raw"; } { const text: string; export default text; }',
    'declare module "wrapper" { import source wasm from "pkg"; export { wasm }; }',
  ].join('\n'));
  tsc('-p', 'typed');
  const listed = JSON.parse(run(process.execPath, [entry, 'analyze', 'typed', 'src/source.ts', '--list', '--format', 'json']));
  assert.ok(listed.mutants.some((m: { rule?: string }) => m.rule === 'comparison-boundary/v1'));
  assert.ok(listed.mutants.every((m: { rule?: string }) => m.rule !== 'nullish-equality/v1'));
  const format = JSON.parse(run(process.execPath, [entry, 'extract', 'typed/src/formats.d.ts', '--mode', 'script']));
  assert.notEqual(format.path, 'diagnostic');
  writeFileSync(join(typed, 'target.test.mjs'), [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { pick } from './src/target.ts';",
    "test('pick', () => { assert.equal(pick(null), 'empty'); assert.equal(pick('ok'), 'ok'); });",
  ].join('\n'));
  const trial = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', 'typed', 'src/target.ts', '--runner', 'node', '--test', 'target.test.mjs']));
  assert.equal(trial.evaluation, 'evaluated');
  assert.ok(trial.mutants.some((m: { rule?: string; status: string }) => m.rule === 'equality-constant/v1' && m.status === 'killed'));
  assert.ok(trial.mutants.every((m: { rule?: string }) => m.rule !== 'nullish-equality/v1'));

  // Node 24.5 enabled unflagged WebAssembly source imports. Older runtimes still check the syntax and mutation list above.
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > 24 || (major === 24 && minor >= 5)) {
    writeFileSync(join(typed, 'src/lib.wasm'), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
    writeFileSync(join(typed, 'source.test.mjs'), [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { wasm, load, ready, empty } from './src/source.ts';",
      "test('source imports', async () => {",
      '  assert.ok(wasm instanceof WebAssembly.Module);',
      '  assert.ok((await load()) instanceof WebAssembly.Module);',
      '  assert.equal(ready(18), true);',
      '  assert.equal(ready(17), false);',
      '  assert.equal(empty(null), true);',
      "  assert.equal(empty('ok'), false);",
      '});',
    ].join('\n'));
    const imports = JSON.parse(run(process.execPath, [entry, 'analyze', '--no-fail-on-gaps', 'typed', 'src/source.ts', '--runner', 'node', '--test', 'source.test.mjs']));
    assert.equal(imports.evaluation, 'evaluated');
    assert.ok(imports.mutants.some((m: { rule?: string; status: string }) => m.rule === 'comparison-boundary/v1' && m.status === 'killed'));
  }

  console.log(portable
    ? 'Installed portable runtime used the TypeScript fallback and Vitest runner'
    : 'Installed runtime used the native extractor, compiled Lean decision and Vitest audit');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
