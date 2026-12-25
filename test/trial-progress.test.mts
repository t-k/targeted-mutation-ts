import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTrialDetail } from '../src/cli-output.mjs';
import { combinedTrialMs } from '../src/session-deadline.mjs';

test('trial progress escapes control characters and accepts older results without timings', () => {
  const location = { file: 'a\r\n\x1b[2J\x9b.ts', line: 3 };
  assert.equal(formatTrialDetail(location, 'timeout', 0), ' (a???[2J?.ts:3 timeout 0ms)');
  assert.equal(formatTrialDetail(location, 'killed', undefined), '');
});

test('isolated duration includes warm work and rounds fractional milliseconds', () => {
  for (const [warm, fresh, fraction] of [[0, 0, 0], [35, 20, 0.6], [0, 20, 0.6], [35, 0, 0.6], [35, 20, 0]]) {
    assert.equal(combinedTrialMs(warm, fresh + fraction), warm + fresh + Number(fraction > 0));
  }
  assert.equal(combinedTrialMs(35, 20.4), 55);
  assert.equal(combinedTrialMs(undefined, -1), 0);
});
