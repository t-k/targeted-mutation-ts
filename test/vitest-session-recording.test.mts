import assert from 'node:assert/strict';
import test from 'node:test';
import * as handoff from '../src/comparison-handoff.mjs';

const { parseExtrasReply, parseRecordingOutcome, resolveVitestRecordingRoute } = handoff;
const malformed = { version: 1, status: 'failed', reason: 'malformed-extras-reply' };
const ready = { version: 1, status: 'ready', extras: [] };
const recorded = { version: 1, status: 'recorded', tests: [], files: [] };

test('only the exact separate opt-out disables session recording', () => {
  for (const value of [undefined, 'session', 'SESSION', 'session ', 'SEPARATE', 'separate ', '']) {
    assert.equal(resolveVitestRecordingRoute({ TMT_VITEST_RECORDING: value }), 'session');
  }
  assert.equal(resolveVitestRecordingRoute({ TMT_VITEST_RECORDING: 'separate' }), 'separate');
  assert.equal(resolveVitestRecordingRoute(), process.env.TMT_VITEST_RECORDING === 'separate' ? 'separate' : 'session');
});

test('seeded recording route property', () => {
  let seed = 0xabc123;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 256; i++) {
    const suffix = next().toString(36);
    const value = [undefined, 'separate', 'session', suffix, 'separate' + suffix, suffix + 'separate'][(next() >>> 8) % 6];
    assert.equal(resolveVitestRecordingRoute({ TMT_VITEST_RECORDING: value }), value === 'separate' ? 'separate' : 'session');
  }
});

test('recording fields and unavailability reasons are validated', () => {
  assert.deepEqual(parseRecordingOutcome(recorded), recorded);
  for (const bad of [null, [], {}, { version: 2 }, { version: undefined }, { status: 'other' }, { tests: undefined }, { tests: {} }, { files: undefined }, { files: 'x' }, { files: ['x', 1] }, { sampledPriorCount: -1 }, { sampledPriorCount: 0.1 }, { sampledPriorCount: '1' }]) {
    assert.equal(parseRecordingOutcome(bad === null || Array.isArray(bad) || !Object.keys(bad).length ? bad : { ...recorded, ...bad }), null);
  }
  for (const key of ['runtimeComparisonKeys', 'runtimeSwitchFiles', 'sampledPriorKeys']) {
    for (const value of [null, 'x', [1]]) assert.equal(parseRecordingOutcome({ ...recorded, [key]: value }), null);
  }
  for (const reason of ['foreign-realm', 'values-capped', 'payload-failed', 'session-ended']) {
    const outcome = { version: 1, status: 'unavailable', reason };
    assert.deepEqual(parseRecordingOutcome(outcome), outcome);
    assert.deepEqual(parseRecordingOutcome({ ...outcome, detail: 'x' }), { ...outcome, detail: 'x' });
    for (const change of [{ detail: 1 }, { reason: 'other' }, { reason: undefined }, { version: 2 }, { status: 'other' }]) {
      assert.equal(parseRecordingOutcome({ ...outcome, ...change }), null);
    }
  }
});

test('only a valid ready envelope can supply empty extras', () => {
  for (const version of [1, 2, undefined]) {
    for (const status of ['ready', 'failed', 'other']) {
      for (const fields of [{ extras: [] }, {}, { extras: null }]) {
        const reply = { version, status, ...fields };
        assert.deepEqual(parseExtrasReply(reply), version === 1 && status === 'ready' && fields.extras ? ready : malformed);
      }
    }
  }
  const failed = { version: 1, status: 'failed', reason: 'timeout' };
  assert.deepEqual(parseExtrasReply(failed), failed);
  for (const change of [{ reason: 1 }, { version: 2 }, { status: 'other' }]) assert.deepEqual(parseExtrasReply({ ...failed, ...change }), malformed);
});

test('fixed seed: reject corrupted nested fields at every position', () => {
  let seed = 0x712ace;
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const ready = extras => handoff.parseExtrasReply({ version: 1, status: 'ready', extras }).status;
  const recorded = tests => handoff.parseRecordingOutcome({ version: 1, status: 'recorded', tests, files: ['a'] });
  const record = slot => handoff.isComparisonRecord({ comparisons: { 'a:0': { t: slot } }, loadedFiles: ['a'], loadedComparisons: ['a:0'] });
  assert.equal(ready([null]), 'failed');
  for (let i = 0; i < 100; i++) {
    const edit = { file: 'a', at: i, shift: i % 2 ? -1 : { to: ['string', String(next())] } };
    const identity = { id: String(next()), file: 'a', name: 'test', status: 'passed' };
    const slot = { rows: [[i, 0, false]], invalid: true, overflow: false, values: [[['string', 'a'], ['string', 'b'], true]] };
    assert.equal(ready([edit]), 'ready');
    assert.ok(recorded([identity]));
    assert.ok(record(slot));
    const bad = [null, {}, false, []][next() % 4];
    for (const field of ['file', 'at', 'shift']) assert.equal(ready([edit, { ...edit, [field]: bad }]), 'failed');
    for (const field of ['id', 'status', 'file', 'name']) assert.equal(recorded([identity, { ...identity, [field]: bad }]), null);
    for (const field of ['rows', 'values']) assert.equal(record({ ...slot, [field]: [bad] }), false);
    assert.equal(record({ ...slot, rows: [[i, 1.5, true]] }), false);
    assert.equal(record({ ...slot, values: [[['number', '1'], ['string', 'b'], 1]] }), false);
  }
});

test('accept only well-formed comparison maps, extrema and typed operands', () => {
  const slot = { invalid: false, overflow: false, rows: [[0, 0, true]] };
  const row = { loadedFiles: ['a'], loadedComparisons: ['a:0'], comparisons: { 'a:0': { t: slot } } };
  const valid = value => handoff.isComparisonRecord({ ...row, comparisons: { 'a:0': { t: value } } });
  assert.ok(valid(slot));
  assert.ok(valid({ ...slot, values: [[['bigint', '-2'], ['bigint', '1'], true]] }));
  assert.equal(valid({ ...slot, values: [[['bigint', 'invalid'], ['bigint', '1'], true]] }), false);
  for (const bad of [null, [], { loadedFiles: [1] }, { loadedComparisons: [1] }, { comparisons: [] },
    { comparisons: { bad: {} } }, { comparisons: { 'a:0': [] } }, { comparisons: { 'a:0': null } }]) {
    assert.equal(handoff.isComparisonRecord(bad === null || Array.isArray(bad) ? bad : { ...row, ...bad }), false);
  }
  for (const bad of [null, [], 1, 'a']) assert.equal(valid(bad), false);
  for (const field of ['invalid', 'overflow', 'negativeZero', 'opaque']) {
    assert.ok(valid({ ...slot, [field]: true }));
    assert.equal(valid({ ...slot, [field]: 0 }), false);
  }
  for (const rows of [null, {}, [[0, 0, true, 1]], [[0.5, 1, true]], [[1, 0, 1]]]) assert.equal(valid({ ...slot, rows }), false);
  assert.ok(valid({ ...slot, overflow: true, extrema: { minTrue: [0, 0, true] } }));
  for (const extrema of [[], null, { maxFalse: [1] }]) assert.equal(valid({ ...slot, extrema }), false);
  const v = ['number', '1'];
  for (const values of [null, {}, [[v, v, false, 1]], [[null, v, true]], [[v, null, false]]]) assert.equal(valid({ ...slot, values }), false);
});

test('test identities and shift positions reject empty names for keys and invalid bounds', () => {
  const edit = { file: 'a', at: 0, line: 1, shift: 1 };
  const identity = { id: 'a', file: 'a', project: '', name: 'test', status: 'passed' };
  const ready = extras => handoff.parseExtrasReply({ version: 1, status: 'ready', extras }).status;
  const recorded = tests => handoff.parseRecordingOutcome({ version: 1, status: 'recorded', tests, files: ['a'] });
  assert.equal(ready([edit]), 'ready');
  assert.ok(recorded([identity]));
  for (const change of [{ file: '' }, { line: 1.5 }, { line: 0 }, { shift: 0 }, { at: -1 }, { shift: { to: ['invalid', '0'] } }, { shift: { to: ['bigint', 'invalid'] } }]) {
    assert.equal(ready([{ ...edit, ...change }]), 'failed');
  }
  for (const change of [{ id: '' }, { status: 'unknown' }, { project: null }]) assert.equal(recorded([{ ...identity, ...change }]), null);
  assert.equal(recorded([null]), null);
});

test('reject non-JSON envelopes and explicit nulls', () => {
  assert.deepEqual(parseExtrasReply(Object.assign([], ready)), malformed);
  assert.deepEqual(parseExtrasReply(Object.create(ready)), malformed);
  assert.equal(parseRecordingOutcome({ ...recorded, sampledPriorCount: null }), null);
  assert.equal(parseRecordingOutcome({ version: 1, status: 'unavailable', reason: 'session-ended', detail: null }), null);
});

test('empty collections are valid, one malformed entry invalidates the full payload', () => {
  const slot = { rows: [], values: [], extrema: {}, invalid: false, overflow: false };
  const valid = comparisons => handoff.isComparisonRecord({ loadedFiles: [], loadedComparisons: [], comparisons });
  assert.ok(valid({}));
  assert.ok(valid({ 'a:0': { t: slot } }));
  assert.equal(valid({ 'a:0': { t: slot, other: null } }), false);
  assert.equal(valid({ 'a:0': { t: slot }, 'a:0x': { t: slot } }), false);
  for (const field of ['opaque', 'negativeZero']) assert.equal(valid({ 'a:0': { t: { ...slot, [field]: null } } }), false);
  assert.equal(parseExtrasReply({ ...ready, extras: [{ file: 'a', at: 0, line: null, shift: 1 }] }).status, 'failed');
  for (const status of ['passed', 'failed', 'skip', 'skipped', 'pending', 'todo']) {
    const outcome = { ...recorded, tests: [{ id: 't', name: 'test', file: 'a', status }], sampledPriorCount: 0, sampledPriorKeys: [] };
    assert.deepEqual(parseRecordingOutcome(outcome), outcome);
  }
});

test('a missing reply is pending and a non-JSON reply is terminal', () => {
  assert.equal(handoff.readExtrasReplyFile(import.meta.filename + '.missing'), null);
  assert.deepEqual(handoff.readExtrasReplyFile(import.meta.filename), malformed);
  assert.throws(() => handoff.readExtrasReplyFile(import.meta.filename + '\u0000'), /null bytes/);
});
