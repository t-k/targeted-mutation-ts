import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeProjectConfig } from '../src/project-config.mjs';
import { parseWorkerEnv, workerEnvFromConfig } from '../src/worker-env.mjs';
import { typeName } from '../src/config-schema.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

// Accepted values per kind, and values of other types, some of which used to be dropped without a word.
const kinds = {
  strings: { expected: 'an array of strings', good: [[], ['a']], bad: ['a', 1, true, null, {}, [1], ['a', null], [['a']]] },
  string: { expected: 'a string', good: ['a'], bad: [1, true, null, {}, ['a']] },
  boolean: { expected: 'true or false', good: [true, false], bad: ['true', 0, 1, null, {}, [true]] },
  count: { expected: 'a whole number', good: [0, 60, '60'], bad: [1.5, -1, '1.5', 'soon', '', true, null, {}, [60]] },
  runner: { expected: '"vitest" or "playwright" or "node" or "e2e"', good: ['vitest', 'playwright', 'node', 'e2e'], bad: ['jest', '', null, ['node']] },
  mutators: { expected: '"targeted" or "full"', good: ['targeted', 'full'], bad: ['ful', '', null, ['full']] },
  workerEnv: { expected: 'an object of NAME: VALUE strings', good: [{}, { PORT: '1', N: 2 }, Object.assign(Object.create(null), { PORT: '1' })], bad: ['PORT=1', ['PORT=1'], null, 1, true] },
};
// Objects, and arrays that hold them, are named by their type. So is every wrong `workerEnv`.
const holdsObject = (value: unknown) => Array.isArray(value) ? value.some(entry => typeof entry === 'object' && entry !== null) : typeof value === 'object' && value !== null;
const shown = (kind: string, value: unknown) => kind === 'workerEnv' || holdsObject(value)
  ? (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value) : JSON.stringify(value);
const keys: Record<string, keyof typeof kinds> = {
  runner: 'runner', mutators: 'mutators', workerEnv: 'workerEnv',
  files: 'strings', exclude: 'strings', tests: 'strings', projects: 'strings', copyExclude: 'strings', copyInclude: 'strings',
  excludeRules: 'strings', skipKilledFrom: 'strings', checkpointFiles: 'strings', checkpointEnv: 'strings',
  config: 'string', tsconfig: 'string', spec: 'string', baseline: 'string', afterFailedTrial: 'string',
  timeout: 'count', baselineTimeout: 'count', baselineWorkers: 'count', concurrency: 'count', verifyTrials: 'count',
  related: 'boolean', copyExcludeGitignore: 'boolean', typeCheck: 'boolean', deterministic: 'boolean', displaceThresholds: 'boolean',
  isolatedTrials: 'boolean', progress: 'boolean', failOnGaps: 'boolean', requireExercised: 'boolean', verbose: 'boolean',
  onlyGaps: 'boolean', compactJson: 'boolean', auditIgnores: 'boolean',
};
const merge = (config: Record<string, unknown>) => mergeProjectConfig(config, {}, []);

describe('project configuration is checked before it is used', () => {
  for (const [key, kind] of Object.entries(keys)) {
    // The section of a runner that is not active counts as much as the active one.
    const places: Array<[string, (value: unknown) => Record<string, unknown>]> = [[key, value => ({ [key]: value })]];
    if (key !== 'runner') {
      for (const section of ['vitest', 'playwright', 'node', 'e2e']) places.push([`${section}.${key}`, value => ({ [section]: { [key]: value } })]);
    }
    it(`${key} takes only its own type`, () => {
      for (const [name, place] of places) {
        for (const value of [...kinds[kind].good, undefined]) assert.doesNotThrow(() => merge(place(value)), `${name}=${JSON.stringify(value)}`);
        for (const value of kinds[kind].bad) {
          assert.throws(() => merge(place(value)), (error: Error) => error.message.startsWith('Invalid configuration in targeted-mutation.config.json') &&
            error.message.endsWith(`\n  - "${name}": expected ${kinds[kind].expected}, got ${shown(kind, value)}`), `${name}=${JSON.stringify(value)}`);
        }
      }
    });
  }

  it('the documented keys are the accepted ones', () => {
    const docs = readFileSync(new URL('../docs/analysis.md', import.meta.url), 'utf8');
    const supported = /^Supported keys: (.*?), and runner-specific override sections/m.exec(docs)![1];
    const documented = [...supported.replace(/\([^)]*\)/g, '').matchAll(/`([^`]+)`/g)].map(match => match[1]);
    assert.deepEqual(documented.sort(), Object.keys(keys).sort());
  });

  it('names every problem at once, with the likely key for a known mistake', () => {
    assert.throws(() => merge({ mutators: ['full'], test: ['a.test.ts'], node: { runner: 'node', tests: 'a.test.ts' }, vitest: 'fast' }), (error: Error) => {
      assert.deepEqual(error.message.split('\n').slice(1), [
        '  - "mutators": expected "targeted" or "full", got ["full"]',
        '  - unknown key "test" (did you mean "tests"?)',
        '  - unknown key "node.runner"',
        '  - "node.tests": expected an array of strings, got "a.test.ts"',
        '  - "vitest" section: expected an object, got "fast"',
      ]);
      return true;
    });
  });

  it('suggests the key for each known mistake', () => {
    for (const [mistake, key] of [['test', 'tests'], ['include', 'files'], ['excludes', 'exclude'], ['project', 'projects'], ['excludeRule', 'excludeRules'], ['copyIncludes', 'copyInclude']]) {
      assert.throws(() => merge({ [mistake]: [] }), (error: Error) => error.message.endsWith(`\n  - unknown key "${mistake}" (did you mean "${key}"?)`), mistake);
    }
  });

  it('a runner section is an object, may be left out, and holds no further section', () => {
    for (const section of ['vitest', 'playwright', 'node', 'e2e']) {
      for (const value of [{}, undefined]) assert.doesNotThrow(() => merge({ [section]: value }));
      for (const value of [null, [], 'fast', false]) {
        assert.throws(() => merge({ [section]: value }), (error: Error) => error.message.endsWith(`"${section}" section: expected an object, got ${shown('section', value)}`));
      }
      assert.throws(() => merge({ [section]: { node: {} } }), new RegExp(`unknown key "${section}\\.node"$`));
    }
  });

  it('names the version when it is known', () => {
    const message = (version: string) => { try { mergeProjectConfig({ colour: 1 }, {}, [], { version }); } catch (error) { return (error as Error).message.split('\n')[0]; } };
    assert.equal(message('1.2.3'), 'Invalid configuration in targeted-mutation.config.json (targeted-mutation 1.2.3):');
    assert.equal(message(''), 'Invalid configuration in targeted-mutation.config.json:');
  });

  it('does not take names of Object.prototype for keys', () => {
    for (const name of ['__proto__', 'constructor', 'toString']) {
      assert.throws(() => merge(JSON.parse(`{"${name}":{}}`)), new RegExp(`unknown key "${name}"$`, 'm'));
    }
  });

  it('prints no control characters and cuts long values', () => {
    // JSON adds two quotes, so 78 characters are shown in full and 79 are not.
    assert.throws(() => merge({ tests: 'x'.repeat(78) }), (error: Error) => error.message.endsWith(`got "${'x'.repeat(78)}"`));
    assert.throws(() => merge({ tests: 'x'.repeat(79) }), (error: Error) => error.message.endsWith(`got "${'x'.repeat(76)}...`));
    assert.throws(() => merge({ tests: '\u009b' }), /got "\?"$/);
    assert.throws(() => merge({ 'a\u001b[31m\n': 1, tests: `\u009b${'x'.repeat(500)}` }), (error: Error) => {
      assert.doesNotMatch(error.message.replaceAll('\n', ''), /[\u0000-\u001f\u007f-\u009f]/);
      assert.ok(error.message.length < 400, error.message);
      return true;
    });
  });

  it('reports values that JSON cannot show', () => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    const bare = Object.create(null);
    bare.self = bare;
    const secret = () => 's3cr3t';
    for (const [value, text] of [
      [cycle, 'array'], [bare, 'object'], [secret, 'function'], [[secret], 'array'], [12n, '12'], [Symbol('s'), 'Symbol(s)'], [[1n, undefined, NaN], '[1,undefined,NaN]'],
      [new Map([['a', 's3cr3t']]), 'Map'], [Promise.resolve('s3cr3t'), 'Promise'],
    ] as const) {
      assert.throws(() => merge({ tests: value }), (error: Error) => error.message.endsWith(`\n  - "tests": expected an array of strings, got ${text}`), text);
    }
    for (const [value, text] of [[NaN, 'NaN'], [Infinity, 'Infinity'], [-Infinity, '-Infinity']] as const) {
      assert.throws(() => merge({ timeout: value }), (error: Error) => error.message.endsWith(`\n  - "timeout": expected a whole number, got ${text}`), text);
    }
  });

  it('an array of strings has no empty slots, however long it is', () => {
    for (const [value, text] of [[new Array(1), '[<empty>]'], [['a', , 'b'], '["a",<empty>,"b"]'], [['a', undefined], '["a",undefined]']] as const) {
      for (const key of ['tests', 'files', 'projects']) {
        assert.throws(() => merge({ [key]: value }), (error: Error) => error.message.endsWith(`\n  - "${key}": expected an array of strings, got ${text}`), text);
      }
    }
    assert.throws(() => merge({ tests: new Array(2 ** 32 - 1) }), /got \[<empty>,.*\.\.\.$/);
    // The entries that are looked at are enough to fill the line.
    assert.throws(() => merge({ tests: new Array(1_000).fill(1) }), (error: Error) => error.message.endsWith(`got [${'1,'.repeat(38)}...`));
  });

  it('a section and workerEnv are plain objects', () => {
    class Settings { tests = ['a.test.ts']; }
    const values: Array<[unknown, string]> = [
      [Promise.resolve({ tests: ['a'] }), 'Promise'], [new Map([['PORT', '1']]), 'Map'], [new Set(['a']), 'Set'], [new Date(0), 'Date'],
      [new Settings(), 'class instance'], [Object.create({ PORT: '1' }), 'class instance'], [() => ({}), 'function'],
    ];
    for (const [value, type] of values) {
      for (const section of ['vitest', 'playwright', 'node', 'e2e']) {
        assert.throws(() => merge({ [section]: value }), (error: Error) => error.message.endsWith(`\n  - "${section}" section: expected an object, got ${type}`), type);
        assert.throws(() => merge({ [section]: { workerEnv: value } }), (error: Error) =>
          error.message.endsWith(`\n  - "${section}.workerEnv": expected an object of NAME: VALUE strings, got ${type}`), type);
      }
      assert.throws(() => merge({ workerEnv: value }), (error: Error) => error.message.endsWith(`\n  - "workerEnv": expected an object of NAME: VALUE strings, got ${type}`), type);
    }
    assert.doesNotThrow(() => merge(Object.assign(Object.create(null), { node: Object.assign(Object.create(null), { tests: ['a'] }) })));
  });

  it('an error about workerEnv names the variables and prints no value', () => {
    const secret = 's3cr3t';
    const wrong = { API_TOKEN: secret, PORT: true, HOST: [secret], KEY: { secret }, NONE: null, UNSET: undefined, 'A\u001b\n': false };
    for (const [prefix, place] of [['', (value: unknown) => ({ workerEnv: value })], ...['vitest', 'playwright', 'node', 'e2e'].map(section =>
      [`${section}.`, (value: unknown) => ({ [section]: { workerEnv: value } })] as const)] as const) {
      assert.throws(() => merge(place(wrong)), (error: Error) => {
        assert.deepEqual(error.message.split('\n').slice(1), [['PORT', 'boolean'], ['HOST', 'array'], ['KEY', 'object'], ['NONE', 'null'], ['UNSET', 'undefined'], ['A??', 'boolean']]
          .map(([name, type]) => `  - "${prefix}workerEnv.${name}": expected a string or number, got ${type}`));
        assert.ok(!error.message.includes(secret));
        return true;
      });
      for (const value of [[`API_TOKEN=${secret}`], `API_TOKEN=${secret}`, new Map([['API_TOKEN', secret]])]) {
        assert.throws(() => merge(place(value)), (error: Error) => error.message.includes(`"${prefix}workerEnv": expected an object`) && !error.message.includes(secret));
      }
    }
    // One in the wrong place, and an invalid name, which is found where the variables are read.
    for (const config of [{ tests: { workerEnv: { API_TOKEN: secret } } }, { node: [{ workerEnv: { API_TOKEN: secret } }] }, { workerenv: { API_TOKEN: secret } }]) {
      assert.throws(() => merge(config), (error: Error) => !error.message.includes(secret));
    }
  });

  it('a name in workerEnv is the name of an environment variable, also in the section of another runner', () => {
    const secret = 's3cr3t';
    // "PORT=123": "456" would set PORT to "123=456". What follows the "=" may be a value.
    for (const [name, text] of [['PORT=123', 'PORT=...'], [`API_TOKEN=${secret}`, 'API_TOKEN=...'], ['API-TOKEN\u009b', 'API-TOKEN?'], ['=', '=...'], ['', ''], ['1A', '1A'], ['A B', 'A B'], ['A\0', 'A?']]) {
      for (const [prefix, place] of [['', (value: unknown) => ({ workerEnv: value })], ...['vitest', 'playwright', 'node', 'e2e'].map(section =>
        [`${section}.`, (value: unknown) => ({ [section]: { workerEnv: value } })] as const)] as const) {
        assert.throws(() => merge(place({ [name]: secret })), (error: Error) =>
          error.message.endsWith(`\n  - "${prefix}workerEnv.${text}": expected the name of an environment variable`) && !error.message.includes(secret), name);
        assert.throws(() => merge(place({ [name]: true })), (error: Error) =>
          error.message.endsWith(`\n  - "${prefix}workerEnv.${text}": expected a string or number, got boolean`) && !error.message.includes(secret), name);
      }
      assert.throws(() => workerEnvFromConfig({ [name]: secret }), (error: Error) => error.message.includes(`"workerEnv.${text}"`) && !error.message.includes(secret));
      assert.throws(() => workerEnvFromConfig({ [name]: true }), (error: Error) => error.message.includes(`"workerEnv.${text}"`) && !error.message.includes(secret));
    }
    assert.deepEqual(merge({ workerEnv: { _A1: 'x=y', b: 2 } }).values['worker-env'], ['_A1=x=y', 'b=2']);
  });

  it('a wrong --worker-env entry is not repeated in the error', () => {
    const secret = 's3cr3t';
    // Without NAME=, the padding of a Base64 value would be taken for the "=".
    for (const entry of [secret, `API_TOKEN:${secret}`, `API-TOKEN=${secret}`, `${secret}+/==`, `=${secret}`, `\u001b${secret}`]) {
      assert.throws(() => parseWorkerEnv(['PORT=1', entry]), (error: Error) =>
        /^Expected --worker-env NAME=VALUE/.test(error.message) && error.message.includes('entry 2') && !error.message.includes(secret), entry);
    }
  });

  it('a type is named without anything the configuration gives as its name', () => {
    const secret = 's3cr3t';
    class Tagged { get [Symbol.toStringTag]() { return secret; } }
    const tagged = (value: object) => Object.defineProperty(value, Symbol.toStringTag, { value: secret });
    const named = { [secret]: class {} }[secret];
    for (const [value, type] of [
      [new Tagged(), 'class instance'], [tagged({}), 'object'], [tagged([]), 'array'], [tagged(new Map()), 'Map'], [tagged(new Set()), 'Set'],
      [tagged(new Date(0)), 'Date'], [tagged(Promise.resolve()), 'Promise'], [new named(), 'class instance'], [named, 'function'], [Symbol(secret), 'symbol'],
      [Object.create({ [Symbol.toStringTag]: 'Promise' }), 'class instance'],
    ] as Array<[unknown, string]>) {
      assert.equal(typeName(value), type);
      assert.throws(() => merge({ workerEnv: { API_TOKEN: value } }), (error: Error) => error.message.endsWith(`expected a string or number, got ${type}`));
      if (type !== 'object') assert.throws(() => merge({ workerEnv: value }), (error: Error) => error.message.endsWith(`got ${type}`) && !error.message.includes(secret));
    }
  });

  it('allows a "$schema" string at the top level only', () => {
    assert.deepEqual(merge({ $schema: './schema.json' }).values, {});
    assert.throws(() => merge({ $schema: 1 }), /\n {2}- "\$schema": expected a string, got 1$/);
    assert.throws(() => merge({ node: { $schema: './schema.json' } }), /\n {2}- unknown key "node\.\$schema"$/);
  });

  it('a supported key set to undefined is left out, also for the warnings', () => {
    const warnings: string[] = [];
    const scoped = { config: undefined, projects: undefined, tests: undefined, related: undefined, concurrency: undefined };
    const result = mergeProjectConfig({ runner: 'vitest', ...scoped, workerEnv: undefined }, { runner: 'node' }, [], { onWarning: message => warnings.push(message) });
    assert.deepEqual([warnings, result.values], [[], { runner: 'node' }]);
    mergeProjectConfig({ runner: 'vitest', ...scoped, tests: ['a.test.ts'] }, { runner: 'node' }, [], { onWarning: message => warnings.push(message) });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /top-level "tests"/);
    assert.throws(() => merge({ colour: undefined }), /unknown key "colour"$/);
  });
});

describe('the CLI stops with 1 on a wrong configuration', () => {
  const run = (files: Record<string, string>, args: string[]) => {
    const root = mkdtempSync(join(tmpdir(), 'tmt-config-'));
    try {
      for (const [name, content] of Object.entries({ 'package.json': '{"type":"module"}', 'subject.mjs': 'export const large = n => n >= 10;\n', ...files })) {
        writeFileSync(join(root, name), content);
      }
      const [command, ...flags] = args;
      return spawnSync(process.execPath, [cli, command, root, ...flags], { encoding: 'utf8', timeout: 60_000 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const wrong = { mutators: ['full'], tests: 'subject.test.mjs', colour: 'red' };
  const sources: Array<[string, Record<string, string>]> = [
    ['targeted-mutation.config.json', { 'targeted-mutation.config.json': JSON.stringify(wrong) }],
    ['targeted-mutation.config.mjs', { 'targeted-mutation.config.mjs': `export default ${JSON.stringify(wrong)};` }],
    ['package.json#targetedMutation', { 'package.json': JSON.stringify({ type: 'module', targetedMutation: wrong }) }],
  ];
  for (const [source, files] of sources) {
    it(source, () => {
      const result = run(files, ['analyze']);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.ok(result.stderr.startsWith(`Invalid configuration in ${source} (targeted-mutation `), result.stderr);
      for (const problem of [/"mutators": expected "targeted" or "full"/, /"tests": expected an array of strings/, /unknown key "colour"/]) assert.match(result.stderr, problem);
    });
  }

  it('a configuration written as code that is not a plain object', () => {
    for (const [code, type] of [
      ["Promise.resolve({ failOnGaps: false })", 'Promise \\(use `export default await \\.\\.\\.`\\)'], ['(async () => ({}))()', 'Promise .*'], ["new Map([['bad', 1]])", 'Map'],
      ['new Date(0)', 'Date'], ["new Set(['a'])", 'Set'], ["['s3cr3t']", 'array'], ["'s3cr3t'", 'string'], ['null', 'null'], ['undefined', 'undefined'],
    ]) {
      const result = run({ 'targeted-mutation.config.mjs': `export default ${code};` }, ['analyze']);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, new RegExp(`^Invalid configuration in targeted-mutation\\.config\\.mjs: expected default export object, got ${type}\n$`));
    }
  });

  it('no value of workerEnv reaches the terminal', () => {
    for (const code of ["{ workerEnv: { API_TOKEN: 's3cr3t', PORT: true } }", "{ node: { workerEnv: { API_TOKEN: 's3cr3t', PORT: true } } }", "{ workerEnv: { 'API-TOKEN': 's3cr3t' } }"]) {
      const result = run({ 'targeted-mutation.config.mjs': `export default ${code};` }, ['analyze']);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /workerEnv\.PORT": expected a string or number, got boolean|workerEnv\.API-TOKEN": expected the name of an environment variable/);
      assert.ok(!(result.stdout + result.stderr).includes('s3cr3t'), result.stderr);
    }
  });

  it('a JSON configuration that does not parse is named without any of its text', () => {
    for (const text of ['{"workerEnv":{"API_TOKEN": s3cr3t}}', '{"workerEnv":{"API_TOKEN": "s3cr3t}}', '{"workerEnv":{"API_TOKEN": "s3cr3t"}', '{\n  "a": 1,\n  s3cr3t: 1}', 's3cr3t', '']) {
      for (const args of [['analyze'], ['analyze', '--list'], ['doctor']]) {
        const result = run({ 'targeted-mutation.config.json': text }, args);
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /^Invalid configuration in targeted-mutation\.config\.json: the file is not valid JSON(?: \(line \d+, column \d+\))?\n$/);
      }
    }
    assert.match(run({ 'targeted-mutation.config.json': '{\n  "a": 1,\n  s3cr3t: 1}' }, ['doctor']).stderr, /\(line 3, column 3\)/);
  });

  it('a wrong --worker-env is not repeated', () => {
    const result = run({}, ['analyze', '--worker-env', 'API_TOKEN:s3cr3t']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected --worker-env NAME=VALUE/);
    assert.ok(!(result.stdout + result.stderr).includes('s3cr3t'), result.stderr);
  });

  it('also when the configuration has set an exit code of its own', () => {
    const result = run({ 'targeted-mutation.config.mjs': 'process.exitCode = 200;\nexport default { colour: 1 };' }, ['analyze']);
    assert.equal(result.status, 1, result.stderr);
  });

  it('also with --list and doctor, and not with --no-config', () => {
    const [[, files]] = sources;
    assert.equal(run(files, ['analyze', '--list']).status, 1);
    assert.equal(run(files, ['doctor']).status, 1);
    assert.equal(run(files, ['analyze', '--list', '--no-config']).status, 0);
  });

  it('a "targetedMutation" field that is not an object', () => {
    for (const targetedMutation of [['full'], 'full', null, false]) {
      const result = run({ 'package.json': JSON.stringify({ type: 'module', targetedMutation }) }, ['analyze', '--list']);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Invalid configuration in package\.json#targetedMutation: expected an object/);
    }
  });
});
