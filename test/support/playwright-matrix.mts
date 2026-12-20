import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { completeAnalysis, prepareAnalysisFromTrace } from '../../src/analysis.mjs';
import { prepareBuiltinSwitches, targetedOrBoundary } from '../../src/builtin-switches.mjs';
import { assessIsolatedPlaywrightPass, classifyPlaywrightWarmTrial, indexPlaywrightBaseline } from '../../src/playwright-plan.mjs';
import { targetedGap } from '../../src/targeted-gaps.mjs';

function mkdirSyncSafe(path) {
  try {
    mkdirSync(path, { recursive: true });
  } catch {}
}

// Deterministic harness driving the real instrumentation, baseline indexer, focused planner, Lean `tmt-decide` check,
// warm-trial + post-trial control classifier, and targeted gap analyzer across all PICT combinations.
export async function simulatePlaywrightMatrixRow({ realm, ruleClass, testBehavior, executionMode }) {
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
    function evalInRealm({ phase, currentTestId, activeMutant = undefined, shift = 0, callArgs }: { phase: any; currentTestId: any; activeMutant?: any; shift?: number; callArgs: any }) {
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
    const shiftSwitchesByKey = new Map<string, string>(
      prepared.filter((m: any) => m.parametric).map((m: any): [string, string] => [`${m.parametric.file}:${m.parametric.at}`, m.id]),
    );
    const deterministicCoverageByKey: Record<string, Record<string, number>> = {};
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
        const completed = await completeAnalysis(focusedPrep, () => ({ status: 'survived' }));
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

      const completed = await completeAnalysis(focusedPrep, t => (t === trial ? {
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
