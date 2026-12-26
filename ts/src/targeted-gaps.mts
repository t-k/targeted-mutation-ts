// What a surviving edit of the targeted rules says about the tests. The recording run noted, per test, whether
// the edit would have given the same value as the original after evaluating the same operands.
// No test in which it would not: the input that tells the two apart is missing. Otherwise the tests that had
// such an input passed all the same, so an assertion is missing.
import { targetedRules } from './targeted-rules.mjs';
import type { ByteSpan, DiagnosticRecord, SourceLocation } from './types.mjs';

// What the rule that proposed an edit noted about it (see `builtin-mutations.mts`).
interface TargetedMeta {
  operator?: string;
  form?: string;
  boolean?: boolean;
  left?: string;
  right?: string;
  rightText?: string;
  differsFor?: string;
  subject?: string;
  pureOperands?: boolean;
  pureRight?: boolean;
  rightFalsy?: string;
  possibleFalsy?: string[];
  collectionFallback?: boolean;
  key?: string;
  boundKind?: string;
  pruned?: string;
  argName?: string;
  nonNegativeArg?: boolean;
  leftSpan?: ByteSpan;
  rightSpan?: ByteSpan;
  strictEquality?: boolean;
  equivalenceHint?: string;
  equivalenceReason?: string;
  guardExpression?: string;
  exit?: string;
  // The option an edit leaves out, as it is written.
  option?: string;
  // The edit gives a falsy value of another type than the written falsy one.
  unfit?: boolean;
}

interface FullDiagnosticMeta {
  kind?: string;
  left?: string;
  expression?: string;
  target?: string;
  truthMode?: number;
}

interface GapMutant {
  id: string;
  mutatorName: string;
  status?: string;
  location?: SourceLocation;
  original?: string;
  replacement?: string;
  edit?: ByteSpan;
  evidence?: string;
  source?: unknown;
  targeted?: TargetedMeta;
  fullDiagnostic?: FullDiagnosticMeta;
}

interface GapTest {
  id?: string;
  project?: string;
  file?: string;
  name?: string;
}

// What the recording run saw of one edit, with the tests named. `agreeing` counts tests.
interface SeenAgreement {
  agreeing?: number;
  differing: GapTest[];
  unsure?: GapTest[];
  outside?: unknown;
  outsideUnsure?: unknown;
  differ?: unknown[];
  agree?: unknown[];
  unknown?: unknown[];
  realCopy?: unknown;
  nonArray?: unknown;
  nonPlain?: unknown;
  absorbed?: unknown;
  sameValueSkip?: unknown;
  valueDiffer?: unknown;
}

export interface GapDiagnostic extends DiagnosticRecord {
  collectionFallback?: boolean;
  site?: string;
  expression?: string;
  missing?: string;
  advice?: string;
  uncertain?: boolean;
  tests?: GapTest[];
  outsideTests?: boolean;
  reachedBy?: number;
  example?: { operands: unknown[] };
  observed?: { operands: unknown[] };
  equivalenceHint?: string;
  equivalenceReason?: string;
  ignoreSelector?: string;
  // The edit had nothing to say about the tests: it is listed as ignored for this reason and is no gap.
  inapplicable?: string;
}

// Every profile keeps its own mutant type, and `seen` arrives as session JSON; the fields read here are the same.
interface MutantInput {
  id?: string;
  status?: string;
  [key: string]: unknown;
}

const clip = (text: unknown): string => {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > 60 ? line.slice(0, 57) + '...' : line;
};

const rules = targetedRules;

// An edit that says nothing about the tests when no evaluation had the operand its rule is about. The probe marks
// those evaluations (`nonSequence`, `nonPlain`) and the others (`sequence`, `realCopy`).
export const regExpSearchReason = 'The searched value is a regular expression: with the g flag replace and replaceAll do the same, and without it replaceAll always throws';
const plainIndexReason = 'No test passes a sequence (array, string, or typed array) to this index expression';
const unfitReason = 'Only the type of the value changes (such as false for an empty text), and both values are falsy';
const mapReason = 'No test calls this get on a Map, so there is no entry to ask for with has';
const prototypeReason = 'Every tested object has no prototype or is asked for an index, so in and Object.hasOwn give the same';

const OBSERVATION_INAPPLICABLE_REASONS = new Set([regExpSearchReason, plainIndexReason, mapReason, prototypeReason]);

export function isObservationInapplicableReason(reason: string | undefined): boolean {
  return typeof reason === 'string' && (OBSERVATION_INAPPLICABLE_REASONS.has(reason) || /^No test /.test(reason));
}

export function inapplicableReason(targeted: TargetedMeta | undefined): string | undefined {
  switch (targeted?.operator) {
    case 'idx0': return plainIndexReason;
    case 'replace':
    case 'replaceAll': return regExpSearchReason;
    case 'get': return mapReason;
    case 'in': return prototypeReason;
    default: return undefined;
  }
}
// What to assert where no recording can say which input is missing.
const advice: Record<string, string> = {
  [rules.awaited]: 'the tests pass when this call is not waited for: assert on what it has done before what follows it goes on',
  [rules.cleanupDropped]: 'the tests pass when this finally cleanup call is skipped: assert that the resource or state is cleaned up after the try block finishes or throws',
  [rules.copy]: 'the tests pass when this copy is the original itself: assert that the original is unchanged after the copy is changed, or that the two are not the same object',
  iterableCopy: 'the tests pass when this iterable is not converted to an array: assert that the result is an array (Array.isArray(...)) or use array operations on it',
  spreadCoercion: 'the tests pass when this object spread is replaced by its source directly: assert on the resulting plain object properties, prototype, or nullish handling',
};
// For which numbers two ways of rounding differ.
const roundingDiffers: Record<string, string> = { 'floor trunc': 'negative and not a whole number (-0.5)', 'ceil trunc': 'positive and not a whole number (0.5)',
  'floor round': 'a number that rounds up (1.5, -1.5)', 'ceil round': 'a number that rounds down (1.4, -1.6)',
  'round trunc': 'a number that rounds away from zero (1.5, -1.6)', 'ceil floor': 'not a whole number (0.5)' };
const roundingDiffersNonNeg: Record<string, string> = { 'floor round': 'a number that rounds up (1.5)', 'ceil round': 'a number that rounds down (1.4)',
  'round trunc': 'a number that rounds away from zero (1.5)' };

function missingInput({ operator, form, boolean, left, right: rightExpr, rightText, differsFor, subject, pureRight, rightFalsy, possibleFalsy, key, boundKind, pruned, argName, nonNegativeArg, exit }: TargetedMeta, expression: unknown, rule: string, replacement: unknown): string {
  const side = '`' + clip(left) + '`';
  if (rule === rules.spreadDrop) return `a test in which \`${clip(left)}.${key}\` is missing or differs from its updated value`;
  if (rule === rules.prefixSubstring) {
    return `a test in which ${side} contains the ${operator === 'startsWith' ? 'prefix somewhere other than the start' : 'suffix somewhere other than the end'}`;
  }
  if (rule === rules.replaceMultiplicity && form === 'dropGlobal') return `a test in which the pattern matches at least twice in ${side}`;
  if (rule === rules.replaceMultiplicity) return `a test in which ${side} contains the searched text more than once`;
  if (rule === rules.clampBound) {
    return `a test in which the value ${boundKind === 'upper' ? 'exceeds the upper' : 'falls below the lower'} clamp bound of \`${clip(expression)}\``;
  }
  if (rule === rules.literalSetPrune) return `a test in which \`${clip(argName)}\` is ${pruned}`;
  if (rule === rules.mergePrecedence) return `a test in which ${side} and \`${clip(rightExpr)}\` share a key with different values`;
  if (rule === rules.quantifierSwap) return `a test in which ${side} is empty or has elements where the predicate gives both true and false`;
  if (rule === rules.regexAnchor) return `a test in which \`${clip(argName)}\` matches without the ${form === 'dropStart' ? 'leading `^`' : 'trailing `$`'} anchor`;
  if (rule === rules.optionDrop) return `a test in which the option \`${key}\` of ${side} is not undefined`;
  if (rule === rules.guardOutcome) return `a test in which ${side} is truthy, so the early ${exit} runs`;
  if (rule === rules.catchPath) {
    return operator === 'promiseCatch' ? `a test in which ${side} rejects, so the \`.catch()\` handler runs`
      : `a test in which ${left === 'try' ? 'the `try` block' : side} throws, so the catch block runs`;
  }
  if (rule === rules.ownKey) {
    return operator === 'in' ? `a test in which ${side} names a property that \`${clip(rightExpr)}\` only inherits (such as "constructor")`
      : `a test in which \`${clip(expression)}\` finds an entry whose value is falsy (undefined, null, false, 0 or '')`;
  }
  if (rule === rules.arithmetic) return `a test in which \`${clip(expression)}\` is not \`${clip(replacement)}\``;
  if (rule === rules.order) return `a test in which ${side} holds numbers whose order as text is not their order as numbers (9 and 10)`;
  if (rule === rules.extreme) return `a test in which the two arguments of \`${clip(expression)}\` differ`;
  if (rule === rules.rounding) {
    const pairKey = [operator, form].sort().join(' ');
    const desc = (nonNegativeArg && roundingDiffersNonNeg[pairKey]) || roundingDiffers[pairKey];
    return `a test in which ${side} is ${desc}`;
  }
  if (rule === rules.ends) {
    return operator!.startsWith('find') ? `a test in which ${side} has two or more elements`
      : operator!.endsWith('ndexOf') ? `a test in which ${side} holds the searched value more than once`
        : `a test in which ${side} has two or more elements and the first is not the last`;
  }
  if (form === 'true' || form === 'false') return `a test in which \`${clip(expression)}\` is ${form === 'true' ? 'false' : 'true'}`;
  if (form === 'loose' || form === 'strict' || form === 'other') return `a test in which \`${clip(subject)}\` is ${differsFor}`;
  if (form === 'or' || form === 'nullish') {
    const allFalsy = ['0', '0n', "''", 'false', 'NaN'];
    const baseValues: string[] = Array.isArray(possibleFalsy) && possibleFalsy.length ? possibleFalsy : allFalsy;
    const formatList = (values: string[]) => values.length === 1
      ? values[0]
      : `${values.slice(0, -1).join(', ')} or ${values.at(-1)}`;
    if (rightFalsy) {
      const filtered = baseValues.filter(value => value !== rightFalsy);
      const values = filtered.length
        ? filtered
        : baseValues.length === 1 && baseValues[0] === '0' && rightFalsy === '0'
          ? ['-0']
          : allFalsy.filter(value => value !== rightFalsy);
      return `a test in which ${side} is ${formatList(values)}`;
    }
    const condition = boolean === true ? 'the right side is truthy' : "not the right side's value";
    return `a test in which ${side} is ${formatList(baseValues)} and ${condition}`;
  }
  const takesRight = ({ '&&': 'truthy', '||': 'falsy', '??': 'null or undefined' } as Record<string, string>)[operator!];
  if (form === 'left') return `a test in which ${side} is ${({ '&&': 'falsy', '||': 'truthy', '??': 'neither null nor undefined' } as Record<string, string>)[operator!]}`;
  if (operator === '??' && pureRight && rightText !== undefined && rightText.trim() !== 'undefined' &&
      !(boolean && ['false', '0', '0n', "''", '""', '``', 'null'].includes(rightText.trim()))) {
    return `a test in which ${side} is null or undefined so the fallback \`${clip(rightText)}\` is used`;
  }
  const kept = ({ '&&': 'true', '||': 'false', '??': 'undefined' } as Record<string, string>)[operator!];
  const right = boolean ? (operator === '&&' ? 'falsy' : 'truthy') : `not ${kept}`;
  return `a test in which ${side} is ${takesRight} and the right side is ${right}`;
}

export function fullBuiltinGap(mutantInput: MutantInput, seenInput: unknown): GapDiagnostic | null {
  const mutant = mutantInput as MutantInput & GapMutant;
  const seen = seenInput as SeenAgreement | null | undefined;
  if (!mutant.fullDiagnostic || mutant.status !== 'survived' || !seen) return null;
  const meta = mutant.fullDiagnostic;
  const common = {
    site: mutant.id,
    location: mutant.location,
    rule: mutant.mutatorName,
    expression: mutant.original,
    mutations: [{
      rule: mutant.mutatorName,
      edit: mutant.edit,
      replacement: mutant.replacement,
      evidence: mutant.evidence,
      ...(mutant.original !== undefined ? { original: mutant.original } : {}),
    }],
  };
  if (seen.differing?.length || seen.outside) {
    return {
      kind: 'ASSERTION GAP',
      ...common,
      tests: seen.differing ?? [],
      ...(seen.outside ? { outsideTests: true } : {}),
      ...(seen.differ ? { example: { operands: seen.differ } } : {}),
    };
  }
  if (!seen.agreeing) return null;
  if (meta.kind === 'optional-chaining') {
    return {
      kind: 'INPUT GAP',
      ...common,
      reachedBy: seen.agreeing,
      missing: `a test in which \`${clip(meta.left)}\` is null or undefined`,
      ...(seen.agree ? { observed: { operands: seen.agree } } : {}),
    };
  }
  if (meta.kind === 'condition') {
    if ((meta.truthMode ?? 1) === 0) {
      return {
        kind: 'INPUT GAP',
        ...common,
        reachedBy: seen.agreeing,
        missing: `a test in which \`${clip(meta.expression)}\` is not \`${meta.target}\``,
        ...(seen.agree ? { observed: { operands: seen.agree } } : {}),
      };
    }
    const needed = meta.target === 'true' ? 'falsy' : 'truthy';
    return {
      kind: 'INPUT GAP',
      ...common,
      reachedBy: seen.agreeing,
      missing: `a test in which \`${clip(meta.expression)}\` is ${needed}`,
      ...(seen.agree ? { observed: { operands: seen.agree } } : {}),
    };
  }
  return null;
}

// `"sets a session cookie" passes without httpOnly: true`
function withoutOption({ option, left }: TargetedMeta, tests: GapTest[]): string {
  const names = tests.map(test => test.name).filter(name => name !== undefined);
  const who = !names.length ? 'every test' : `"${clip(names[0])}"${names.length > 1 ? ` and ${names.length - 1} more` : ''}`;
  const verb = names.length > 1 ? 'pass' : 'passes';
  return `${who} ${verb} without \`${clip(option)}\`: assert on what \`${clip(left)}\` does with it`;
}

export function targetedGap(mutantInput: MutantInput, seenInput: unknown): GapDiagnostic | null {
  const mutant = mutantInput as MutantInput & GapMutant;
  const seen = seenInput as SeenAgreement | null | undefined;
  if (!mutant.targeted || mutant.status !== 'survived' || (!seen && mutant.targeted.form !== 'dropGlobal' && !advice[mutant.mutatorName])) return null;
  const baseRule = String(mutant.mutatorName ?? '').replace(/\/v\d+$/, '');
  const colSuffix = Number.isInteger(mutant.location?.column) && mutant.location!.column > 0
    ? `@${mutant.location!.column}`
    : '';
  const observedDiff = Boolean(seen && (
    (Array.isArray(seen.differ) ? seen.differ.length > 0 : Boolean(seen.differ)) ||
    (Array.isArray(seen.differing) && seen.differing.length > 0) ||
    Boolean(seen.outside) ||
    Boolean(seen.valueDiffer)
  ));
  const useEquivalenceHint = Boolean(mutant.targeted?.equivalenceHint) && !observedDiff;
  const autoIgnoreSelector = useEquivalenceHint && baseRule
    ? (mutant.targeted?.form ? `${baseRule}${colSuffix}:${mutant.targeted.form}` : `${baseRule}${colSuffix}`)
    : undefined;
  const common = {
    site: mutant.id, location: mutant.location, rule: mutant.mutatorName, expression: mutant.original,
    ...(mutant.targeted.collectionFallback ? { collectionFallback: true } : {}),
    ...(mutant.mutatorName === 'ignored-operand/v1' && mutant.targeted?.form === 'left' && Array.isArray(mutant.targeted.leftSpan) ? {
      leftSpan: mutant.targeted.leftSpan,
      logicalOperator: mutant.targeted.operator,
    } : {}),
    ...(mutant.mutatorName === 'ignored-operand/v1' && mutant.targeted.form === 'right' ? {
      operandForm: 'right' as const,
      ...(Array.isArray(mutant.targeted.rightSpan) ? { rightSpan: mutant.targeted.rightSpan } : {}),
      logicalOperator: mutant.targeted.operator,
    } : {}),
    ...(mutant.mutatorName === 'equality-constant/v1' && (mutant.targeted?.form === 'true' || mutant.targeted?.form === 'false') ? {
      ...(mutant.targeted.pureOperands === true ? { pureOperands: true } : {}),
      ...(mutant.targeted.strictEquality === true ? { strictEquality: true } : {}),
      constantForm: mutant.targeted.form as 'true' | 'false',
    } : {}),
    ...(useEquivalenceHint ? {
      equivalenceHint: mutant.targeted.equivalenceHint,
      equivalenceReason: mutant.targeted.equivalenceReason,
      ...(autoIgnoreSelector ? { ignoreSelector: autoIgnoreSelector } : {}),
    } : {}),
    mutations: [{ rule: mutant.mutatorName, edit: mutant.edit, replacement: mutant.replacement, evidence: mutant.evidence,
      ...(mutant.source ? { source: mutant.source } : {}) }],
  };
  if (mutant.mutatorName === rules.copy) {
    const note = seen && !seen.realCopy && seen.nonArray ? advice.iterableCopy
      : seen && !seen.realCopy && seen.nonPlain ? advice.spreadCoercion
        : advice[rules.copy];
    return { kind: 'ASSERTION GAP', ...common, advice: note };
  }
  if (mutant.targeted.form === 'dropGlobal') {
    const missing = missingInput(mutant.targeted, mutant.original, mutant.mutatorName, mutant.replacement);
    return { kind: 'INPUT GAP', ...common, uncertain: true, missing,
      advice: `add ${missing} or assert the full replacement result` };
  }
  if (!seen) return { kind: 'ASSERTION GAP', ...common, advice: advice[mutant.mutatorName] };
  const inapplicable = seen.nonPlain && !seen.realCopy && !seen.differing.length && !seen.outside ? inapplicableReason(mutant.targeted) : undefined;
  if (inapplicable) return { kind: 'INPUT GAP', ...common, inapplicable };
  if (seen.differing.length || seen.outside) {
    if (seen.sameValueSkip && !seen.valueDiffer) {
      const baseMissing = missingInput(mutant.targeted, mutant.original, mutant.mutatorName, mutant.replacement);
      return { kind: 'INPUT GAP', ...common, missing: baseMissing, uncertain: true, tests: seen.differing,
        ...(seen.outside ? { outsideTests: true } : {}),
        ...(seen.differ ? { example: { operands: seen.differ } } : {}) };
    }
    if (mutant.targeted.unfit) return { kind: 'INPUT GAP', ...common, inapplicable: unfitReason };
    return { kind: 'ASSERTION GAP', ...common, tests: seen.differing, ...(seen.outside ? { outsideTests: true } : {}),
      ...(mutant.mutatorName === rules.optionDrop ? { advice: withoutOption(mutant.targeted, seen.differing) } : {}),
      ...(seen.differ ? { example: { operands: seen.differ } } : {}) };
  }
  if (useEquivalenceHint && mutant.mutatorName === 'ignored-operand/v1' && mutant.targeted.form === 'right') {
    return { kind: 'INPUT GAP', ...common, reachedBy: seen.agreeing };
  }
  const baseMissing = missingInput(mutant.targeted, mutant.original, mutant.mutatorName, mutant.replacement);
  const missing = seen.absorbed && mutant.targeted.guardExpression
    ? `${baseMissing} and decides \`${clip(mutant.targeted.guardExpression)}\``
    : baseMissing;
  // Where the recording could not work the edit out (a search callback, an object among the operands), the
  // tests may have the input already and only lack the assertion.
  if (seen.unsure?.length || seen.outsideUnsure) {
    return { kind: 'INPUT GAP', ...common, missing, uncertain: true, tests: seen.unsure ?? [], ...(seen.outsideUnsure ? { outsideTests: true } : {}),
      ...(seen.unknown ? { example: { operands: seen.unknown } } : {}) };
  }
  return { kind: 'INPUT GAP', ...common, reachedBy: seen.agreeing, missing, ...(seen.agree ? { observed: { operands: seen.agree } } : {}) };
}
