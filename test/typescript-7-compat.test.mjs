import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = resolve(ROOT, 'bin/tmt.mjs');

// TypeScript 7 publishes `typescript` with the same entry points as 7.0.2: the package root exports only the version, and
// the compiler API lives under `typescript/unstable/*`. A package manager override can hand this package to the tool.
function withTypeScript7(run) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-typescript-7-')));
  try {
    const fake = join(scratch, 'node_modules/typescript');
    mkdirSync(join(fake, 'lib'), { recursive: true });
    writeFileSync(join(fake, 'package.json'), JSON.stringify({
      name: 'typescript', version: '7.0.2',
      exports: { '.': './lib/version.cjs', './package.json': './package.json', './unstable/sync': './lib/version.cjs' },
    }));
    writeFileSync(join(fake, 'lib/version.cjs'), "exports.version = '7.0.2';\n");
    // Resolve the tool's own `typescript` requests to the TypeScript 7 package, as an override would.
    const hook = join(scratch, 'typescript-7.cjs');
    writeFileSync(hook, `const Module = require('node:module');
// Resolving from a module in the scratch directory follows the package's \`exports\`, as a real installation would.
const scratchParent = new Module(${JSON.stringify(join(scratch, 'index.js'))});
scratchParent.filename = scratchParent.id;
scratchParent.paths = Module._nodeModulePaths(${JSON.stringify(scratch)});
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  const typescript = request === 'typescript' || request.startsWith('typescript/');
  return resolveFilename.call(this, request, typescript ? scratchParent : parent, ...rest);
};
`);
    const project = join(scratch, 'project');
    mkdirSync(join(project, 'src'), { recursive: true });
    mkdirSync(join(project, 'test'), { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'ts7-project', type: 'module' }));
    writeFileSync(join(project, 'src/limit.mjs'), 'export const within = (n, max) => n ?? 0 <= max;\n');
    writeFileSync(join(project, 'test/limit.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { within } from '../src/limit.mjs';\n" +
      "test('within', () => assert.equal(within(1, 2), 1));\n");
    return run({ hook, fake, project });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function assertExplains(stderr, fake) {
  assert.match(stderr, /needs the JavaScript API of TypeScript 5\.9 or 6/);
  assert.ok(stderr.includes(`resolved to typescript@7.0.2 at ${fake}, which does not provide that API.`), stderr);
  assert.match(stderr, /Your project can keep TypeScript 7: targeted-mutation installs its own TypeScript 6 unless an override replaces it\./);
  assert.match(stderr, /Exempt targeted-mutation from any override of `typescript` \(see "TypeScript 7" in the README\)\./);
  assert.doesNotMatch(stderr, /TypeError|is not a function|\n\s+at /);
}

test('loading TypeScript 7 in place of the compiler API explains the override instead of failing on a missing function', () => {
  withTypeScript7(({ hook, fake }) => {
    for (const call of ['loadTypeScript()', 'withTypeScriptSyntax(ts => ts.createSourceFile)']) {
      const script = `import(${JSON.stringify(pathToFileURL(resolve(ROOT, 'src/typescript-compiler.mjs')).href)}).then(m => {
  try { m.${call}; console.log('loaded'); } catch (error) { console.error(error.message); process.exitCode = 3; }
});`;
      const run = spawnSync(process.execPath, ['--require', hook, '--eval', script], { encoding: 'utf8' });
      assert.equal(run.status, 3, call + '\n' + run.stdout + run.stderr);
      assertExplains(run.stderr, fake);
    }
  });
});

test('the CLI reports TypeScript 7 in place of the compiler API with exit status 1 and the explanation', () => {
  withTypeScript7(({ hook, fake, project }) => {
    const run = spawnSync(process.execPath, ['--require', hook, BIN, 'analyze', project, 'src/limit.mjs', '--runner', 'node', '--format', 'json'], {
      cwd: project, encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assertExplains(run.stderr, fake);
  });
});
