import { createHash, randomUUID } from 'node:crypto';
import { verdict } from './analysis.mjs';
import { matchTmtIgnoreDetail, tmtIgnoreDirectives, tmtIgnoreLineSymbol } from './baseline.mjs';
import { sep } from 'node:path';
import { inParallel } from './in-parallel.mjs';

const isValue = (value: any): boolean => value === null || ['string', 'boolean'].includes(typeof value) || (Number.isFinite(value) && !Object.is(value, -0));
const nonempty = (value: any): value is string => typeof value === 'string' && value.trim().length > 0;

// Plans name files with `/` or the native separator; the selection, the snapshots and the test results use the
// native one.
const nativePath = (file: any, separator: string): any => separator === '/' || typeof file !== 'string' ? file : file.replaceAll('/', separator);

export function prepareContracts(
  specification: any,
  selection: Map<string, (line: number) => boolean>,
  snapshots: Map<string, string>,
  { discovered = false, separator = sep }: { discovered?: boolean; separator?: string } = {},
): any[] {
  if (specification === null || typeof specification !== 'object' || !Array.isArray(specification.witnessPlans)) {
    throw new Error('Expected a specification with a witnessPlans array');
  }
  if (specification.witnessPlans.length > 32) throw new Error('At most 32 witness plans can be verified in one run');
  const names = new Set<string>();
  return specification.witnessPlans.flatMap((written: any, index: number) => {
    const plan = written && typeof written === 'object' ? { ...written, testFile: nativePath(written.testFile, separator),
      edits: Array.isArray(written.edits) ? written.edits.map((edit: any) => edit && typeof edit === 'object' ? { ...edit, file: nativePath(edit.file, separator) } : edit) : written.edits } : written;
    if (!plan || ![plan.name, plan.requirement, plan.testFile, plan.seedTest, plan.observe].every(nonempty) ||
        !isValue(plan.expected) || !isValue(plan.alternate) || Object.is(plan.expected, plan.alternate) ||
        !Array.isArray(plan.edits) || ![1, 2].includes(plan.edits.length) || names.has(plan.name)) {
      throw new Error(`Invalid witness plan ${index + 1}`);
    }
    names.add(plan.name);
    for (const edit of plan.edits) {
      if (!edit || !nonempty(edit.file) || !Number.isSafeInteger(edit.line) || edit.line < 1 ||
          !nonempty(edit.original) || /[\r\n\u2028\u2029]/.test(edit.original) ||
          typeof edit.replacement !== 'string' || edit.replacement === edit.original) {
        throw new Error(`Invalid source edit in witness plan ${plan.name}`);
      }
    }
    if (!plan.edits.every((edit: any) => selection.get(edit.file)?.(edit.line))) return [];
    const edits = plan.edits.map((edit: any) => {
      const file = snapshots.get(edit.file);
      if (file === undefined) throw new Error(`Source unavailable for witness plan ${plan.name}: ${edit.file}`);
      const lines = file.split(/(\r\n|[\r\n\u2028\u2029])/);
      const line = lines[(edit.line - 1) * 2];
      const lineStart = lines.slice(0, (edit.line - 1) * 2).join('').length;
      const first = discovered ? edit.start - lineStart : line?.indexOf(edit.original) ?? -1;
      if (first < 0 || (discovered ? !Number.isSafeInteger(first) || line?.slice(first, first + edit.original.length) !== edit.original
        : first !== line.lastIndexOf(edit.original))) {
        throw new Error(`Expected one exact source edit match in ${edit.file}:${edit.line}`);
      }
      const start = lineStart + first;
      return { ...edit, start, end: start + edit.original.length, column: first + 1 };
    });
    if (edits.length === 2 && edits[0].file === edits[1].file &&
        edits[0].start < edits[1].end && edits[1].start < edits[0].end) {
      throw new Error(`Overlapping source edits in witness plan ${plan.name}`);
    }
    const id = createHash('sha256').update(JSON.stringify([plan.name, edits])).digest('hex');
    return [{ ...plan, id, edits }];
  });
}

export function confirmsContract(status: string, seedPassed: boolean, singletons: { status: string; seedFailed: boolean }[], checked: boolean): boolean {
  return status === 'survived' && seedPassed && singletons.every(result => result.status === 'killed' && result.seedFailed) && checked;
}

// A plan's report entry before any trial has settled it.
export function unevaluatedContract({ id, edits, name }: any, snapshots: Map<string, string>): any {
  const scope = edits.map((edit: any) => {
    const source = snapshots.get(edit.file) ?? '';
    return { ...edit, start: Buffer.byteLength(source.slice(0, edit.start)), end: Buffer.byteLength(source.slice(0, edit.end)) };
  });
  return {
    id,
    rule: edits.length === 2 ? 'paired-source/v1' : 'contract-source/v1',
    name,
    edits: scope,
    location: {
      file: scope[0].file,
      line: scope[0].line,
      ...(scope[0].column !== undefined ? { column: scope[0].column } : {}),
      start: scope[0].start,
      end: scope[0].end,
    },
    status: 'unevaluated',
  };
}

export async function evaluateContracts(
  plans: any[],
  attempt: (...args: any[]) => Promise<any>,
  baseline: any,
  snapshots: Map<string, string>,
  verifyAppend: (...args: any[]) => Promise<any>,
  report: any,
  concurrency: number = 1,
  options: any = {},
): Promise<void> {
  const testFiles = new Set(baseline.tests.map((test: any) => test.file));
  const auditIgnores = options['audit-ignores'] === true;
  const ignoreDirectivesByFile = new Map<string, any>();
  const directivesFor = (file: string): any => {
    if (ignoreDirectivesByFile.has(file)) return ignoreDirectivesByFile.get(file);
    const source = snapshots.get(file);
    const parsed = source !== undefined ? tmtIgnoreDirectives(source) : new Map();
    ignoreDirectivesByFile.set(file, parsed);
    return parsed;
  };
  const unevaluated = (plan: any) => unevaluatedContract(plan, snapshots);
  const interrupted = () => `Interrupted by signal (${options.signal.reason || 'SIGTERM'})`;
  // Once the signal is aborted no further plan starts a trial; those left are reported as not evaluated. The check
  // sits right before the first trial (no await before it), so ignored plans and plans without a seed keep their
  // outcomes, which need no trial.
  const skip = (plan: any) => ({ result: { ...unevaluated(plan), statusReason: interrupted() } });
  const evaluated = await inParallel(plans, concurrency, async (plan: any): Promise<any> => {
    const { id, edits, seedTest, testFile, expected, alternate, requirement, observe, expectation, borrowedFrom, observation, connection } = plan;
    const result = unevaluated(plan);
    const { rule } = result;
    const seeds = baseline.tests.filter((test: any) => test.file === testFile && test.name === seedTest);
    const seed = seeds.length === 1 && seeds[0].status === 'passed' && !seeds[0].retry && !seeds[0].repeats ? seeds[0] : null;
    let ignoredMatch: any = null;
    for (const edit of edits) {
      const hit = matchTmtIgnoreDetail(directivesFor(edit.file), edit.line - 1, rule, {
        ...(edit.column !== undefined ? { column: edit.column } : {}),
        ...(edit.start !== undefined ? { offset: edit.start } : {}),
      });
      if (hit) {
        ignoredMatch = hit;
        break;
      }
    }
    if (ignoredMatch && !auditIgnores) {
      result.status = 'ignored';
      result.evidence = 'ignored';
      result.statusReason = ignoredMatch.reason;
      result[tmtIgnoreLineSymbol] = ignoredMatch.key;
      return { result };
    }
    if (!seed || edits.some((edit: any) => testFiles.has(edit.file)) || !snapshots.has(testFile)) {
      result.statusReason = 'Expected one passing, unmodified seed test';
      return { result };
    }
    if (options.signal?.aborted) return skip(plan);
    // Any of the plan's trials the signal stopped leaves the whole plan unevaluated: a survivor whose follow-up
    // trials were cut short is not evidence either way.
    let cut = false;
    const tracked = async (...args: any[]) => {
      const run = await attempt(...args);
      if (options.signal?.aborted && !['passed', 'failed'].includes(run.status)) cut = true;
      return run;
    };
    const raw = await tracked(edits);
    if (cut) return skip(plan);
    const actualStatus = verdict(raw, baseline);
    if (ignoredMatch && auditIgnores) {
      result.status = 'ignored';
      result.evidence = 'ignored';
      result.statusReason = ignoredMatch.reason;
      result[tmtIgnoreLineSymbol] = ignoredMatch.key;
      result.auditStatus = actualStatus;
      return { result };
    }
    result.status = actualStatus;
    result.evidence = 'reexecuted';
    if (result.status !== 'survived') return { result };
    // One trial at a time, so a plan never holds more than its one parallel slot.
    const singletons: { status: string; seedFailed: boolean }[] = [];
    if (edits.length === 2) {
      for (const edit of edits) {
        const single = await tracked([edit]);
        singletons.push({ status: verdict(single, baseline), seedFailed: !!single.tests?.some((test: any) => test.file === seed.file &&
          test.project === seed.project && test.id === seed.id && test.name === seed.name && test.status === 'failed') });
      }
    }
    if (cut) return skip(plan);
    if (edits.length === 2) result.singletons = singletons;
    if (!confirmsContract(result.status, true, singletons, true)) return { result };

    const suffix = randomUUID().replaceAll('-', '');
    const marker = 'TMT witness ' + suffix;
    const append = { file: testFile, source: `
import { expect as __tmtExpect_${suffix}, it as __tmtIt_${suffix} } from 'vitest';
__tmtIt_${suffix}(${JSON.stringify(marker)}, async () => {
  const actual = await (${observe});
  const isExpected = Object.is(actual, ${JSON.stringify(expected)});
  if (!isExpected && !Object.is(actual, ${JSON.stringify(alternate)})) throw new Error('Unexpected witness result');
  __tmtExpect_${suffix}(isExpected, ${JSON.stringify(marker)}).toBe(true);
});
` };
    const verified = await verifyAppend(tracked, baseline, edits, append, marker, true, false);
    if (cut) return skip(plan);
    if (!verified) return { result };
    return { result, diagnostic: {
      kind: edits.length === 2 ? 'PAIRED MUTATION GAP' : 'STATE ASSERTION GAP',
      site: id, rule, location: result.location, requirement, seed: { file: testFile, test: seedTest },
      borrowedFrom, observation, connection,
      witness: { expression: observe, original: expected, mutant: alternate, expectation: expectation === 'original' ? 'original' : 'specification' },
      suggestedTest: `expect(await (${observe})).toBe(${JSON.stringify(expected)})`,
      verification: { status: 'confirmed', original: 'passed', rewrite: 'failed' },
    } };
  });
  for (const { result, diagnostic } of evaluated) {
    report.mutants.push(result);
    if (diagnostic) report.diagnostics.push(diagnostic);
  }
}
