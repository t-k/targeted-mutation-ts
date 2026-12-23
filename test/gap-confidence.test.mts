import assert from 'node:assert/strict';
import test from 'node:test';
import { addConfidence, confidenceOf } from '../src/gap-confidence.mjs';

const level = (gap: any) => confidenceOf(gap).confidence;

test('what the run showed decides the confidence of a finding', () => {
  const gap = { kind: 'ASSERTION GAP' }, input = { kind: 'INPUT GAP' };
  assert.equal(level(gap), 'medium');
  assert.equal(level({ ...gap, returnValue: { status: 'changed' } }), 'high');
  assert.equal(level({ ...gap, returnValue: { status: 'same' } }), 'low');
  assert.equal(level({ ...gap, strengthens: { file: 'a' } }), 'high');
  assert.equal(level(input), 'medium');
  assert.equal(level({ ...input, uncertain: true }), 'low');
  assert.equal(level({ ...input, witness: {} }), 'high');
  assert.equal(level({ ...input, untestedInputs: {} }), 'high');
  assert.equal(level({ ...input, untestedInputs: {}, uncertain: true }), 'low');
  // An observed difference says more than a guess from the source.
  assert.equal(level({ ...gap, equivalenceHint: 'x' }), 'low');
  assert.equal(level({ ...gap, equivalenceHint: 'x', returnValue: { status: 'changed' } }), 'high');
  assert.equal(level({ ...input, uncertain: true, returnValue: { status: 'changed' } }), 'high');
  // An assertion on something else the function did outweighs a return value that stays the same.
  assert.equal(level({ ...gap, strengthens: {}, returnValue: { status: 'same' } }), 'high');
  assert.equal(level({ ...input, witness: {}, note: 'typically unreachable', ignoreSelector: 'x' }), 'low');
  assert.equal(level({ kind: 'UNTESTED CHANGE' }), 'medium');
});

test('a low finding is never called equivalent', () => {
  assert.match(confidenceOf({ returnValue: { status: 'same' } }).confidenceReason, /side effects are not compared/);
});

test('only the two fields are added', () => {
  const gaps = [{ kind: 'INPUT GAP', rule: 'x/v1', missing: 'y' }];
  const before = structuredClone(gaps);
  addConfidence(gaps);
  const { confidence, confidenceReason, ...rest } = gaps[0] as any;
  assert.deepEqual([rest], before);
  assert.equal(typeof confidence + typeof confidenceReason, 'stringstring');
});

test('half of what a rule needs does not change the confidence', () => {
  assert.equal(level({ kind: 'INPUT GAP', witness: {}, note: 'x' }), 'high');
  assert.equal(level({ kind: 'INPUT GAP', witness: {}, ignoreSelector: 'x' }), 'high');
  // Recorded operands that tell the edit apart name no missing input.
  assert.equal(level({ kind: 'ASSERTION GAP', witness: {} }), 'medium');
  assert.match(confidenceOf({ kind: 'INPUT GAP' }).confidenceReason, /no recorded evaluation/);
  assert.match(confidenceOf({ kind: 'ASSERTION GAP' }).confidenceReason, /the edit survives/);
});
