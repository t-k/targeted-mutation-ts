import type TS from 'typescript';
import { loadTypeScript } from './typescript-compiler.mjs';
import type { WitnessProposalEdit, WitnessRule } from './witness-rules.mjs';

const ts: typeof TS = loadTypeScript();

export interface SortConstraint {
  file: string;
  function: string;
  before: string;
  after: string;
  [key: string]: unknown;
}

// The fields of a record, each `number` or `string`.
export interface RecordShape {
  record: Record<string, string>;
}

// `array` is an array of numbers; a list of names is an object with those numeric fields.
export type WitnessShape = 'string' | 'number' | 'array' | string[] | RecordShape | { items: RecordShape };

export interface WitnessParameter {
  name: string;
  shape: WitnessShape;
}

export interface OrderProjection {
  call: TS.Expression;
  field: string;
  separator: string;
}

// A record of the sorted array. Arithmetic only reads the fields declared as `number`.
type SortRow = Record<string, number>;

export function parseSortConstraints(specification: unknown): SortConstraint[] {
  const entries: unknown = (specification as { sortConstraints?: unknown } | null | undefined)?.sortConstraints ?? [];
  if (!Array.isArray(entries) || entries.some((entry: Partial<SortConstraint> | null | undefined) => !entry ||
      ![entry.file, entry.function, entry.before, entry.after].every((value: unknown) => typeof value === 'string' && value.length) ||
      entry.before === entry.after)) throw new Error('Invalid sortConstraints entry');
  return entries;
}

function member(node: TS.Node, receiver: string): string | null {
  return ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.expression) &&
    node.expression.text === receiver ? node.name.text : null;
}

export function orderRules(parameters: WitnessParameter[], expression: TS.Expression, constraints: SortConstraint[]): WitnessRule[] {
  if (!ts.isCallExpression(expression) || expression.questionDotToken || expression.arguments.length !== 1) return [];
  const method = expression.expression;
  if (!ts.isPropertyAccessExpression(method) || method.questionDotToken) return [];
  let array: TS.Expression = method.expression;
  if (method.name.text === 'sort' && ts.isArrayLiteralExpression(array) && array.elements.length === 1 &&
      ts.isSpreadElement(array.elements[0])) array = array.elements[0].expression;
  else if (method.name.text !== 'toSorted') return [];
  if (!ts.isIdentifier(array)) return [];
  const index = parameters.findIndex((parameter: WitnessParameter) => parameter.name === array.text && (parameter.shape as { items?: RecordShape }).items?.record);
  if (index < 0) return [];
  const fields: Record<string, string> = (parameters[index].shape as { items: RecordShape }).items.record;
  if (constraints.some(({ before, after }) => fields[before] !== 'number' || fields[after] !== 'number')) {
    throw new Error('Sort constraints must name numeric fields of the sorted records');
  }
  const comparator = expression.arguments[0];
  if (!ts.isArrowFunction(comparator) || comparator.modifiers?.length || comparator.parameters.length !== 2 ||
      comparator.parameters.some(param => !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken)) return [];
  const [left, right] = comparator.parameters.map(param => (param.name as TS.Identifier).text) as [string, string];
  const body = comparator.body;
  if (!ts.isBinaryExpression(body) || body.operatorToken.kind !== ts.SyntaxKind.MinusToken) return [];
  const ascKey = member(body.left, left);
  const descKey = member(body.left, right);
  const descending = ascKey === null && descKey !== null;
  const originalKey = (descending ? descKey : ascKey) as string | null;
  const expectedRight = descending ? left : right;
  if (originalKey === null || fields[originalKey] !== 'number' || member(body.right, expectedRight) !== originalKey) return [];
  const firstParam = descending ? right : left;
  const secondParam = descending ? left : right;
  return Object.keys(fields).filter(field => fields[field] === 'number' && field !== originalKey).map(alternate => ({
    rule: 'substitute-sort-key/v1', node: body, replacement: `${firstParam}.${alternate} - ${secondParam}.${alternate}`,
    order: true, constraints,
    propose(args: unknown[], fixture?: { projection?: OrderProjection | null }): WitnessProposalEdit[] {
      const rows = args[index] as SortRow[];
      // Without a projection the field is undefined, which the check below rejects.
      const { field, separator } = (fixture!.projection ?? {}) as OrderProjection;
      if (!Object.hasOwn(fields, field) || field === originalKey || field === alternate || rows.length < 2 || rows.length > 16 ||
          new Set(rows.map(row => String(row[field]))).size !== rows.length ||
          rows.some(row => constraints.some(({ before, after }) => row[before] > row[after]))) return [];
      const output = (key: string, records: SortRow[]) => records.toSorted((a, b) => descending ? b[key] - a[key] : a[key] - b[key]).map(row => row[field]).join(separator);
      const seed = output(originalKey, rows);
      const proposals: WitnessProposalEdit[] = [];
      for (const [at, row] of rows.entries()) {
        for (const other of rows) {
          if (other === row || other[originalKey] === row[originalKey]) continue;
          const next = other[alternate] + Math.sign(other[originalKey] - row[originalKey]);
          if (!Number.isSafeInteger(next) || next === row[alternate]) continue;
          const modified: SortRow = { ...row, [alternate]: next };
          if (constraints.some(({ before, after }) => modified[before] > modified[after])) continue;
          const changed = rows.with(at, modified);
          const mutant = output(alternate, changed);
          if (mutant !== seed) proposals.push({ path: [index, at, alternate], next, original: seed, mutant });
        }
      }
      return proposals;
    },
  }));
}

export function orderProjection(node: TS.Node): OrderProjection | null {
  if (!ts.isCallExpression(node) || node.questionDotToken || node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0])) return null;
  const join = node.expression;
  if (!ts.isPropertyAccessExpression(join) || join.questionDotToken || join.name.text !== 'join' || !ts.isCallExpression(join.expression)) return null;
  const map = join.expression;
  if (map.questionDotToken || !ts.isPropertyAccessExpression(map.expression) || map.expression.questionDotToken ||
      map.expression.name.text !== 'map' || map.arguments.length !== 1) return null;
  const callback = map.arguments[0];
  if (!ts.isArrowFunction(callback) || callback.modifiers?.length || callback.parameters.length !== 1 ||
      !ts.isIdentifier(callback.parameters[0].name) || callback.parameters[0].initializer || callback.parameters[0].dotDotDotToken) return null;
  const field = member(callback.body, callback.parameters[0].name.text);
  if (!field) return null;
  return { call: map.expression.expression, field, separator: node.arguments[0].text };
}
