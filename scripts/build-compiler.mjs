import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { coldSource, simdSource } from './native-simd-source.mjs';

const { values } = parseArgs({ options: {
  'scalar-scans': { type: 'boolean' },
  'audit-v8': { type: 'boolean' },
} });

// The compiler addons are development tools that no package ships, and their build uses a Unix toolchain.
// Without them the compiler takes its TypeScript routes, so pretest goes on.
if (process.platform === 'win32') {
  console.warn('Skipping build-compiler: the compiler addon is not built on Windows');
  process.exit(0);
}

const root = fileURLToPath(new URL('..', import.meta.url));
const isAudit = Boolean(values['audit-v8']);
const output = resolve(root, isAudit ? 'build/compiler-v8-audit' : 'build');
const auditFlags = isAudit ? ['-DTMT_AUDIT_V8'] : [];
const headers = [
  process.env.TMT_NODE_INCLUDE,
  resolve(dirname(process.execPath), '../include/node'),
  '/opt/homebrew/include/node',
  '/usr/local/include/node',
  '/usr/include/node',
].find(path => path && existsSync(resolve(path, 'node_api.h')));
if (!headers) throw new Error('Set TMT_NODE_INCLUDE to the directory containing node_api.h');

const macOS = process.platform === 'darwin';
const compiler = process.env.CC ?? (macOS ? '/usr/bin/clang' : 'cc');
const cpp = process.env.CXX ?? (macOS ? '/usr/bin/clang++' : 'c++');
const shared = macOS ? ['-bundle', '-undefined', 'dynamic_lookup', '-Wl,-dead_strip'] : ['-shared'];

function runAsync(cmd, args) {
  return new Promise((resolveRun, rejectRun) => {
    const stderrChunks = [];
    const child = spawn(cmd, args, { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', chunk => stderrChunks.push(chunk));
    child.on('error', rejectRun);
    child.on('close', (status, signal) => {
      resolveRun({
        status: status ?? (signal ? 1 : 0),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(resolve(output, '.compiler-'));
try {
  const validator = resolve(scratch, 'validate-js.o');
  const validatorOpt = isAudit ? '-O1' : '-O3';
  const validatorSources = ['-std=c++20', validatorOpt, '-fPIC', '-fvisibility=hidden',
    ...auditFlags, '-isystem', headers, 'native/compiler/validate-js.cc'];
  const checked = spawnSync(cpp, [...validatorSources, '-c', '-o', validator], { cwd: root, encoding: 'utf8' });
  if (isAudit && checked.status !== 0) throw new Error(checked.stderr || checked.error?.message);
  const moduleFlags = checked.status === 0 ? ['-DTMT_V8_VALIDATOR', ...auditFlags, validator] : [];
  // Audit worker only loads compiler-module.node and compiler-js.node; skip unused direct compiler.node and LTO there.
  const targets = isAudit
    ? [['compiler-module.node', moduleFlags, 'native/compiler/generated']]
    : [
        ['compiler.node', ['-DTMT_DIRECT'], 'native/compiler/generated/direct'],
        ['compiler-module.node', moduleFlags, 'native/compiler/generated'],
      ];
  const binaries = targets.map(([name]) => name);
  const javascript = 'compiler-js.node';
  const pendingJobs = [];
  if (checked.status === 0) {
    binaries.push(javascript);
    pendingJobs.push((async () => {
      const built = await runAsync(cpp, [...validatorSources, ...shared, '-DTMT_JAVASCRIPT_ADDON',
        '-o', resolve(scratch, javascript)]);
      if (built.status !== 0) throw new Error(built.stderr);
    })());
  }
  // The extracted parser is hundreds of small functions that pass their state by value. The default
  // inlining limits leave most of them as calls, which costs 20 to 30 percent of a pass.
  const clang = !isAudit && /clang/i.test(spawnSync(compiler, ['--version'], { encoding: 'utf8' }).stdout ?? '');
  const inlining = isAudit ? [] : clang ? (macOS ? ['-mllvm', '-inline-threshold=2000', '-Wl,-mllvm,-inline-threshold=2000'] : []) :
    ['--param=inline-unit-growth=1000', '--param=max-inline-insns-single=6000', '--param=max-inline-insns-auto=600',
      '--param=large-function-growth=2000', '--param=large-unit-insns=400000', '--param=large-function-insns=20000'];
  const optFlag = isAudit ? '-O1' : '-O3';
  const common = ['-std=c11', optFlag, ...inlining, '-fPIC', '-fvisibility=hidden', '-Wall', '-Wextra', '-Werror',
    '-Wno-parentheses', '-I', headers, '-I', 'native/runtime',
    ...(values['scalar-scans'] ? ['-DTMT_SCALAR_SCANS'] : []),
    ...shared,
    'native/compiler/addon.c', 'native/compiler/lowering.c'];
  for (const [name, flags, source] of targets) {
    pendingJobs.push((async () => {
      const workDir = resolve(scratch, `${name}.work`);
      mkdirSync(workDir, { recursive: true });
      const input = simdSource(root, coldSource(root, source + '/Custard.c', workDir), workDir, values['scalar-scans']);
      const args = [...common, ...flags, '-I', source, input, '-o', resolve(scratch, name)];
      if (isAudit) {
        const result = await runAsync(compiler, args);
        if (result.status !== 0) throw new Error(result.stderr);
        return;
      }
      const built = await runAsync(compiler, ['-flto', ...args]);
      const result = built.status === 0 ? built : await runAsync(compiler, args);
      if (result.status !== 0) throw new Error(result.stderr || built.stderr);
    })());
  }
  const settled = await Promise.allSettled(pendingJobs);
  const failed = settled.find(entry => entry.status === 'rejected');
  if (failed) throw failed.reason;
  for (const name of binaries) renameSync(resolve(scratch, name), resolve(output, name));
  if (checked.status !== 0) rmSync(resolve(output, javascript), { force: true });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
