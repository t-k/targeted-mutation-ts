import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { extract, extractFallback } from '../src/extract.mjs';
import { extractYuku } from './support/yuku-extraction.mts';
import ts from 'typescript';

function compare(source, fast) {
  const options = { file: 'assertion.ts', logical: true };
  const actual = extract(source, { ...options, requireNative: true });
  const reference = (actual.path === 'fast' ? extractYuku : extractFallback)(source, options);
  assert.equal(actual.path, fast ? 'fast' : reference.path, source);
  assert.deepEqual(actual.candidates, reference.candidates, source);
  assert.deepEqual(actual.diagnostics, reference.diagnostics, source);
}

// TypeScript opens type arguments after an import type only when no line break precedes
// the `<` (parseTypeArgumentsOfTypeReference); otherwise the `<` is a comparison. The Yuku
// reference always opens them, so a line break gap deliberately deviates from Yuku. The
// expected result then comes from Yuku on the same source with every import type spelled as a
// plain reference of the same length, for which Yuku already follows the line break rule.
function plainImports(source) {
  return source.replaceAll('import("pkg")', 'IMPORT_PKG___');
}

function compareLineBreak(source) {
  const options = { file: 'assertion.ts', logical: true };
  const actual = extract(source, { ...options, requireNative: true });
  const invalid = (ts.createSourceFile('assertion.ts', source, ts.ScriptTarget.Latest) as any).parseDiagnostics.length > 0;
  const reference = extractYuku(plainImports(source), options);
  assert.equal(reference.path === 'diagnostic', invalid, plainImports(source));
  if (invalid) {
    assert.equal(actual.path, 'diagnostic', source);
    assert.deepEqual(actual.diagnostics, extractFallback(source, options).diagnostics, source);
  } else {
    assert.notEqual(actual.path, 'diagnostic', source);
    assert.deepEqual(actual.candidates, reference.candidates, source);
    assert.deepEqual(extractFallback(source, options).candidates, reference.candidates, source);
  }
}

const type = {
  Direct: 'import("pkg")',
  Qualified: 'import("pkg").Model',
  Query: 'typeof import("pkg").factory',
  KeyOf: 'keyof import("pkg").Model',
};
const targets = { Name: 'item', Member: 'cache.item', Call: 'lookup()', Optional: 'cache?.item' };
const suffix = {
  Assign: '<Box<T>>= left < right',
  Compound: '<T> <<= left > right',
  Compare: '<T> >= limit',
  MissingClose: '<Box<T> + limit',
};
const rows = readFileSync(new URL('../verification/pict/low-import-assertion.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1);
for (const row of rows) {
  const [kind, operation, target, gap] = row.split('\t');
  test(`Low* import assertion: ${kind} ${operation} ${target} ${gap}`, () => {
    const separator = gap === 'LineBreak' ? '\n' : ' ';
    const source = `/* 海 */\nconst before = a <= b;\nconst result = ${targets[target]} as ${type[kind]}${separator}${suffix[operation]};\nconst after = a > b;`;
    if (gap === 'LineBreak') compareLineBreak(source);
    else compare(source, operation === 'Compare' || operation !== 'MissingClose' && (target === 'Name' || target === 'Member'));
  });
}

test('a line break before the angle bracket of an import assertion makes it a comparison', () => {
  compareLineBreak('const ok = a as import("pkg")\n< b >= c;');
  compareLineBreak('const ok = a as import("pkg").T\n< 1;');
  compareLineBreak('const ok = a as typeof import("pkg")\n< b;');
  compareLineBreak('const ok = a as import("pkg")\n< b >= c > d;');
  compareLineBreak('const ok = value as import("pkg").Model /* 海\n */ <T> >= limit;');
  compareLineBreak('type A = import("pkg").T\n<string>;');
  compare('const ok = value as import("pkg").Model /* 海 */ <T> >= limit;', true);
  compareLineBreak('const ok = a as import("pkg")\n<< b;');
  compare('const ok = a as typeof Value\n< b >= c;', false);
  compare('const ok = a as NamedType\n< b >= c;', false);
});

test('assigning to an asserted operand does not make it an update target', () => {
  compare('const out = name as T = left < right;', true);
  compare('const out = cache.item satisfies T += left < right;', true);
  compare('const out = name as T as U = left < right;', true);
  compare('const out = name as T++; const live = left < right;', false);
  compare('const out = (left < right) as T = value;', false);
  compare('const out = 0 as T = value;', false);
  compare('const out = name as T = ;', false);
});
