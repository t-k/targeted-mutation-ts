import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlanningWaitGrant, planningWaitBudgetMs } from '../src/session-deadline.mjs';

test('each planning wait grants once, even during reentry or a route change', () => {
  const amounts = [];
  const grant = ms => {
    amounts.push(ms);
    first('fallback');
  };
  const first = createPlanningWaitGrant(grant, 123);
  first('recorded');
  first('fallback');
  createPlanningWaitGrant(grant, 123)('fallback');
  assert.deepEqual(amounts, [600_000, 600_000]);
  assert.equal(planningWaitBudgetMs('fallback', 0), 600_000);
  assert.equal(planningWaitBudgetMs('fallback', -1), 600_000);
});
