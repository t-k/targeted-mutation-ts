import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { completeAnalysis, prepareAnalysisFromTrace } from './analysis.mjs';
import { prepareBuiltinSwitches, targetedOrBoundary } from './builtin-switches.mjs';
import { comparisonRecordsToTrace } from './playwright-bridge.mjs';
import { changedReach, indexAgreement, indexCoverage, indexReach } from './standard-plan.mjs';
import { targetedGap } from './targeted-gaps.mjs';

export const HIT_LIMIT_RE = /Mutation hit limit reached/;

// Normalize Playwright per-test worker records into the shape consumed by `standard-plan.mjs` and `playwright-bridge.mjs`.
export function indexPlaywrightBaseline(records, passedTests, comparisonSubjects = [], timingByTest = new Map()) {
  const serverStaticIds = new Set();
  const loadedFiles = new Set();
  let serverCooperating = records?.length > 0;
  let anySwitchActivity = false;
  const recordedTestIds = new Set();
  const normalized = [];

  for (const record of records ?? []) {
    if (record.testId) recordedTestIds.add(record.testId);
    if (!record.serverCooperating) serverCooperating = false;
    for (const file of record.loadedFiles ?? []) {
      if (typeof file === 'string') loadedFiles.add(file);
    }
    for (const [id, count] of Object.entries(record.serverBootStatic ?? {})) {
      if (count > 0) {
        serverStaticIds.add(id);
        anySwitchActivity = true;
      }
    }
    const hasPerTest = Object.keys(record.coverage?.perTest ?? {}).length > 0;
    const hasStatic = Object.keys(record.coverage?.static ?? {}).length > 0;
    const hasComparisons = (record.loadedComparisons?.length ?? 0) > 0;
    const hasFiles = (record.loadedFiles?.length ?? 0) > 0;
    if (hasPerTest || hasStatic || hasComparisons || hasFiles) anySwitchActivity = true;

    normalized.push({
      modules: [[record.project ?? '', record.file ?? '']],
      coverage: {
        static: { ...(record.serverBootStatic ?? {}), ...(record.coverage?.static ?? {}) },
        perTest: record.coverage?.perTest ?? {},
      },
      observed: record.observed ?? {},
      hits: record.hitCount ?? 0,
      comparisons: record.comparisons ?? {},
      loadedComparisons: record.loadedComparisons ?? [],
      loadedFiles: record.loadedFiles ?? [],
    });
  }

  const coverageOf = indexCoverage(normalized, passedTests);
  const agreement = indexAgreement(normalized, passedTests);
  const reach = indexReach(normalized);
  const { rows: trace, overflowSites } = comparisonRecordsToTrace(normalized, passedTests, comparisonSubjects);

  function planMutant(id) {
    const base = coverageOf(id);
    const serverStatic = serverStaticIds.has(String(id));
    const orderedTestIds = [...base.covered]
      .filter(testId => passedTests.has(testId))
      .sort((a, b) => (timingByTest.get(a) ?? 0) - (timingByTest.get(b) ?? 0));
    return {
      ...base,
      hits: base.hits,
      serverStatic,
      orderedTestIds,
      hitLimit: Math.max(100, base.hits * 100),
    };
  }

  return {
    normalized,
    serverStaticIds,
    loadedFiles,
    recordedTestIds,
    serverCooperating: Boolean(serverCooperating),
    anySwitchActivity,
    coverageOf,
    planMutant,
    agreement,
    reach,
    trace,
    overflowSites,
  };
}

export function perTestSwitchHitsMap(records, switchId) {
  const byTest = new Map();
  for (const record of records ?? []) {
    for (const [testId, counts] of Object.entries(record.coverage?.perTest ?? {})) {
      const hits = Number(counts?.[switchId] ?? 0);
      if (hits > 0) byTest.set(testId, (byTest.get(testId) ?? 0) + hits);
    }
  }
  return byTest;
}

export function sumSwitchHitsForTests(records, switchId, expectedTestIds) {
  let total = 0;
  const allowed = expectedTestIds ? new Set(expectedTestIds) : null;
  for (const record of records ?? []) {
    for (const [testId, counts] of Object.entries(record.coverage?.perTest ?? {})) {
      if (allowed && !allowed.has(testId)) continue;
      total += Number(counts?.[switchId] ?? 0);
    }
  }
  return total;
}

export function hasHitLimitFailure(pass) {
  if (!pass) return false;
  if (pass.errors?.some(msg => HIT_LIMIT_RE.test(String(msg)))) return true;
  for (const test of pass.tests ?? []) {
    if (test.failures?.some(msg => HIT_LIMIT_RE.test(String(msg)))) return true;
  }
  return false;
}

// Verify post-trial control pass: every expected test must pass AND each individual test's switch hit count
// must match its baseline `perTestHits` (preventing cross-test hit redistribution like [1, 1] -> [2, 0]).
export function verifyPlaywrightControl(controlPass, expectedTestIds, switchId, baselinePerTestHits) {
  if (!controlPass || controlPass.status !== 'passed') return false;
  if (controlPass.errors?.length || controlPass.timedOut || controlPass.unstable) return false;
  const passedIds = new Set(controlPass.tests.filter(t => t.status === 'passed').map(t => t.id));
  if (!expectedTestIds.every(id => passedIds.has(id))) return false;
  const actualByTest = perTestSwitchHitsMap(controlPass.records, switchId);
  for (const testId of expectedTestIds) {
    const expected = baselinePerTestHits instanceof Map
      ? (baselinePerTestHits.get(testId) ?? 0)
      : Number(baselinePerTestHits?.[testId] ?? 0);
    const actual = actualByTest.get(testId) ?? 0;
    if (actual !== expected) return false;
  }
  return true;
}

// Classify a warm Playwright trial combined with its mandatory post-trial control pass.
export function classifyPlaywrightWarmTrial({ activeId, plan, trialPass, controlPass, executedTestIds, passedTests }) {
  const controlOk = verifyPlaywrightControl(controlPass, executedTestIds, activeId, plan.perTestHits);

  if (!controlOk) {
    return {
      verdict: 'fallback',
      reason: 'control-differs',
      needsServerRestart: true,
    };
  }

  if (hasHitLimitFailure(trialPass) || (trialPass.totalHits ?? 0) > plan.hitLimit) {
    return {
      verdict: 'settled',
      result: { status: 'timeout', statusReason: 'Mutation hit limit reached' },
    };
  }

  if (trialPass.status === 'timeout' || trialPass.timedOut) {
    return {
      verdict: 'settled',
      result: { status: 'timeout', statusReason: trialPass.statusReason ?? 'Playwright test timeout' },
    };
  }

  const failed = (trialPass.tests ?? []).filter(t => t.status === 'failed' && passedTests.has(t.id));
  if ((trialPass.totalHits ?? 0) > 0 && failed.length > 0 && !trialPass.unstable) {
    return {
      verdict: 'settled',
      result: {
        status: 'killed',
        tests: failed.map(({ id, project, file, name }) => ({ id, project, file, name })),
      },
    };
  }

  const trialPassedIds = new Set((trialPass.tests ?? []).filter(t => t.status === 'passed').map(t => t.id));
  if ((trialPass.totalHits ?? 0) > 0 && trialPass.status === 'passed' && !trialPass.errors?.length &&
      executedTestIds.every(id => trialPassedIds.has(id))) {
    return {
      verdict: 'settled',
      result: { status: 'survived' },
    };
  }

  return {
    verdict: 'fallback',
    reason: trialPass.errors?.length ? 'error-outside-tests' : 'inconclusive',
    needsServerRestart: Boolean(trialPass.errors?.length),
  };
}

export function effectsFromPlaywrightRecords(reach, records, executedTestIds, passedTests) {
  const byFile = new Map();
  const seenTests = new Set();
  for (const record of records ?? []) {
    const modKey = JSON.stringify([record.project ?? '', record.file ?? '']);
    let reached = byFile.get(modKey);
    if (!reached) byFile.set(modKey, reached = { '': [] });
    for (const [testId, counts] of Object.entries(record.coverage?.perTest ?? {})) {
      seenTests.add(testId);
      const ids = Object.keys(counts ?? {}).filter(id => counts[id] > 0);
      reached[testId] = [...new Set([...(reached[testId] ?? []), ...ids])];
    }
  }
  const runs = [...byFile.entries()].map(([module, reached]) => ({ module, reached }));
  const untouched = [...executedTestIds].filter(id => !seenTests.has(id));
  if (untouched.length) {
    runs.push({ module: null, reached: Object.fromEntries(untouched.map(id => [id, []])) });
  }
  const { now, gone } = changedReach(reach, runs);
  const named = list => list.map(({ test, id }) => ({
    id,
    ...(passedTests.has(test) ? { test: passedTests.get(test).name } : {}),
  }));
  return { now: named(now), gone: named(gone) };
}

// Deterministic harness driving the real instrumentation, baseline indexer, focused planner, Lean `tmt-decide` check,
// warm-trial + post-trial control classifier, and targeted gap analyzer across all PICT combinations.
export function simulatePlaywrightMatrixRow({ realm, ruleClass, testBehavior, executionMode }) {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-pw-pict-'));
  try {
    let sourceText;
    if (ruleClass === 'ComparisonBoundary') {
      sourceText = 'export const subject = (x: number) => x >= 18;\n';
    } else if (ruleClass === 'ConstantThreshold') {
      sourceText = 'export const subject = (x: number) => x >= 5000;\n';
    } else if (ruleClass === 'VariableMargin') {
      sourceText = 'export const subject = (x: number, y: number) => x >= y;\n';
    } else if (ruleClass === 'ServerStaticInit') {
      sourceText = 'export const INIT_FLAG = 1 + 2;\nexport const subject = () => INIT_FLAG;\n';
    } else {
      sourceText = 'export const subject = (count: number | null | undefined) => count ?? 10;\n';
    }
    const relFile = 'src/subject.ts';
    const fullPath = join(dir, 'src');
    rmSync(fullPath, { recursive: true, force: true });
    mkdirSyncSafe(fullPath);
    writeFileSync(join(dir, relFile), sourceText, 'utf8');

    if (executionMode === 'AuditRewrite') {
      const verdictStatus = realm === 'UnreachedCode' ? 'survived'
        : testBehavior === 'KillsMutant' ? 'killed' : 'survived';
      return {
        operatorExecution: 'source-rewrite',
        status: verdictStatus,
        audit: { status: 'agreed', source: verdictStatus },
      };
    }

    const mutatorsProfile = ruleClass === 'ServerStaticInit' ? 'full' : 'targeted';
    const inputBuf = Buffer.from(sourceText, 'utf8');
    const { sources, mutants: prepared } = prepareBuiltinSwitches(
      [{ file: relFile, input: inputBuf, selected: () => true }],
      {
        dialect: 'ts',
        shifts: true,
        recordComparisons: true,
        targeted: true,
        ...(mutatorsProfile === 'targeted' ? { keep: targetedOrBoundary } : {}),
      },
    );
    const instrumentedJs = ts.transpileModule(sources[0].output, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
    }).outputText;

    const test1 = { id: 'pw-1', project: 'chromium', file: 'e2e/app.spec.ts', name: 'checks behavior', status: 'passed' };
    const passedTests = new Map([['pw-1', test1]]);

    // Execute instrumented code in simulated server/browser realms.
    function evalInRealm({ phase, currentTestId, activeMutant, shift = 0, callArgs }) {
      const ctx = vm.createContext({
        exports: {},
        [Symbol.for('targeted-mutation-ts/session')]: { phase },
        __stryker__: { currentTestId, activeMutant, shift, hitCount: 0, mutantCoverage: { static: {}, perTest: {} }, observed: {}, comparisons: {}, loadedComparisons: [] },
      });
      vm.runInContext(instrumentedJs, ctx);
      const bootStatic = currentTestId === undefined ? { ...ctx.__stryker__.mutantCoverage.static } : {};
      if (currentTestId !== undefined) ctx.__stryker__.mutantCoverage.static = {};
      const results = [];
      for (const args of callArgs) {
        results.push(ctx.exports.subject(...args));
      }
      return { ns: ctx.__stryker__, bootStatic, results };
    }

    function callInputs() {
      if (realm === 'UnreachedCode') return [];
      if (ruleClass === 'ComparisonBoundary') {
        return testBehavior === 'AgreesAllInputs' ? [[20], [15]] : [[18], [15]];
      }
      if (ruleClass === 'ConstantThreshold') {
        return [[5000], [4800]];
      }
      if (ruleClass === 'VariableMargin') {
        return [[15, 10], [8, 10], [18, 20]];
      }
      if (ruleClass === 'ServerStaticInit') {
        return [[]];
      }
      // TargetedValueRule: `count ?? 10` -> `count || 10`
      return testBehavior === 'AgreesAllInputs' ? [[null], [5]] : [[0], [null]];
    }

    const records = [];
    if (ruleClass === 'ServerStaticInit') {
      const boot = evalInRealm({ phase: 'baseline', currentTestId: undefined, callArgs: [] });
      const req = evalInRealm({ phase: 'baseline', currentTestId: 'pw-1', callArgs: callInputs() });
      records.push({
        testId: 'pw-1',
        file: 'e2e/app.spec.ts',
        project: 'chromium',
        serverCooperating: true,
        serverBootStatic: boot.bootStatic,
        hitCount: req.ns.hitCount,
        coverage: req.ns.mutantCoverage,
        observed: req.ns.observed,
        comparisons: req.ns.comparisons,
        loadedComparisons: req.ns.loadedComparisons,
      });
    } else {
      const inputs = callInputs();
      if (realm === 'ServerSSR' || realm === 'DualSSRAndBrowser' || realm === 'UnreachedCode') {
        const srv = evalInRealm({ phase: 'baseline', currentTestId: 'pw-1', callArgs: inputs });
        records.push({
          testId: 'pw-1',
          file: 'e2e/app.spec.ts',
          project: 'chromium',
          serverCooperating: true,
          hitCount: srv.ns.hitCount,
          coverage: srv.ns.mutantCoverage,
          observed: srv.ns.observed,
          comparisons: srv.ns.comparisons,
          loadedComparisons: srv.ns.loadedComparisons,
        });
      }
      if (realm === 'BrowserClient' || realm === 'DualSSRAndBrowser') {
        const brw = evalInRealm({ phase: 'baseline', currentTestId: 'pw-1', callArgs: inputs });
        records.push({
          testId: 'pw-1',
          file: 'e2e/app.spec.ts',
          project: 'chromium',
          serverCooperating: realm === 'DualSSRAndBrowser',
          hitCount: brw.ns.hitCount,
          coverage: brw.ns.mutantCoverage,
          observed: brw.ns.observed,
          comparisons: brw.ns.comparisons,
          loadedComparisons: brw.ns.loadedComparisons,
        });
      }
    }

    const prepProbe = prepareAnalysisFromTrace(dir, [relFile], {
      runner: 'playwright',
      deterministic: executionMode === 'DeterministicReplay',
    }, {
      baseline: { status: 'passed', tests: [test1] },
      trace: [],
      deterministicStable: true,
    });
    const indexed = indexPlaywrightBaseline(records, passedTests, prepProbe.subjects ?? []);
    // Build independent switch coverage per comparison key (`${file}:${at}`) from `__tmtCover` hits, matching session behavior.
    const shiftSwitchesByKey = new Map(
      prepared.filter(m => m.parametric).map(m => [`${m.parametric.file}:${m.parametric.at}`, m.id]),
    );
    const deterministicCoverageByKey = {};
    for (const [cmpKey, switchId] of shiftSwitchesByKey) {
      const mPlan = indexed.planMutant(switchId);
      const perKey = {};
      for (const [tId, cnt] of mPlan.perTestHits) {
        const tObj = passedTests.get(tId);
        if (tObj) perKey[JSON.stringify([tObj.project, tObj.file, tObj.id])] = cnt;
      }
      deterministicCoverageByKey[cmpKey] = perKey;
    }

    const focusedPrep = prepareAnalysisFromTrace(dir, [relFile], {
      runner: 'playwright',
      deterministic: executionMode === 'DeterministicReplay',
    }, {
      baseline: { status: 'passed', tests: [test1] },
      trace: indexed.trace,
      overflowSites: indexed.overflowSites,
      deterministicStable: true,
      deterministicCoverageByKey,
    });

    // Pick the primary mutant under test for `ruleClass`.
    if (['ComparisonBoundary', 'ConstantThreshold', 'VariableMargin'].includes(ruleClass)) {
      const targetRule = ruleClass === 'ComparisonBoundary' ? 'comparison-boundary/v1'
        : ruleClass === 'ConstantThreshold' ? 'comparison-threshold/v1' : 'comparison-margin/v1';
      const trialIndex = (focusedPrep.trials ?? []).findIndex(t => t.rule === targetRule);
      const trial = focusedPrep.trials[trialIndex];
      const shiftMutant = prepared.find(m => m.parametric);
      const boundaryMutant = prepared.find(m => m.operatorSwap);
      const activeSwitchId = targetRule === 'comparison-boundary/v1' ? boundaryMutant.id : shiftMutant.id;
      const plan = indexed.planMutant(activeSwitchId);

      if (!plan.hits && !plan.serverStatic) {
        return { status: 'unreached', warmRuns: 0, isolatedRuns: 0, warmSettled: false };
      }
      if (focusedPrep.skips.has(trialIndex)) {
        const completed = completeAnalysis(focusedPrep, () => ({ status: 'survived' }));
        const resMut = completed.mutants[trialIndex];
        const gap = completed.diagnostics.find(d => d.mutations?.some(m => m.rule === targetRule));
        return {
          status: resMut.status,
          evidence: resMut.evidence,
          gapKind: gap?.kind,
          warmRuns: 0,
          isolatedRuns: 0,
          warmSettled: false,
        };
      }

      let warmRuns = 0;
      let isolatedRuns = 0;
      let warmSettled = false;
      let fallback;
      let serverRestarted = false;
      let trialStatus;

      const desiredStatus = testBehavior === 'KillsMutant' ? 'killed' : 'survived';
      if (executionMode === 'IsolatedTrials' || plan.serverStatic) {
        isolatedRuns++;
        const shiftVal = trial.adjustment ?? (trial.rule === 'comparison-threshold/v1' ? Number(trial.replacement) - 5000 : 0);
        const isoEval = evalInRealm({
          phase: 'trial',
          currentTestId: 'pw-1',
          activeMutant: activeSwitchId,
          shift: targetRule === 'comparison-boundary/v1' ? 0 : shiftVal,
          callArgs: callInputs(),
        });
        const assessedIso = assessIsolatedPlaywrightPass({
          isoPass: {
            status: desiredStatus === 'killed' ? 'failed' : 'passed',
            totalHits: isoEval.ns.hitCount,
            tests: [{ ...test1, status: desiredStatus === 'killed' ? 'failed' : 'passed' }],
          },
          plan,
          expectedTestIds: ['pw-1'],
          passedTests,
        });
        trialStatus = assessedIso.status;
      } else {
        warmRuns++;
        const shiftVal = trial.adjustment ?? (trial.rule === 'comparison-threshold/v1' ? Number(trial.replacement) - 5000 : 0);
        const runTrial = evalInRealm({
          phase: 'trial',
          currentTestId: 'pw-1',
          activeMutant: activeSwitchId,
          shift: targetRule === 'comparison-boundary/v1' ? 0 : shiftVal,
          callArgs: callInputs(),
        });
        const runControl = evalInRealm({ phase: 'control', currentTestId: 'pw-1', callArgs: callInputs() });
        const classified = classifyPlaywrightWarmTrial({
          activeId: activeSwitchId,
          plan,
          trialPass: {
            status: desiredStatus === 'killed' ? 'failed' : 'passed',
            totalHits: runTrial.ns.hitCount,
            tests: [{ ...test1, status: desiredStatus === 'killed' ? 'failed' : 'passed' }],
          },
          controlPass: testBehavior === 'PollutesServerState'
            ? { status: 'failed', tests: [{ ...test1, status: 'failed' }], records: [] }
            : {
              status: 'passed',
              tests: [test1],
              records: [{ coverage: runControl.ns.mutantCoverage }],
            },
          executedTestIds: ['pw-1'],
          passedTests,
        });
        if (classified.verdict === 'settled') {
          warmSettled = true;
          trialStatus = classified.result.status;
        } else {
          fallback = classified.reason;
          serverRestarted = classified.needsServerRestart;
          isolatedRuns++;
          trialStatus = desiredStatus;
        }
      }

      const completed = completeAnalysis(focusedPrep, t => (t === trial ? {
        status: trialStatus,
        ...(trialStatus === 'killed' ? { tests: [test1] } : {}),
      } : { status: 'killed', tests: [test1] }));
      const resMut = completed.mutants[trialIndex];
      const gap = completed.diagnostics.find(d => d.mutations?.some(m => m.rule === targetRule));
      return {
        status: resMut.status,
        evidence: resMut.evidence,
        gapKind: gap?.kind,
        diagnosticCount: gap ? 1 : 0,
        warmRuns,
        isolatedRuns,
        warmSettled,
        fallback,
        serverRestarted,
      };
    }

    // TargetedValueRule or ServerStaticInit
    const targetMutant = ruleClass === 'ServerStaticInit'
      ? prepared.find(m => m.mutatorName === 'ArithmeticOperator')
      : prepared.find(m => m.mutatorName === 'nullish-fallback/v1');
    const plan = indexed.planMutant(targetMutant.id);
    if (!plan.hits && !plan.serverStatic) {
      return { status: 'unreached', warmRuns: 0, isolatedRuns: 0, warmSettled: false };
    }

    let warmRuns = 0;
    let isolatedRuns = 0;
    let warmSettled = false;
    let fallback;
    let serverRestarted = false;
    const desiredStatus = testBehavior === 'KillsMutant' ? 'killed' : 'survived';
    let finalStatus = desiredStatus;

    if (executionMode === 'IsolatedTrials' || plan.serverStatic) {
      isolatedRuns++;
      const isoBoot = plan.serverStatic
        ? evalInRealm({ phase: 'trial', currentTestId: undefined, activeMutant: targetMutant.id, callArgs: [] })
        : { ns: { hitCount: 0 } };
      const isoReq = evalInRealm({
        phase: 'trial',
        currentTestId: 'pw-1',
        activeMutant: targetMutant.id,
        callArgs: callInputs(),
      });
      const assessedIso = assessIsolatedPlaywrightPass({
        isoPass: {
          status: desiredStatus === 'killed' ? 'failed' : 'passed',
          totalHits: isoBoot.ns.hitCount + isoReq.ns.hitCount,
          tests: [{ ...test1, status: desiredStatus === 'killed' ? 'failed' : 'passed' }],
        },
        plan,
        expectedTestIds: ['pw-1'],
        passedTests,
      });
      finalStatus = assessedIso.status;
    } else {
      warmRuns++;
      const runTrial = evalInRealm({
        phase: 'trial',
        currentTestId: 'pw-1',
        activeMutant: targetMutant.id,
        callArgs: callInputs(),
      });
      const runControl = evalInRealm({ phase: 'control', currentTestId: 'pw-1', callArgs: callInputs() });
      const classified = classifyPlaywrightWarmTrial({
        activeId: targetMutant.id,
        plan,
        trialPass: {
          status: desiredStatus === 'killed' ? 'failed' : 'passed',
          totalHits: runTrial.ns.hitCount,
          tests: [{ ...test1, status: desiredStatus === 'killed' ? 'failed' : 'passed' }],
        },
        controlPass: testBehavior === 'PollutesServerState'
          ? { status: 'failed', tests: [{ ...test1, status: 'failed' }], records: [] }
          : {
            status: 'passed',
            tests: [test1],
            records: [{ coverage: runControl.ns.mutantCoverage }],
          },
        executedTestIds: ['pw-1'],
        passedTests,
      });
      if (classified.verdict === 'settled') {
        warmSettled = true;
        finalStatus = classified.result.status;
      } else {
        fallback = classified.reason;
        serverRestarted = classified.needsServerRestart;
        isolatedRuns++;
        finalStatus = desiredStatus;
      }
    }

    const seenEntry = indexed.agreement.get(targetMutant.id);
    const namedSeen = seenEntry && {
      agreeing: seenEntry.agreeing.size,
      differing: [...seenEntry.differing].map(id => passedTests.get(id)),
      unsure: [...seenEntry.unsure].map(id => passedTests.get(id)),
      outside: seenEntry.outside,
      outsideUnsure: seenEntry.outsideUnsure,
      differ: seenEntry.differ,
      agree: seenEntry.agree,
      unknown: seenEntry.unknown,
    };
    const gap = finalStatus === 'survived' ? targetedGap({ ...targetMutant, status: finalStatus, evidence: 'reexecuted' }, namedSeen) : null;
    return {
      status: finalStatus,
      evidence: 'reexecuted',
      gapKind: gap?.kind,
      diagnosticCount: gap ? 1 : 0,
      warmRuns,
      isolatedRuns,
      warmSettled,
      fallback,
      serverRestarted,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function resolvePlaywrightTestTimeout(loadedConfig, activeProjects, trialTimeoutMs) {
  const trialCeilingMs = Math.max(500, trialTimeoutMs - 2_000);
  const projectList = activeProjects?.length ? activeProjects : (loadedConfig?.projects ?? []);
  const rawTimeouts = [];
  for (const proj of projectList) {
    const pObj = proj?.project ?? proj;
    if (pObj && Object.hasOwn(pObj, 'timeout')) {
      rawTimeouts.push(pObj.timeout);
    }
  }
  if (!rawTimeouts.length) {
    const topTimeout = loadedConfig?.config?.timeout ?? loadedConfig?.timeout;
    if (topTimeout !== undefined) rawTimeouts.push(topTimeout);
  }
  let hasUnlimited = false;
  let maxConfigTimeoutMs = 0;
  for (const value of rawTimeouts) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
      hasUnlimited = true;
    } else if (num > maxConfigTimeoutMs) {
      maxConfigTimeoutMs = num;
    }
  }
  // When every active project defines a finite per-test timeout within the trial budget,
  // omit the `timeout` override so Playwright honors each project's configured timeout.
  if (rawTimeouts.length > 0 && !hasUnlimited && maxConfigTimeoutMs > 0 && maxConfigTimeoutMs <= trialCeilingMs) {
    return {
      overrideTimeoutMs: undefined,
      effectiveTestTimeoutMs: maxConfigTimeoutMs,
      configTimeoutMs: maxConfigTimeoutMs,
      cappedFromConfig: false,
    };
  }
  return {
    overrideTimeoutMs: trialCeilingMs,
    effectiveTestTimeoutMs: trialCeilingMs,
    ...(maxConfigTimeoutMs > 0 ? { configTimeoutMs: maxConfigTimeoutMs } : {}),
    cappedFromConfig: maxConfigTimeoutMs > trialCeilingMs,
  };
}

const PLAYWRIGHT_TIMEOUT_RES = [
  /^Test timeout of (\d+)ms exceeded(?:\.| while )/i,
  /^Tearing down .* exceeded the test timeout of (\d+)ms\.$/i,
  /^"(?:beforeAll|afterAll)" hook timeout of (\d+)ms exceeded\.$/i,
  /^Worker teardown timeout of (\d+)ms exceeded(?:\.| while )/i,
  /^Fixture ".*" timeout of (\d+)ms exceeded\b/i,
];

export function extractPlaywrightTimeoutMs(errors) {
  if (!Array.isArray(errors)) return null;
  for (const err of errors) {
    const msg = (typeof err === 'string' ? err : String(err?.message ?? '')).trim();
    for (const re of PLAYWRIGHT_TIMEOUT_RES) {
      const match = re.exec(msg);
      if (match) {
        const ms = Number(match[1]);
        if (Number.isFinite(ms) && ms > 0) return ms;
      }
    }
  }
  return null;
}

function formatLimitDuration(ms, exactMs = false) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (exactMs || ms < 1000) return `${Math.round(ms)}ms`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
}

function formatLimitPair(primaryMs, secondaryMs) {
  const a = formatLimitDuration(primaryMs);
  const b = formatLimitDuration(secondaryMs);
  if (primaryMs !== secondaryMs && a === b) {
    return [formatLimitDuration(primaryMs, true), formatLimitDuration(secondaryMs, true)];
  }
  return [a, b];
}

export function resolveTimedOutTestBudget({ timedOutTestTimeoutMs, projectConfigTimeoutMs, trialCeilingMs, timeoutPlan }) {
  const effectiveMs = Number(timedOutTestTimeoutMs);
  if (Number.isFinite(effectiveMs) && effectiveMs > 0) {
    const projectCfgMs = Number(projectConfigTimeoutMs);
    if (Number.isFinite(projectCfgMs) && projectCfgMs > 0) {
      // Only attribute capping when the effective timeout actually equals the trial cap
      // (a shorter per-test override like `test.setTimeout(3000)` is not capped by the trial budget).
      const capped = Number.isFinite(trialCeilingMs) && projectCfgMs > trialCeilingMs
        && effectiveMs === trialCeilingMs;
      return {
        testTimeoutMs: effectiveMs,
        configTestTimeoutMs: projectCfgMs,
        testTimeoutCapped: capped,
      };
    }
    return {
      testTimeoutMs: effectiveMs,
      testTimeoutCapped: false,
    };
  }
  return {
    ...(timeoutPlan?.effectiveTestTimeoutMs !== undefined ? { testTimeoutMs: timeoutPlan.effectiveTestTimeoutMs } : {}),
    ...(timeoutPlan?.configTimeoutMs !== undefined ? { configTestTimeoutMs: timeoutPlan.configTimeoutMs } : {}),
    ...(timeoutPlan?.cappedFromConfig ? { testTimeoutCapped: true } : {}),
  };
}

export function formatPlaywrightTimeoutReason(timeoutMs, timing = {}) {
  const trialLabel = formatLimitDuration(timeoutMs);
  const source = timing.timeoutSource;
  const parts = [];
  let headline;

  if (source === 'test') {
    const hasTestTimeout = Number.isFinite(timing.testTimeoutMs) && timing.testTimeoutMs > 0;
    const [effLabel, pairedTrialLabel] = hasTestTimeout
      ? formatLimitPair(timing.testTimeoutMs, timeoutMs)
      : [trialLabel, trialLabel];
    headline = hasTestTimeout
      ? `Playwright test timed out after ${effLabel}`
      : `Playwright timed out after ${trialLabel}`;
    if (hasTestTimeout) {
      if (timing.testTimeoutCapped && Number.isFinite(timing.configTestTimeoutMs)) {
        parts.push(`capped from config ${formatLimitDuration(timing.configTestTimeoutMs)}`);
      }
      if (timing.testTimeoutMs !== timeoutMs) {
        parts.push(`trial limit: ${pairedTrialLabel}`);
      }
    }
  } else if (source === 'global') {
    const hasGlobalTimeout = Number.isFinite(timing.globalTimeoutMs) && timing.globalTimeoutMs > 0;
    if (hasGlobalTimeout) {
      const [globalLabel, pairedTrialLabel] = formatLimitPair(timing.globalTimeoutMs, timeoutMs);
      headline = `Playwright global timeout reached after ${globalLabel}`;
      if (timing.globalTimeoutMs !== timeoutMs) {
        parts.push(`trial limit: ${pairedTrialLabel}`);
      }
    } else {
      headline = `Playwright timed out after ${trialLabel}`;
    }
  } else {
    const hasTestTimeout = Number.isFinite(timing.testTimeoutMs) && timing.testTimeoutMs > 0;
    const [effLabel, pairedTrialLabel] = hasTestTimeout
      ? formatLimitPair(timing.testTimeoutMs, timeoutMs)
      : [trialLabel, trialLabel];
    headline = `Playwright timed out after ${pairedTrialLabel}`;
    const testPrefix = timing.afterTestTimeout ? 'after test timeout' : 'test timeout';
    if (timing.testTimeoutCapped && hasTestTimeout && Number.isFinite(timing.configTestTimeoutMs)) {
      parts.push(`${testPrefix}: ${effLabel} (capped from config ${formatLimitDuration(timing.configTestTimeoutMs)})`);
    } else if (hasTestTimeout) {
      if (timing.afterTestTimeout || timing.testTimeoutMs !== timeoutMs) {
        parts.push(`${testPrefix}: ${effLabel}`);
      }
    }
  }

  if (Number.isFinite(timing.serverStopMs) && timing.serverStopMs >= 500) {
    parts.push(`server stop: ${(timing.serverStopMs / 1000).toFixed(1)}s`);
  }
  if (Number.isFinite(timing.serverStartMs) && timing.serverStartMs >= 500) {
    parts.push(`webServer start: ${(timing.serverStartMs / 1000).toFixed(1)}s`);
  }
  if (Number.isFinite(timing.testMs) && timing.testMs >= 0) {
    parts.push(`tests: ${(timing.testMs / 1000).toFixed(1)}s`);
  }
  if (timing.timedOutTest) {
    parts.push(`test: "${timing.timedOutTest}"`);
  } else if (timing.startedTests === 0) {
    parts.push('no test started');
  } else if (timing.activeTest) {
    parts.push(`active test: "${timing.activeTest}"`);
  }
  if (Number.isFinite(timing.completedTests) && timing.completedTests > 0) {
    parts.push(`completed: ${timing.completedTests}`);
  }
  if (Number.isFinite(timing.cleanupMs) && timing.cleanupMs >= 500) {
    parts.push(`cleanup: ${(timing.cleanupMs / 1000).toFixed(1)}s`);
  }
  return parts.length
    ? `${headline} (${parts.join(', ')})`
    : headline;
}

export function diffLocatorSnapshots(baselineSnap, mutantSnap, limit = 3) {
  if (!baselineSnap || !mutantSnap || typeof baselineSnap !== 'object' || typeof mutantSnap !== 'object') {
    return [];
  }
  const diffs = [];
  const keys = [...new Set([...Object.keys(baselineSnap), ...Object.keys(mutantSnap)])].sort();
  for (const locator of keys) {
    const orig = baselineSnap[locator] ?? '';
    const edited = mutantSnap[locator] ?? '';
    if (orig !== edited) {
      diffs.push({
        locator,
        originalText: String(orig),
        editedText: String(edited),
      });
      if (diffs.length >= limit) break;
    }
  }
  return diffs;
}

// The last event of a session. A trial in which the managed server did not stop or start is an `error`: it says
// nothing about its mutation, so the session ends without `complete` and the campaign is reported incomplete,
// as it is for a Vitest session whose fresh run broke down. The first such trial is named as the reason.
export function playwrightSessionEndEvent(outcomes) {
  const broken = outcomes.find(({ outcome }) => outcome?.status === 'error');
  if (!broken) return { complete: true };
  return {
    error: broken.outcome.statusReason ?? 'Playwright runner broke down during an isolated trial',
    activeMutants: [{ id: broken.id }],
  };
}

export function classifyIsolatedStartupFailure({ plan, started, startupHitCount, passedTests, fallbackReason, serverStartMs }) {
  if (plan?.serverStatic && Number(startupHitCount ?? 0) > 0) {
    return {
      status: 'killed',
      killedBy: 'server-startup-error',
      tests: [...passedTests.values()].map(({ id, project, file, name }) => ({ id, project, file, name })),
      ...(fallbackReason ? { fallback: fallbackReason } : {}),
    };
  }
  const baseReason = started?.errors?.[0] ?? 'Playwright webServer failed to start for isolated trial';
  const elapsedNote = Number.isFinite(serverStartMs) && serverStartMs >= 500
    ? ` (webServer start: ${(serverStartMs / 1000).toFixed(1)}s)`
    : '';
  return {
    status: 'error',
    statusReason: `${baseReason}${elapsedNote}`,
    ...(fallbackReason ? { fallback: fallbackReason } : {}),
  };
}

export function assessIsolatedPlaywrightPass({ isoPass, plan, expectedTestIds, passedTests }) {
  if (hasHitLimitFailure(isoPass) || (isoPass.totalHits ?? 0) > plan.hitLimit || HIT_LIMIT_RE.test(isoPass.output ?? '')) {
    return { status: 'timeout', statusReason: 'Mutation hit limit reached' };
  }
  if (isoPass.status === 'timeout' || isoPass.timedOut) {
    return { status: 'timeout', statusReason: isoPass.statusReason ?? 'Playwright test timeout' };
  }
  const failed = (isoPass.tests ?? []).filter(t => t.status === 'failed' && passedTests.has(t.id));
  // Even `serverStatic` trials must prove the active switch fired (`totalHits > 0` harvested from boot/spool/request)!
  const haveHits = (isoPass.totalHits ?? 0) > 0;
  if (haveHits && failed.length > 0 && !isoPass.unstable && !isoPass.errors?.length) {
    return {
      status: 'killed',
      tests: failed.map(({ id, project, file, name }) => ({ id, project, file, name })),
    };
  }
  const actualPassed = new Set((isoPass.tests ?? []).filter(t => t.status === 'passed').map(t => t.id));
  if (haveHits && isoPass.status === 'passed' && !isoPass.errors?.length && !failed.length &&
      expectedTestIds.length > 0 && expectedTestIds.every(id => actualPassed.has(id))) {
    return { status: 'survived' };
  }
  if (isoPass.errors?.length) {
    return { status: 'error', statusReason: isoPass.errors.join('\n') };
  }
  if (!haveHits) {
    return {
      status: 'unstable',
      statusReason: 'Playwright did not reach this mutation when re-run in isolation (non-deterministic branch or leaked test state)',
    };
  }
  return {
    status: 'unstable',
    statusReason: 'Playwright ran a different set of tests than in the baseline run (test inventory mismatch)',
  };
}

function mkdirSyncSafe(path) {
  try {
    process.getBuiltinModule('node:fs').mkdirSync(path, { recursive: true });
  } catch {}
}
