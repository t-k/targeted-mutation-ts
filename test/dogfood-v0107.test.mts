import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  extractPlaywrightTimeoutMs,
  formatPlaywrightTimeoutReason,
  resolvePlaywrightTestTimeout,
  resolveTimedOutTestBudget,
} from '../src/playwright-plan.mjs';
import { createPlaywrightConfigWrapper } from '../src/playwright.mjs';

test('New 17: formatPlaywrightTimeoutReason puts the active per-test timeout first when a test times out', () => {
  const configTimeout = formatPlaywrightTimeoutReason(120_000, {
    timeoutSource: 'test',
    testTimeoutMs: 60_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: false,
    testMs: 60_700,
    startedTests: 1,
    completedTests: 1,
    timedOutTest: 'tags.spec.ts > create tag',
  });
  assert.equal(
    configTimeout,
    'Playwright test timed out after 60s (trial limit: 120s, tests: 60.7s, test: "tags.spec.ts > create tag", completed: 1)',
  );

  const cappedTimeout = formatPlaywrightTimeoutReason(30_000, {
    timeoutSource: 'test',
    testTimeoutMs: 28_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: true,
    testMs: 28_100,
    startedTests: 1,
    completedTests: 1,
    timedOutTest: 'tags.spec.ts > slow test',
  });
  assert.equal(
    cappedTimeout,
    'Playwright test timed out after 28s (capped from config 60s, trial limit: 30s, tests: 28.1s, test: "tags.spec.ts > slow test", completed: 1)',
  );

  const trialTimeout = formatPlaywrightTimeoutReason(120_000, {
    timeoutSource: 'trial',
    testTimeoutMs: 60_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: false,
    serverStartMs: 12_000,
    testMs: 108_000,
    startedTests: 2,
    completedTests: 1,
    activeTest: 'tags.spec.ts > second test',
  });
  assert.equal(
    trialTimeout,
    'Playwright timed out after 120s (test timeout: 60s, webServer start: 12.0s, tests: 108.0s, active test: "tags.spec.ts > second test", completed: 1)',
  );

  const globalTimeout = formatPlaywrightTimeoutReason(120_000, {
    timeoutSource: 'global',
    globalTimeoutMs: 90_000,
    testMs: 90_100,
    startedTests: 2,
    completedTests: 1,
  });
  assert.equal(
    globalTimeout,
    'Playwright global timeout reached after 90s (trial limit: 120s, tests: 90.1s, completed: 1)',
  );
});

test('New 17: resolveTimedOutTestBudget avoids misreporting another project cap on multi-project configs', () => {
  const timeoutPlan = resolvePlaywrightTestTimeout(
    { projects: [{ project: { name: 'short', timeout: 3_000 } }, { project: { name: 'long', timeout: 60_000 } }] },
    [{ project: { name: 'short', timeout: 3_000 } }, { project: { name: 'long', timeout: 60_000 } }],
    30_000,
  );
  assert.equal(timeoutPlan.cappedFromConfig, true);

  // Short project timed out at its own 3s limit: must NOT claim capped from config 60s.
  const shortBudget = resolveTimedOutTestBudget({
    timedOutTestTimeoutMs: 3_000,
    projectConfigTimeoutMs: 3_000,
    trialCeilingMs: 28_000,
    timeoutPlan,
  });
  assert.deepEqual(shortBudget, {
    testTimeoutMs: 3_000,
    configTestTimeoutMs: 3_000,
    testTimeoutCapped: false,
  });

  // Long project timed out at the 28s cap: SHOULD report capped from config 60s.
  const longBudget = resolveTimedOutTestBudget({
    timedOutTestTimeoutMs: 28_000,
    projectConfigTimeoutMs: 60_000,
    trialCeilingMs: 28_000,
    timeoutPlan,
  });
  assert.deepEqual(longBudget, {
    testTimeoutMs: 28_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: true,
  });

  // Per-test override (`test.setTimeout(3000)`) inside a 60s project must NOT claim capped from config 60s.
  const setTimeoutOverride = resolveTimedOutTestBudget({
    timedOutTestTimeoutMs: 3_000,
    projectConfigTimeoutMs: 60_000,
    trialCeilingMs: 28_000,
    timeoutPlan,
  });
  assert.deepEqual(setTimeoutOverride, {
    testTimeoutMs: 3_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: false,
  });

  // Fallback when testCase.timeout is unavailable uses timeoutPlan.
  const fallbackBudget = resolveTimedOutTestBudget({
    timedOutTestTimeoutMs: null,
    projectConfigTimeoutMs: undefined,
    trialCeilingMs: 28_000,
    timeoutPlan,
  });
  assert.deepEqual(fallbackBudget, {
    testTimeoutMs: 28_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: true,
  });
});

test('New 17 (Codex review): extractPlaywrightTimeoutMs, sub-second precision, afterTestTimeout, and duplicate-named projects', async () => {
  // Fixture / hook / teardown timeout error parsing
  assert.equal(
    extractPlaywrightTimeoutMs([{ message: 'Test timeout of 1000ms exceeded while setting up "db".' }]),
    1000,
  );
  assert.equal(
    extractPlaywrightTimeoutMs([{ message: '"beforeAll" hook timeout of 400ms exceeded.' }]),
    400,
  );
  assert.equal(
    extractPlaywrightTimeoutMs([{ message: 'Worker teardown timeout of 1500ms exceeded.' }]),
    1500,
  );
  assert.equal(
    extractPlaywrightTimeoutMs([{ message: 'Fixture "db timeout of 500ms" timeout of 3000ms exceeded during setup.' }]),
    3000,
  );
  assert.equal(
    extractPlaywrightTimeoutMs([{ message: 'Tearing down "db timeout of 500ms" exceeded the test timeout of 3000ms.' }]),
    3000,
  );
  assert.equal(extractPlaywrightTimeoutMs([{ message: 'expect(received).toBe(expected)' }]), null);

  // Sub-second and fractional-second precision (no 0s truncation or false equality)
  const subSecond = formatPlaywrightTimeoutReason(1_000, {
    timeoutSource: 'test',
    testTimeoutMs: 400,
    testMs: 410,
    timedOutTest: 'fast.spec.ts > fixture timeout',
  });
  assert.equal(
    subSecond,
    'Playwright test timed out after 400ms (trial limit: 1s, tests: 0.4s, test: "fast.spec.ts > fixture timeout")',
  );

  const distinctNearSecond = formatPlaywrightTimeoutReason(1_040, {
    timeoutSource: 'test',
    testTimeoutMs: 1_001,
    testMs: 1_005,
  });
  assert.equal(
    distinctNearSecond,
    'Playwright test timed out after 1001ms (trial limit: 1040ms, tests: 1.0s)',
  );

  const fractional = formatPlaywrightTimeoutReason(2_000, {
    timeoutSource: 'test',
    testTimeoutMs: 1_500,
    testMs: 1_520,
  });
  assert.equal(
    fractional,
    'Playwright test timed out after 1.5s (trial limit: 2s, tests: 1.5s)',
  );

  // Trial deadline firing during teardown after a per-test timeout
  const afterTest = formatPlaywrightTimeoutReason(120_000, {
    timeoutSource: 'trial',
    afterTestTimeout: true,
    testTimeoutMs: 60_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: false,
    testMs: 120_000,
    timedOutTest: 'tags.spec.ts > teardown hang',
    completedTests: 1,
  });
  assert.equal(
    afterTest,
    'Playwright timed out after 120s (after test timeout: 60s, tests: 120.0s, test: "tags.spec.ts > teardown hang", completed: 1)',
  );

  // Duplicate-named projects preserve their own tmtConfigTimeoutMs independently
  const dir = mkdtempSync(join(tmpdir(), 'tmt-dup-proj-'));
  const prevWorkspace = process.env.TMT_WORKSPACE;
  const prevCap = process.env.TMT_PW_TEST_TIMEOUT_CAP_MS;
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dup-proj', type: 'module' }));
    writeFileSync(join(dir, 'playwright.config.mjs'), `
export default {
  webServer: { command: 'node server.mjs', url: 'http://127.0.0.1:19998' },
  projects: [
    { name: 'chromium', timeout: 3_000 },
    { name: 'chromium', timeout: 60_000 },
  ],
};
`);
    process.env.TMT_WORKSPACE = realpathSync(dir);
    process.env.TMT_PW_TEST_TIMEOUT_CAP_MS = '28000';
    const wrapper = createPlaywrightConfigWrapper(dir, 'playwright.config.mjs');
    const mod = await import(`${pathToFileURL(wrapper).href}?t=${Date.now()}`);
    const cfg = mod.default;
    assert.equal(cfg.projects[0].metadata.tmtConfigTimeoutMs, 3_000);
    assert.equal(cfg.projects[0].timeout, 3_000);
    assert.equal(cfg.projects[1].metadata.tmtConfigTimeoutMs, 60_000);
    assert.equal(cfg.projects[1].timeout, 28_000);
  } finally {
    if (prevWorkspace === undefined) delete process.env.TMT_WORKSPACE;
    else process.env.TMT_WORKSPACE = prevWorkspace;
    if (prevCap === undefined) delete process.env.TMT_PW_TEST_TIMEOUT_CAP_MS;
    else process.env.TMT_PW_TEST_TIMEOUT_CAP_MS = prevCap;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('New 17: PICT matrix covers all timeoutSource x limit x testDetail x phaseDetail combinations', () => {
  // Generated with PICT from docs.local/coverage-ledger/fix+dogfood-v0107.pict + seed (21 rows).
  const pictRows = [
    ['test', 'config_below_trial', 'timed_out_test', 'tests_only'],
    ['test', 'capped_from_config', 'timed_out_test', 'tests_only'],
    ['test', 'same_as_trial', 'timed_out_test', 'tests_only'],
    ['trial', 'config_below_trial', 'active_test', 'full'],
    ['trial', 'capped_from_config', 'active_test', 'tests_only'],
    ['omitted', 'missing_limit', 'active_test', 'full'],
    ['omitted', 'missing_limit', 'no_test_started', 'tests_only'],
    ['global', 'config_below_trial', 'none', 'tests_only'],
    ['global', 'missing_limit', 'none', 'empty'],
    ['test', 'missing_limit', 'timed_out_test', 'empty'],
    ['test', 'same_as_trial', 'none', 'full'],
    ['trial', 'same_as_trial', 'no_test_started', 'empty'],
    ['omitted', 'config_below_trial', 'no_test_started', 'empty'],
    ['omitted', 'capped_from_config', 'none', 'empty'],
    ['global', 'same_as_trial', 'active_test', 'full'],
    ['test', 'capped_from_config', 'active_test', 'empty'],
    ['omitted', 'capped_from_config', 'no_test_started', 'full'],
    ['trial', 'missing_limit', 'none', 'full'],
    ['global', 'config_below_trial', 'no_test_started', 'empty'],
    ['omitted', 'same_as_trial', 'no_test_started', 'full'],
    ['test', 'capped_from_config', 'timed_out_test', 'full'],
  ];
  const rows = pictRows.map(([timeoutSource, limitRelation, testDetail, phaseDetail]) => ({
    timeoutSource, limitRelation, testDetail, phaseDetail,
  }));
  assert.equal(rows.length, 21);

  for (const row of rows) {
    const trialMs = 120_000;
    const timing: any = {};
    if (row.timeoutSource !== 'omitted') timing.timeoutSource = row.timeoutSource;

    if (row.timeoutSource === 'global') {
      if (row.limitRelation === 'config_below_trial') timing.globalTimeoutMs = 90_000;
      else if (row.limitRelation === 'same_as_trial') timing.globalTimeoutMs = 120_000;
    } else {
      if (row.limitRelation === 'config_below_trial') {
        timing.testTimeoutMs = 60_000;
        timing.configTestTimeoutMs = 60_000;
        timing.testTimeoutCapped = false;
      } else if (row.limitRelation === 'capped_from_config') {
        timing.testTimeoutMs = 28_000;
        timing.configTestTimeoutMs = 60_000;
        timing.testTimeoutCapped = true;
      } else if (row.limitRelation === 'same_as_trial') {
        timing.testTimeoutMs = 120_000;
        timing.configTestTimeoutMs = 120_000;
        timing.testTimeoutCapped = false;
      }
    }

    if (row.testDetail === 'timed_out_test') {
      timing.timedOutTest = 'spec.ts > slow';
      timing.startedTests = 1;
    } else if (row.testDetail === 'active_test') {
      timing.activeTest = 'spec.ts > running';
      timing.startedTests = 1;
    } else if (row.testDetail === 'no_test_started') {
      timing.startedTests = 0;
    }

    if (row.phaseDetail === 'full') {
      timing.serverStopMs = 1_200;
      timing.serverStartMs = 3_400;
      timing.testMs = 60_500;
      timing.completedTests = 1;
      timing.cleanupMs = 800;
    } else if (row.phaseDetail === 'tests_only') {
      timing.testMs = 60_500;
    }

    const reason = formatPlaywrightTimeoutReason(trialMs, timing);

    // Check headline matches the effective limit
    if (row.timeoutSource === 'test' && row.limitRelation !== 'missing_limit') {
      const expectedSec = row.limitRelation === 'config_below_trial' ? 60
        : row.limitRelation === 'capped_from_config' ? 28 : 120;
      assert.ok(
        reason.startsWith(`Playwright test timed out after ${expectedSec}s`),
        `row=${JSON.stringify(row)} got=${reason}`,
      );
      if (row.limitRelation === 'capped_from_config') {
        assert.match(reason, /capped from config 60s/);
      }
      if (expectedSec !== 120) {
        assert.match(reason, /trial limit: 120s/);
      } else {
        assert.doesNotMatch(reason, /trial limit:/);
      }
    } else if (row.timeoutSource === 'global' && row.limitRelation !== 'missing_limit') {
      const expectedSec = row.limitRelation === 'config_below_trial' ? 90 : 120;
      assert.ok(
        reason.startsWith(`Playwright global timeout reached after ${expectedSec}s`),
        `row=${JSON.stringify(row)} got=${reason}`,
      );
      if (expectedSec !== 120) {
        assert.match(reason, /trial limit: 120s/);
      } else {
        assert.doesNotMatch(reason, /trial limit:/);
      }
    } else {
      assert.ok(
        reason.startsWith('Playwright timed out after 120s'),
        `row=${JSON.stringify(row)} got=${reason}`,
      );
    }

    // Check test detail formatting
    if (row.testDetail === 'timed_out_test') assert.match(reason, /test: "spec\.ts > slow"/);
    else if (row.testDetail === 'active_test') assert.match(reason, /active test: "spec\.ts > running"/);
    else if (row.testDetail === 'no_test_started') assert.match(reason, /no test started/);

    // Check phase detail formatting
    if (row.phaseDetail === 'full') {
      assert.match(reason, /server stop: 1\.2s/);
      assert.match(reason, /webServer start: 3\.4s/);
      assert.match(reason, /tests: 60\.5s/);
      assert.match(reason, /completed: 1/);
      assert.match(reason, /cleanup: 0\.8s/);
    } else if (row.phaseDetail === 'tests_only') {
      assert.match(reason, /tests: 60\.5s/);
    }
  }
});
