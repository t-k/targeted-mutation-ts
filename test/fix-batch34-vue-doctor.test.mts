import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { diagnoseProject, shellArgument } from '../src/doctor.mjs';

function fixture(t: TestContext) {
  const root = fs.realpathSync(mkdtempSync(join(tmpdir(), 'vue-doctor-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'age.ts'), 'export const adult = (age: number) => age >= 18');
  return root;
}

const web = "{test:{name:'e2e-browser',browser:{enabled:true}}}";
const e2e = "{test:{name:'e2e'}}";

test('Vue projects prefer unit suites, respect explicit filters and quote names', t => {
  const root = fixture(t);
  const config = join(root, 'vitest.config.ts');
  writeFileSync(config, "const unit = defineProject({test:{name:'unit'}}); export default defineConfig({test:{projects:[" + e2e + ",unit,{test:{name:'unit-jsdom'}}, " + web + ']}})');
  const report = diagnoseProject(root);
  assert.match(report.recommended.command, /--project unit\b/);
  assert.match(report.warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /--project unit .*available: e2e, unit, unit-jsdom\)/);
  assert.match(diagnoseProject(root, [], { project: ['e2e-browser'] }).recommended.command, /--project e2e-browser/);
  writeFileSync(config, 'export default {test:{projects:[' + web + ']}}');
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--project/);
  writeFileSync(config, 'export default {test:{projects:[' + web + ',' + e2e + ']}}');
  assert.match(diagnoseProject(root).recommended.command, /--project e2e\b/);
});

test('seeded project selection across inline, constant and referenced configurations', t => {
  const root = fixture(t);
  let seed = 34;
  const random = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  // PICT rows for form, mixed suites, explicit selection and test filters.
  const rows = ['inline yes no no', 'file yes no yes', 'constant yes yes yes', 'file no yes no', 'constant no no no', 'inline no yes yes', 'file yes no no'];
  for (let i = 0; i < 108; i++) {
    const [form, mixed, explicit, filtered] = rows[i % rows.length].split(' ');
    const name = 'unit' + ["\n", "\x1b[31m", "' ", '$()'][random() >>> 30] + random();
    const unit = JSON.stringify({ test: { name, browser: { enabled: false } } });
    writeFileSync(join(root, 'suite.config.ts'), 'export default ' + unit);
    const entry = form === 'file' ? "'./suite.config.ts'" : form === 'constant' ? 'unit' : unit;
    const entries = mixed === 'yes' ? [web, entry, e2e] : [web];
    if (random() >>> 31) entries.reverse();
    writeFileSync(join(root, 'vitest.config.ts'), 'const unit=' + unit + '; const projects=[' + entries.join(',') + ']; export default {test:{projects}}');
    const report = diagnoseProject(root, [], { project: explicit === 'yes' ? ['e2e-browser'] : [], test: filtered === 'yes' ? ['age.test.ts'] : [] });
    const suggestion = report.warnings.find(w => w.code === 'vitest-browser')!.suggestion!;
    const expected = explicit === 'yes' ? 'e2e-browser' : filtered === 'no' && mixed === 'yes' ? shellArgument(name) : undefined;
    const command = report.recommended.command;
    assert.doesNotMatch(command + suggestion, /[\n\x1b]/);
    assert.equal(command.split('--project ').length, expected ? 2 : 1);
    if (expected) assert.ok(command.includes('--project ' + expected), command);
    assert.equal(suggestion.includes('--project ' + shellArgument(name)), explicit === 'no' && mixed === 'yes');
  }
});

test('unknown runner searches at most five parents including the repository root', t => {
  const root = fixture(t);
  mkdirSync(join(root, '.git'));
  for (const config of ['vitest.config.ts', 'playwright.config.mjs', 'e2e.config.ts']) {
    const file = join(root, config);
    writeFileSync(file, 'export default {}');
    for (let depth = 1; depth <= 6; depth++) {
      const child = join(root, 'pkg/'.repeat(depth));
      mkdirSync(child, { recursive: true });
      const hint = () => diagnoseProject(child).warnings.find(w => w.code === 'runner-unknown')!.suggestion!;
      assert.doesNotMatch(hint(), /monorepo root|--config/);
      const marker = join(root, depth % 2 ? 'package.json' : 'pnpm-workspace.yaml');
      writeFileSync(marker, '{"workspaces":["pkg"]}');
      if (depth <= 5) {
        assert.doesNotMatch(hint(), /--config/);
        assert.ok(hint().includes('doctor ' + '../'.repeat(depth).slice(0, -1) + ' ' + 'pkg/'.repeat(depth).slice(0, -1)), hint());
        assert.ok(hint().includes(config));
      } else assert.doesNotMatch(hint(), /monorepo root|--config/);
      const boundary = join(root, 'pkg/.git');
      writeFileSync(boundary, 'gitdir: elsewhere');
      assert.doesNotMatch(hint(), /monorepo root|--config/);
      rmSync(boundary);
      rmSync(marker);
    }
    rmSync(file);
  }
});

test('audit and Playwright accept explicit serial execution and reject parallelism', t => {
  const root = fixture(t);
  for (const flags of [['--audit'], ['--runner', 'playwright']]) {
    for (const n of [1, 2]) {
      const result = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'age.ts', '--list', ...flags, '--concurrency', String(n)], { encoding: 'utf8' });
      assert.equal(result.status, n === 1 ? 0 : 1, result.stderr);
      if (n === 2) assert.match(result.stderr, /--concurrency/);
    }
  }
});

test('ignore dynamic projects, inherited browser settings, nonliteral names and unsafe selectors', t => {
  const parent = fixture(t);
  const root = join(parent, 'app');
  mkdirSync(root);
  writeFileSync(join(parent, 'outside.ts'), "export default {test:{name:'outside'}}");
  mkdirSync(join(root, 'linked'));
  symlinkSync(join(parent, 'outside.ts'), join(root, 'linked/vitest.config.ts'));
  const config = join(root, 'vitest.config.ts');
  const run = (projects: string) => {
    writeFileSync(config, 'const active=true; export default {test:{browser:{enabled:true}, projects:' + projects + '}}');
    return diagnoseProject(root);
  };
  for (const projects of ['dynamic()', '[' + e2e + ']', '[' + web + ",{test:{name:'!api'}},{test:{name:'*'}},{test:{name:''}},{test:{name:dynamic}},{test:{}}, {test:{name:'unknown',browser:dynamic}},{extends:true,test:{name:'inherited'}},'../outside.ts','./missing.ts','linked','.']"]) {
    const report = run(projects);
    assert.doesNotMatch(report.recommended.command, /--project/);
    assert.match(report.warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /Point --config/);
  }
  const report = run("[" + web + "," + e2e + ",{test:{name:'end-to-end'}}]");
  assert.match(report.recommended.command, /--project e2e\b/);
  const custom = 'vitest.custom.ts';
  writeFileSync(join(root, custom), "const active=true; export default {test:{projects:[{test:{name:'web',browser:{enabled:active}}},{test:{name:'unit-custom'}}]}}");
  const selected = diagnoseProject(root, [], { config: custom });
  assert.match(selected.recommended.command, /--project unit-custom/);
  assert.match(selected.warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /--project unit-custom/);
  assert.doesNotMatch(diagnoseProject(root, [], { runner: 'playwright', config: custom }).recommended.command, /--project/);
});

test('workspace requires a real config with the exact basename', t => {
  const root = fixture(t);
  const child = join(root, 'child');
  mkdirSync(child);
  writeFileSync(join(root, 'pnpm-workspace.yaml'), '');
  mkdirSync(join(root, 'vitest.config.ts'));
  for (const name of ['oldvitest.config.ts', 'vitest.config.ts.bak']) writeFileSync(join(root, name), '');
  const hint = () => diagnoseProject(child).warnings.find(w => w.code === 'runner-unknown')!.suggestion!;
  assert.match(hint(), /Pass --runner/);
  for (const name of ['playwright.config.ts', 'e2e.config.ts']) writeFileSync(join(root, name), '');
  writeFileSync(join(root, 'vitest.config.mjs'), '');
  assert.match(hint(), /monorepo root \.\. .*e2e\.config\.ts.*doctor \.\. child/);
  rmSync(join(root, 'pnpm-workspace.yaml'));
  mkdirSync(join(root, 'pnpm-workspace.yaml'));
  assert.match(hint(), /Pass --runner/);
});

test('project files and directories resolve constants and can override inherited browser mode', t => {
  const root = fixture(t);
  mkdirSync(join(root, 'pkg'));
  writeFileSync(join(root, 'pkg/vitest.config.ts'), "const name='suite'; export default defineProject({test:{name}})");
  writeFileSync(join(root, 'unit.config.ts'), "const off=false; export default {extends:true,test:{name:'unit',browser:{enabled:off}}}");
  writeFileSync(join(root, 'vitest.config.ts'), "export default {test:{browser:{enabled:true},projects:[" + web + ",'./unit.config.ts','pkg',{test:{name:'unit*'}},{test:{...unknown,name:'spread'}}]}}");
  const report = diagnoseProject(root);
  assert.match(report.recommended.command, /--project unit\b/);
  assert.match(report.warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /available: unit, suite\)/);
  writeFileSync(join(root, 'vitest.config.ts'), "export default {test:{projects:[" + web + ",{extends:true,test:{...unknown,name:'spread'}}, " + e2e + "]}}");
  assert.match(diagnoseProject(root).recommended.command, /--project e2e\b/);
});

test('only the initial unfiltered recommendation selects a project automatically', t => {
  const root = fixture(t);
  const git = (args: string[], input?: string) => {
    const result = spawnSync('git', args, { cwd: root, input, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git(['init', '-b', 'main']);
  git(['fast-import', '--quiet'], 'commit refs/heads/main\ncommitter Test <test@example.com> 1234567890 +0000\ndata 4\ninit\n');
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ',' + e2e + ']}}');
  const report = diagnoseProject(root);
  assert.match(report.recommended.command, /--project e2e\b/);
  assert.match(report.next!.command, /--since HEAD/);
  assert.doesNotMatch(report.next!.command, /--project/);
  assert.match(diagnoseProject(root, [], { project: ['e2e-browser'] }).next!.command, /--project e2e-browser/);
  for (const options of [{ test: ['a.ts'] }, { testArguments: ['a.ts'] }, { test: ['a.ts'], testArguments: [] }]) {
    const filtered = diagnoseProject(root, [], options);
    assert.doesNotMatch(filtered.recommended.command, /--project/);
    assert.match(filtered.warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /--project e2e /);
  }
  for (let i = 0; i <= 100; i++) writeFileSync(join(root, i + '.test.js'), '');
  assert.match(diagnoseProject(root, [], { runner: 'node' }).next!.command, /--test 0\.test\.js/);
});

test('resolve inherited constants in their defining file and reject uncertain selectors', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'child.config.ts'), "const isBrowser=false; export default {extends:true,test:{name:'inherited'}}");
  writeFileSync(join(root, 'vitest.config.ts'), String.raw`const isBrowser=true; export default {test:{browser:{enabled:isBrowser},projects:[
    './child.config.ts',{extends:'./vitest.browser.config.ts',test:{name:'file'}},
    {extends:dynamic(),test:{name:'dynamic'}},{test:{name:'bad\0name'}},
    {extends:false,test:{name:'unit'}},{extends:'./other',test:{name:'override',browser:{enabled:false}}}
  ]}}`);
  const report = diagnoseProject(root);
  assert.match(report.recommended.command, /--project unit\b/);
  assert.match(report.warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /available: unit, override\)/);
});

test('resolve literal and glob references from workspace root within the root', t => {
  const parent = fixture(t);
  const root = join(parent, 'app');
  const dir = join(root, 'packages');
  mkdirSync(join(root, 'configs'), { recursive: true });
  mkdirSync(join(dir, 'a'), { recursive: true });
  mkdirSync(join(dir, 'b'));
  writeFileSync(join(parent, 'vitest.config.ts'), "export default {test:{name:'outside'}}");
  symlinkSync(parent, join(dir, 'escape'));
  symlinkSync(join(parent, 'vitest.config.ts'), join(dir, 'b/vitest.config.ts'));
  writeFileSync(join(dir, 'a/vitest.config.ts'), "export default {test:{name:'unit'}}");
  writeFileSync(join(root, 'vitest.web.config.ts'), 'export default ' + web);
  const config = 'configs/vitest.config.ts';
  writeFileSync(join(root, config), "export default {test:{projects:['./vitest.web.config.ts','packages/*/vitest.config.ts']}}");
  const report = diagnoseProject(root, [], { config });
  assert.match(report.recommended.command, /--project unit\b/);
  assert.match(report.warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /available: unit\)/);
});

test('root globs respect hidden directories, ignored trees and globstar depth', t => {
  const root = fixture(t);
  const suite = (dir: string, name: string) => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'vitest.config.ts'), "export default {test:{name:'" + name + "'}}");
  };
  suite('pkg.one', 'unit');
  suite('pkg.two', 'second');
  suite('.hidden', 'hidden');
  suite('node_modules', 'dependency');
  suite('node_modules/.git', 'nested');
  suite('pkg.one/.git', 'metadata');
  suite('x/'.repeat(15), 'limit');
  suite('x/'.repeat(16), 'deep');
  const available = (pattern: string) => {
    writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",'" + pattern + "']}}");
    return diagnoseProject(root).warnings.find(w => w.code === 'vitest-browser')!.suggestion!;
  };
  assert.match(available('*/vitest.config.ts'), /available: unit, second\)/);
  assert.match(available('**/vitest.config.ts'), /available: unit, second, limit\)/);
  assert.match(available('**/.*/vitest.config.ts'), /available: hidden\)/);
  assert.match(available('**/.git/vitest.config.ts'), /Point --config/);
  assert.match(available('pkg.*/vitest.*.ts'), /available: unit, second\)/);
});

test('limit referenced project files across literal and glob entries', t => {
  const root = fixture(t);
  mkdirSync(join(root, 'suites'));
  writeFileSync(join(root, 'empty.config.ts'), 'export default {}');
  for (const name of ['a', 'b']) {
    writeFileSync(join(root, 'suites', name + '.config.ts'), "export default {test:{name:'" + name + "'}}");
  }
  const filler = "'./empty.config.ts',".repeat(127);
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ',' + filler + "'suites/*.config.ts','suites/b.config.ts']}}");
  assert.match(diagnoseProject(root).warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /available: a\)/);
});

test('ambiguous spreads and unknown inheritance cannot establish non-browser mode', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",{...base,test:{name:'unknown'}},{extends:true,test:{...options,name:'ambiguous'}},{extends:true,test:{name:'unit'}}]}}");
  assert.match(diagnoseProject(root).warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /available: unit\)/);
});

test('auto selection stays runner-specific for explicit configs', t => {
  const root = fixture(t);
  const config = 'playwright.config.ts';
  writeFileSync(join(root, config), "export default {webServer:{},projects:[{name:'chromium'},{name:'webkit'}]}");
  writeFileSync(join(root, 'x.spec.ts'), '');
  const command = (options: Parameters<typeof diagnoseProject>[2]) => diagnoseProject(root, [], options).recommended.command;
  assert.match(command({}), /--project chromium/);
  assert.doesNotMatch(diagnoseProject(fixture(t), [], { runner: 'playwright' }).recommended.command, /--project/);
  assert.doesNotMatch(command({ test: ['x.spec.ts'] }), /--project/);
  assert.doesNotMatch(command({ runner: 'vitest', config }), /--project/);
  assert.doesNotMatch(command({ project: ['webkit'] }), /chromium/);
});

test('glob entry budget is shared across patterns', t => {
  const root = fixture(t);
  mkdirSync(join(root, 'empty'));
  for (let i = 0; i < 64; i++) writeFileSync(join(root, 'empty', String(i)), '');
  mkdirSync(join(root, 'last'));
  writeFileSync(join(root, 'last/unit.config.ts'), "export default {test:{name:'unit'}}");
  for (const count of [63, 64]) {
    const filler = "'empty/*.config.ts',".repeat(count);
    writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ',' + filler + "'last/*.config.ts']}}");
    assert.equal(diagnoseProject(root).recommended.command.includes('--project unit'), count === 63);
  }
});

test('outside paths cannot re-enter through symlinks or glob prefixes', t => {
  const parent = fixture(t);
  const root = join(parent, 'app');
  mkdirSync(root);
  writeFileSync(join(root, 'unit.config.ts'), "export default {test:{name:'unit'}}");
  symlinkSync(join(root, 'unit.config.ts'), join(parent, 'return.config.ts'));
  symlinkSync(parent, join(root, 'outside'));
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",'../return.config.ts','outside/*.config.ts']}}");
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--project/);
});

test('explicit Vitest filters and root configs keep the requested package scope', t => {
  const root = fixture(t);
  mkdirSync(join(root, 'pkg'));
  writeFileSync(join(root, 'pkg/age.ts'), 'export const adult = n => n >= 18');
  writeFileSync(join(root, 'pkg/vitest.config.ts'), 'export default {}');
  const command = (options: Parameters<typeof diagnoseProject>[2]) => diagnoseProject(root, ['pkg/age.ts'], { runner: 'vitest', ...options }).recommended.command;
  assert.match(command({}), /analyze pkg age.ts --related/);
  assert.doesNotMatch(command({ test: ['pkg/age.test.ts'] }), /--related/);
  assert.equal(command({ testArguments: ['!pkg/other.ts'] }).split('--related').length, 2);
  writeFileSync(join(root, 'custom.config.ts'), 'export default {}');
  assert.match(command({ config: 'custom.config.ts' }), /analyze \. pkg\/age.ts --related --config custom.config.ts/);
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {}');
  assert.match(command({}), /analyze \. pkg\/age.ts --related/);
});

test('Vitest without projects or config does not invent a project', t => {
  const root = fixture(t);
  assert.doesNotMatch(diagnoseProject(root, [], { runner: 'vitest' }).recommended.command, /--project/);
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{}}');
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--project/);
});

test('glob discovery never walks hidden directories or directory links', t => {
  const root = fixture(t);
  const dir = join(root, 'packages');
  mkdirSync(join(dir, '.hidden'), { recursive: true });
  mkdirSync(join(root, 'target'));
  symlinkSync(join(root, 'target'), join(dir, 'alias'));
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",'packages/*/vitest.config.ts']}}");
  const reads = t.mock.method(fs, 'readdirSync');
  syncBuiltinESMExports();
  try {
    diagnoseProject(root, ['age.ts'], { 'copy-exclude': ['packages'] });
    const paths = reads.mock.calls.map(call => call.arguments[0]);
    assert.ok(paths.includes(dir));
    assert.ok(!paths.includes(join(dir, '.hidden')));
    assert.ok(!paths.includes(join(dir, 'alias')));
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test('reject absolute cross-volume relative paths returned by Windows', t => {
  const root = fixture(t);
  const file = join(root, 'unit.config.ts');
  writeFileSync(file, "export default {test:{name:'unit'}}");
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",'unit.config.ts']}}");
  const relative = path.relative;
  const crossVolume = t.mock.method(path, 'relative', (from: string, to: string) => to === file ? to : relative(from, to));
  syncBuiltinESMExports();
  try {
    assert.doesNotMatch(diagnoseProject(root, ['age.ts']).recommended.command, /--project/);
  } finally {
    crossVolume.mock.restore();
    syncBuiltinESMExports();
  }
});

test('workspace probing stops at a filesystem root without checking it repeatedly', t => {
  const root = fixture(t);
  const child = join(root, 'pkg');
  mkdirSync(child);
  const dirname = path.dirname;
  const boundary = t.mock.method(path, 'dirname', (dir: string) => dir === root ? root : dirname(dir));
  const stats = t.mock.method(fs, 'statSync');
  syncBuiltinESMExports();
  try {
    diagnoseProject(child);
    const marker = join(root, 'pnpm-workspace.yaml');
    assert.equal(stats.mock.calls.filter(call => call.arguments[0] === marker).length, 1);
  } finally {
    boundary.mock.restore();
    stats.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a later unreachable return cannot replace the first project definition', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'unit.config.ts'), "export default function () { return {test:{name:'unit'}}; return {test:{name:'dead'}} }");
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",'unit.config.ts']}}");
  assert.match(diagnoseProject(root).recommended.command, /--project unit\b/);
});

test('R2 review: negated project globs are excluded and root-covered subpackages omit child-only project names', t => {
  const root = fixture(t);
  mkdirSync(join(root, 'packages/a'), { recursive: true });
  mkdirSync(join(root, 'packages/b'), { recursive: true });
  writeFileSync(join(root, 'packages/a/vitest.config.ts'), "export default {test:{name:'excluded'}}");
  writeFileSync(join(root, 'packages/b/vitest.config.ts'), "export default {test:{name:'unit'}}");
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",'packages/*/vitest.config.ts','!packages/a']}}");
  const negated = diagnoseProject(root);
  assert.match(negated.recommended.command, /--project unit\b/);
  assert.doesNotMatch(negated.recommended.command, /excluded/);
  assert.match(negated.warnings.find(w => w.code === 'vitest-browser')!.suggestion!, /available: unit\)/);

  // Negating the only non-browser project suppresses auto --project.
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",'packages/*/vitest.config.ts','!packages/a','!packages/b/vitest.config.ts']}}");
  const allNegated = diagnoseProject(root);
  assert.doesNotMatch(allNegated.recommended.command, /--project/);

  // Subpackage covered by root vitest.config.ts must not inject child-only project name into root command.
  const mono = fixture(t);
  writeFileSync(join(mono, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
  writeFileSync(join(mono, 'tsconfig.base.json'), '{}');
  writeFileSync(join(mono, 'vitest.config.ts'), "export default {test:{projects:['packages/*']}}");
  const app = join(mono, 'packages/app');
  mkdirSync(join(app, 'src'), { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({ devDependencies: { vitest: '4.1.12' } }));
  writeFileSync(join(app, 'tsconfig.json'), '{"extends":"../../tsconfig.base.json"}');
  writeFileSync(join(app, 'src/a.ts'), 'export const a = (x: number) => x > 0;');
  writeFileSync(join(app, 'a.test.ts'), 'export {};');
  writeFileSync(join(app, 'vitest.config.ts'), 'export default {test:{projects:[' + web + ",{test:{name:'child-unit'}}]}}");
  const subReport = diagnoseProject(app);
  assert.doesNotMatch(subReport.recommended.command, /--config/);
  assert.doesNotMatch(subReport.recommended.command, /--project child-unit/);
});
