import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { renderBuiltinSwitches } from '../src/builtin-switches.mjs';
import { loadTypeScript } from '../src/typescript-compiler.mjs';

const input = readFileSync('fixtures/mutations/runtime.js');
const { output, mutants } = renderBuiltinSwitches(input, 'runtime.js');

function evaluate(source, state = {}) {
  const context = vm.createContext({ __stryker__: state });
  try {
    vm.runInContext(source + '\n;globalThis.__result = run();', context, { timeout: 2_000 });
    return JSON.parse(JSON.stringify(context.__result));
  } catch (error) {
    return `module ${error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'timeout' : error.constructor.name}`;
  }
}
const rewrite = mutant => Buffer.concat([input.subarray(0, mutant.source.edit[0]), Buffer.from(mutant.source.replacement),
  input.subarray(mutant.source.edit[1])]).toString();
const original = evaluate(input.toString());

test('the fixture exercises every placement and runs to completion', () => {
  assert.equal(original.length, 11);
  assert.ok(original.every(entry => typeof entry === 'string'), JSON.stringify(original));
  assert.ok(mutants.length > 150, `${mutants.length} mutations`);
  for (const marker of ['; if (__tmtOn(', '{ if (__tmtOn(', '\n void 0, (__tmtOn(', '({ identity: ', '{ __tmtCover(']) {
    assert.ok(output.includes(marker), marker);
  }
});

test('with every switch off the program behaves exactly as the original', () => {
  const state = {};
  assert.deepEqual(evaluate(output, state), original);
  const covered = Object.keys((state as any).mutantCoverage.static);
  assert.ok(covered.length > mutants.length / 2, `${covered.length} of ${mutants.length} covered`);
  assert.equal(new Set(mutants.map(mutant => mutant.id)).size, mutants.length);
});

test('each switch behaves exactly like the same mutation applied to the source text', () => {
  let changed = 0;
  for (const mutant of mutants) {
    const switched = evaluate(output, { activeMutant: mutant.id });
    const rewritten = evaluate(rewrite(mutant));
    assert.deepEqual(switched, rewritten, `${mutant.mutatorName} at ${mutant.location.line}:${mutant.location.column} -> ${mutant.replacement}`);
    if (JSON.stringify(switched) !== JSON.stringify(original)) changed++;
  }
  assert.ok(changed > mutants.length / 2, `${changed} of ${mutants.length} mutations change the observed results`);
});

test('switched TypeScript and TSX sources still parse, and so does every plain source edit', () => {
  const ts = loadTypeScript();
  const formatDiagnostics = (text, diagnostics) => diagnostics.map(problem =>
    `${ts.flattenDiagnosticMessageText(problem.messageText, ' ')} near ${JSON.stringify(text.slice(Math.max(0, problem.start - 40), problem.start + 40))}`);
  const parses = (file, text) => formatDiagnostics(text, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false).parseDiagnostics);
  const diagnosticSignature = diagnostics => diagnostics.map(problem => [
    problem.code,
    problem.start,
    problem.length,
    ts.flattenDiagnosticMessageText(problem.messageText, ' '),
  ]);
  function checkIncrementalEdits(file, source, edits = null, compareFull = false) {
    const baseText = source.toString();
    const byteToChar = new Int32Array(source.length + 1);
    for (let c = 0, b = 0; c < baseText.length; c++) {
      byteToChar[b] = c;
      const cp = baseText.codePointAt(c);
      const bLen = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (cp >= 0x10000) { byteToChar[b + 1] = c; byteToChar[b + 2] = c; byteToChar[b + 3] = c; c++; }
      else if (bLen === 3) { byteToChar[b + 1] = c; byteToChar[b + 2] = c; }
      else if (bLen === 2) { byteToChar[b + 1] = c; }
      b += bLen;
    }
    byteToChar[source.length] = baseText.length;
    let currentText = baseText;
    let currentTree = ts.createSourceFile(file, currentText, ts.ScriptTarget.Latest, false);
    let prevC0 = 0;
    let prevC1 = 0;
    const list = edits ?? renderBuiltinSwitches(source, file).mutants;
    const outcomes = [];
    for (const [index, mutant] of list.entries()) {
      const c0 = byteToChar[mutant.source.edit[0]];
      const c1 = byteToChar[mutant.source.edit[1]];
      const edited = baseText.slice(0, c0) + mutant.source.replacement + baseText.slice(c1);
      const start = index === 0 ? c0 : Math.min(prevC0, c0);
      const suffixLen = baseText.length - (index === 0 ? c1 : Math.max(prevC1, c1));
      currentTree = ts.updateSourceFile(currentTree, edited, {
        span: { start, length: currentText.length - suffixLen - start },
        newLength: edited.length - suffixLen - start,
      });
      if (compareFull) {
        const expectedBuf = Buffer.concat([source.subarray(0, mutant.source.edit[0]),
          Buffer.from(mutant.source.replacement), source.subarray(mutant.source.edit[1])]).toString();
        assert.equal(edited, expectedBuf);
        const fullTree = ts.createSourceFile(file, expectedBuf, ts.ScriptTarget.Latest, false);
        const incSig = diagnosticSignature(currentTree.parseDiagnostics);
        const fullSig = diagnosticSignature(fullTree.parseDiagnostics);
        assert.deepEqual(incSig, fullSig, `${file} edit #${index}`);
        if (!edits) assert.deepEqual(incSig, [], `${file} ${mutant.mutatorName} ${mutant.location.line}:${mutant.location.column}`);
        outcomes.push(incSig);
      } else if (currentTree.parseDiagnostics.length !== 0) {
        assert.deepEqual(formatDiagnostics(edited, currentTree.parseDiagnostics), [],
          `${file} ${mutant.mutatorName} ${mutant.location.line}:${mutant.location.column}`);
      }
      currentText = edited;
      prevC0 = c0;
      prevC1 = c1;
    }
    return outcomes;
  }

  const smallFixtures = new Set(['fixtures/mutations/sample.ts', 'fixtures/mutations/component.tsx', 'fixtures/mutations/runtime.js']);
  for (const file of ['fixtures/mutations/sample.ts', 'fixtures/mutations/component.tsx', 'fixtures/mutations/runtime.js',
    'src/analysis.mjs', 'src/typescript-grammar.mjs', 'src/builtin-mutations.mjs']) {
    const source = readFileSync(file);
    const rendered = renderBuiltinSwitches(source, file);
    assert.deepEqual(parses(file, rendered.output), [], file);
    checkIncrementalEdits(file, source, null, smallFixtures.has(file));
  }

  // Verify multibyte UTF-8, surrogate-pair emoji, CRLF, out-of-order and invalid edits match full parses in code/start/length/message.
  const unicodeTsx = Buffer.from(
    'const label = "日本語😀🎉";\r\nexport const View = (n: number) => <span title="絵文字🚀">{n >= 10 ? n + 1 : n - 1}</span>;\r\n',
  );
  const unicodeRendered = renderBuiltinSwitches(unicodeTsx, 'unicode.tsx');
  assert.deepEqual(parses('unicode.tsx', unicodeRendered.output), []);
  const invalidAtPlus = unicodeTsx.indexOf('+ 1');
  const mixedEdits = [
    ...unicodeRendered.mutants,
    { source: { edit: [invalidAtPlus, invalidAtPlus + 3], replacement: '+ )' } },
    ...unicodeRendered.mutants.slice().reverse(),
  ];
  const unicodeOutcomes = checkIncrementalEdits('unicode.tsx', unicodeTsx, mixedEdits, true);
  assert.ok(unicodeOutcomes.some(sig => sig.length > 0));
});

test('a file without mutations is returned unchanged and line selection limits the switches', () => {
  assert.deepEqual(renderBuiltinSwitches(Buffer.from('import x from "y";\nexport type T = { a: 1 };\n'), 'a.ts'),
    { output: 'import x from "y";\nexport type T = { a: 1 };\n', mutants: [] });
  const selected = renderBuiltinSwitches(Buffer.from('const a = 1 + 2;\nconst b = 3 * 4;\n'), 'a.js', line => line === 2);
  assert.deepEqual(selected.mutants.map(mutant => [mutant.mutatorName, mutant.location.line, mutant.location.column, mutant.original, mutant.replacement]),
    [['ArithmeticOperator', 2, 11, '3 * 4', '3 / 4']]);
  assert.ok(selected.output.startsWith('const a = 1 + 2;\nconst b = (__tmtOn('));
  const multibyte = renderBuiltinSwitches(Buffer.from('const s = "é😀"; const n = 1 + 2;'), 'a.js');
  const sum = multibyte.mutants.find(mutant => mutant.mutatorName === 'ArithmeticOperator');
  assert.equal(Buffer.from('const s = "é😀"; const n = 1 + 2;').subarray(...sum.edit).toString(), '1 + 2');
});

const placements = readFileSync(new URL('../verification/pict/builtin-switches.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));
const statementForms = {
  Expression: 'a + b > 1 ? note(1) : note(2)',
  Chain: 'list.filter(Boolean).length > 1 ? note(1) : note(2)',
  Block: '{ count++ }',
  Case: 'switch (b) { case 1: count++; break; default: count--; }',
  Statement: 'note(a)',
};
const nestedForms = {
  Expression: 'count += Number(a + b > 1)',
  Chain: 'count += list.filter(Boolean).length',
  Block: 'if (a) { count++ } else note(0)',
  Case: 'if (a) switch (b) { case 1: count++; break; default: count--; } else note(0)',
  // Without care, an if statement placed here would capture the following else.
  Statement: 'if (a) note(a); else note(0)',
};

for (const [placement, position, dialect] of placements) {
  test(`switch placement: ${placement} ${position} ${dialect}`, () => {
    const typed = dialect === 'Js' ? ['a, b, list', ''] : ['a: number, b: number, list: unknown[]', ': number[]'];
    const body = position === 'Nested' ? `count = 1;\n  ${nestedForms[placement]}`
      : position === 'StatementStart' ? `count = 1;\n  ${statementForms[placement]}`
        // The previous line ends without a semicolon, so the next statement must not start with `(` or `[`.
        : `const t = a\n  ${statementForms[placement]}`;
    const source = `var notes = []\nfunction note(x) { notes.push(x) }\n` +
      (dialect === 'Tsx' ? 'const view = (a: number) => <b title="t">{a}</b>;\n' : '') +
      `function f(${typed[0]})${typed[1]} {\n  let count = 0\n  ${body}\n  return [count, notes.length]\n}\n`;
    const file = { Js: 'p.js', Ts: 'p.ts', Tsx: 'p.tsx' }[dialect];
    const rendered = renderBuiltinSwitches(Buffer.from(source), file);
    const ts = loadTypeScript();
    const problems = text => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false).parseDiagnostics.length;
    assert.equal(problems(rendered.output), 0, rendered.output);
    assert.ok(rendered.mutants.length > 0);
    const edited = mutant => source.slice(0, mutant.source.edit[0]) + mutant.source.replacement + source.slice(mutant.source.edit[1]);
    for (const mutant of rendered.mutants) assert.equal(problems(edited(mutant)), 0, edited(mutant));
    if (dialect !== 'Js') return;
    const calls = text => {
      const context = vm.createContext({ __stryker__: text.state ?? {} });
      try {
        vm.runInContext(text.code, context, { timeout: 1_000 });
        return JSON.stringify([[0, 0, []], [1, 1, [1, 0, 2]], [2, 5, [1, 2]]].map(args => {
          context.args = args;
          try {
            return vm.runInContext('notes.length = 0, f(...args)', context, { timeout: 1_000 });
          } catch (error) {
            return error.constructor.name;
          }
        }));
      } catch (error) {
        return error.constructor.name;
      }
    };
    const expected = calls({ code: source });
    assert.equal(calls({ code: rendered.output }), expected);
    for (const mutant of rendered.mutants) {
      assert.equal(calls({ code: rendered.output, state: { activeMutant: mutant.id } }), calls({ code: edited(mutant) }),
        `${mutant.mutatorName} ${mutant.original} -> ${mutant.replacement}`);
    }
  });
}

// Programs for which a naive rewrite changes behaviour or fails to parse. Each returns a value through `result`.
const hazards = {
  'an anchor-only regular expression': 'var result = [/^/.test("x"), /$/.test("x"), /^$/.test("")]',
  'a function body that declares a variable and a function of one name': '"use strict"; function f() { var x; function x() {} return typeof x } var result = f()',
  'a function body whose declarations are used before the block': 'function f(n) { return g(n) + h; var h = 1; function g(v) { return v * 2 } } var result = [f(2), f.length]',
  'case clauses that share a lexical declaration': 'function pick(n) { switch (n) { case 0: let x = 1; case 1: return typeof x === "number" ? x : -1; default: return 9 } } var result = [pick(0), pick(5)]',
  'an arrow function that reads its own variable later': 'let f = () => f; const g = f; f = 1; var result = [g() === 1, g.name]',
  'arrow functions named by a property or a class field': 'const o = { f: () => 1, "g h": () => 2 }; class C { k = () => this.v; v = 3 } var result = [o.f.name, o.f(), new C().k.name, new C().k()]',
  'an update expression directly after a keyword': 'let x = 0; do++x;while(false); var result = x',
  'a generator and an async function body': 'function* gen() { yield 1; yield 2 } async function later() { return 3 } var result = [[...gen()], typeof later().then]',
  'a derived constructor and a getter': 'class A { constructor() { this.a = 1 } get twice() { return this.a * 2 } } class B extends A { constructor() { super(); this.b = 2 } } var result = [new B().twice, new B().b]',
};

for (const [name, source] of Object.entries(hazards)) {
  test(`switches preserve ${name}`, () => {
    const run = (code, state = {}) => {
      const context = vm.createContext({ __stryker__: state });
      try {
        vm.runInContext(code, context, { timeout: 1_000 });
        return JSON.stringify(context.result);
      } catch (error) {
        return error.constructor.name;
      }
    };
    const rendered = renderBuiltinSwitches(Buffer.from(source), 'hazard.js');
    const expected = run(source);
    assert.doesNotMatch(expected, /Error$/, expected);
    assert.equal(run(rendered.output), expected, rendered.output);
    for (const mutant of rendered.mutants) {
      const edited = source.slice(0, mutant.source.edit[0]) + mutant.source.replacement + source.slice(mutant.source.edit[1]);
      assert.equal(run(rendered.output, { activeMutant: mutant.id }), run(edited),
        `${mutant.mutatorName} ${mutant.original} -> ${mutant.replacement}`);
    }
  });
}

test('the boundary filter keeps only the swaps between a comparison and its strict or inclusive form', async () => {
  const { boundarySwap, renderBuiltinSwitches: render } = await import('../src/builtin-switches.mjs');
  const source = 'export const f = (a, b) => a >= b ? a < b : a === b || a + b > 2;\n';
  const { mutants, output } = render(Buffer.from(source), 'f.js', () => true, { keep: boundarySwap });
  assert.deepEqual(mutants.map(mutant => [mutant.original, mutant.replacement]),
    [['a >= b', 'a > b'], ['a < b', 'a <= b'], ['a + b > 2', 'a + b >= 2']]);
  assert.ok(mutants.every(mutant => mutant.operatorSwap));
  assert.doesNotMatch(output, /===\s*b\s*:\s*\(/);
});

test('a shift switch compares against the right side moved by the active amount, like the same edit in the source', async () => {
  const vmModule = await import('node:vm');
  const { renderBuiltinSwitches: render, boundarySwap } = await import('../src/builtin-switches.mjs');
  const source = 'function run(n, limit) { return [n >= 100, n < limit.size - 1, n > 0 ? 1 : 2]; }\n';
  const { output, mutants } = render(Buffer.from(source), 'f.js', () => true, { shifts: true, keep: boundarySwap });
  const shifts = mutants.filter(mutant => mutant.parametric);
  // One per comparison, located at its operator, beside the boundary swaps of the same expression.
  assert.deepEqual(shifts.map(mutant => [source.slice(mutant.parametric.at, mutant.parametric.at + 2).trim(), mutant.mutatorName]),
    [['>=', 'ComparisonShift'], ['<', 'ComparisonShift'], ['>', 'ComparisonShift']]);
  assert.equal(mutants.filter(mutant => mutant.operatorSwap).length, 3);
  // Without the option no shift switch is rendered, and the default set is unchanged.
  assert.ok(render(Buffer.from(source), 'f.js').mutants.every(mutant => !mutant.parametric));
  const evaluate = (state, code, ...args) => {
    const context = vmModule.createContext({ __stryker__: state });
    vmModule.runInContext(code, context, { timeout: 1_000 });
    return [...vmModule.runInContext(`run(${args.map(arg => JSON.stringify(arg)).join(', ')})`, context, { timeout: 1_000 })];
  };
  const edits = [[shifts[0], 3, 'n >= 100', 'n >= 103'], [shifts[0], -40, 'n >= 100', 'n >= 60'],
    [shifts[1], -1, 'n < limit.size - 1', 'n < ((limit.size - 1) - 1)'], [shifts[2], 1, 'n > 0', 'n > 1']];
  for (const [mutant, shift, original, edited] of edits as any[]) {
    for (const args of [[100, { size: 102 }], [102, { size: 104 }], [103, { size: 105 }], [60, { size: 62 }], [1, { size: 3 }], [0, { size: 1 }]]) {
      const expected = evaluate({}, source.replace(original, edited), ...(args as [any]));
      assert.deepEqual(evaluate({ activeMutant: mutant.id, shift }, output, ...(args as [any])), expected, `${edited} ${JSON.stringify(args)}`);
      // Off, or active without a shift, the comparison is the original one.
      assert.deepEqual(evaluate({}, output, ...args), evaluate({}, source, ...(args as [any])));
      assert.deepEqual(evaluate({ activeMutant: mutant.id }, output, ...(args as [any])), evaluate({}, source, ...(args as [any])));
    }
  }
});

test('warm comparison switches typecheck strictly and leave JavaScript parseable', () => {
  const ts = loadTypeScript();
  const options = { strict: true, noImplicitAny: true, noEmit: true, target: ts.ScriptTarget.ESNext, types: [], jsx: ts.JsxEmit.Preserve };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  const files = new Map<string, string>();
  for (const ext of ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs']) {
    const file = 'check.' + ext;
    const typed = ext.includes('t');
    const source = ext === 'tsx'
      ? 'const globalThis = {}; export function check(a: number, b: number, c: boolean) { return <>{!(a > 1 && b < 2) || c}</>; }'
      : typed ? 'export function check(i: number, count: number) { return i < count && i === 1; }' : 'function check(i, count) { return i < count && i === 1; }';
    const { output } = renderBuiltinSwitches(source, file, undefined, { shifts: true, trackLoadedFile: true, recordComparisons: true, targeted: true, returns: true });
    assert.match(output, /loadedComparisons/);
    if (ext === 'tsx') assert.match(output, /__tmtVal/);
    if (typed) files.set(file, output);
    else new vm.Script(output);
  }
  host.readFile = file => files.get(file) ?? read(file);
  const program = ts.createProgram([...files.keys()], options, host);
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => [d.code, d.messageText]), []);
});

test('a strict ES2019 module can register switches when globalThis is shadowed', () => {
  const ts = loadTypeScript();
  const source = 'const globalThis = {}; export const check = (i: number) => i < 2;';
  const { output } = renderBuiltinSwitches(source, 'shadow.ts', undefined, { trackLoadedFile: true });
  const { outputText } = ts.transpileModule(output, {
    compilerOptions: { target: ts.ScriptTarget.ES2019, module: ts.ModuleKind.CommonJS },
  });
  const state = { loadedFiles: [] };
  vm.runInNewContext(outputText, { exports: {}, __stryker__: state });
  assert.deepEqual(state.loadedFiles, ['shadow.ts']);
});
