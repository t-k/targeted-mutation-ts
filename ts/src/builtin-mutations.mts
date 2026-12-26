import { mutatePattern } from './regex-mutations.mjs';
import { matchTmtIgnoreDetail, registerLineCandidateProvider, tmtIgnoreDirectives } from './baseline.mjs';
import { classifyRoundingEquivalence, isProvablyNonNegativeNode } from './reachability.mjs';
import { regExpSearchReason } from './targeted-gaps.mjs';
import { targetedRules } from './targeted-rules.mjs';
import { loadTypeScript } from './typescript-compiler.mjs';
import { isImportSource, parseSourceFile } from './typescript-source.mjs';
import type { ByteSpan } from './types.mjs';

interface TsToken {
  kind: number;
  pos: number;
  end: number;
  text?: string;
  getStart(sf?: TsNode): number;
}

interface TsCommentRange {
  pos: number;
  end: number;
  kind: number;
}

interface TsNode {
  kind: number;
  pos: number;
  end: number;
  flags: number;
  parent: TsNode;
  text: string;
  name?: TsNode;
  left: TsNode;
  right: TsNode;
  operatorToken: TsToken;
  operator: number;
  operand: TsNode;
  expression: TsNode;
  type: TsNode;
  argumentExpression: TsNode;
  arguments: TsNode[] & { pos: number };
  condition: TsNode;
  whenTrue: TsNode;
  whenFalse: TsNode;
  initializer?: TsNode;
  incrementor?: TsNode;
  declarationList: TsNode & { declarations: TsNode[]; flags: number };
  declarations: TsNode[];
  parameters: TsNode[];
  body: TsNode;
  statements: TsNode[] & { pos: number };
  clauses: TsNode[];
  elements: TsNode[];
  properties: TsNode[];
  members: TsNode[];
  modifiers?: TsToken[];
  questionDotToken?: TsToken;
  importClause?: TsNode & { isTypeOnly?: boolean; namedBindings?: TsNode };
  namedBindings?: TsNode;
  isTypeOnly?: boolean;
  variableDeclaration?: TsNode;
  block: TsNode;
  tryBlock: TsNode;
  catchClause?: TsNode;
  thenStatement: TsNode;
  elseStatement?: TsNode;
  finallyBlock?: TsNode;
  propertyName?: TsNode;
  tag?: TsNode;
  getStart(sf?: unknown): number;
  getChildren(sf?: unknown): TsNode[];
  getLineStarts(): number[];
}

interface TsApi {
  SyntaxKind: {
    SingleLineCommentTrivia: number;
    MultiLineCommentTrivia: number;
    [key: string]: number;
  };
  ScriptKind: { TSX: number; TS: number };
  NodeFlags: { Const: number; BlockScoped: number };
  isParenthesizedExpression(node: TsNode): boolean;
  isBinaryExpression(node: TsNode): boolean;
  isStringLiteral(node: TsNode): boolean;
  isStringLiteralLike(node: TsNode): boolean;
  isNoSubstitutionTemplateLiteral(node: TsNode): boolean;
  isTemplateExpression(node: TsNode): boolean;
  isPropertyAccessExpression(node: TsNode): boolean;
  isElementAccessExpression(node: TsNode): boolean;
  isForOfStatement(node: TsNode): boolean;
  isForInStatement(node: TsNode): boolean;
  isForStatement(node: TsNode): boolean;
  isArrayLiteralExpression(node: TsNode): boolean;
  isSpreadElement(node: TsNode): boolean;
  isPropertyAssignment(node: TsNode): boolean;
  isShorthandPropertyAssignment(node: TsNode): boolean;
  isSpreadAssignment(node: TsNode): boolean;
  isCallExpression(node: TsNode): boolean;
  isNonNullExpression(node: TsNode): boolean;
  isTaggedTemplateExpression(node: TsNode): boolean;
  isDeleteExpression(node: TsNode): boolean;
  isExpressionStatement(node: TsNode): boolean;
  isArrowFunction(node: TsNode): boolean;
  isIdentifier(node: TsNode): boolean;
  isVariableDeclaration(node: TsNode): boolean;
  isPropertyDeclaration(node: TsNode): boolean;
  isTypeNode(node: TsNode): boolean;
  isAsExpression(node: TsNode): boolean;
  isImportDeclaration(node: TsNode): boolean;
  isImportEqualsDeclaration(node: TsNode): boolean;
  isExportDeclaration(node: TsNode): boolean;
  isDecorator(node: TsNode): boolean;
  isInterfaceDeclaration(node: TsNode): boolean;
  isTypeAliasDeclaration(node: TsNode): boolean;
  isEnumDeclaration(node: TsNode): boolean;
  isTypeParameterDeclaration(node: TsNode): boolean;
  isPrefixUnaryExpression(node: TsNode): boolean;
  isPostfixUnaryExpression(node: TsNode): boolean;
  isIfStatement(node: TsNode): boolean;
  isWhileStatement(node: TsNode): boolean;
  isDoStatement(node: TsNode): boolean;
  isConditionalExpression(node: TsNode): boolean;
  isOptionalChain(node: TsNode): boolean;
  isAwaitExpression(node: TsNode): boolean;
  isYieldExpression(node: TsNode): boolean;
  isFunctionLike(node: TsNode): boolean;
  isComputedPropertyName(node: TsNode): boolean;
  isNumericLiteral(node: TsNode): boolean;
  isBigIntLiteral(node: TsNode): boolean;
  isTypeOfExpression(node: TsNode): boolean;
  isVoidExpression(node: TsNode): boolean;
  isVariableStatement(node: TsNode): boolean;
  isBlock(node: TsNode): boolean;
  isSatisfiesExpression?(node: TsNode): boolean;
  isImportSpecifier(node: TsNode): boolean;
  isImportClause(node: TsNode): boolean;
  isNamespaceImport(node: TsNode): boolean;
  isNamedImports(node: TsNode): boolean;
  isParameter(node: TsNode): boolean;
  isBindingElement(node: TsNode): boolean;
  isFunctionDeclaration(node: TsNode): boolean;
  isClassDeclaration(node: TsNode): boolean;
  isFunctionExpression(node: TsNode): boolean;
  isClassExpression(node: TsNode): boolean;
  isExternalModule(node: TsNode): boolean;
  isObjectBindingPattern(node: TsNode): boolean;
  isArrayBindingPattern(node: TsNode): boolean;
  isVariableDeclarationList(node: TsNode): boolean;
  isClassLike(node: TsNode): boolean;
  isCatchClause(node: TsNode): boolean;
  isModuleBlock(node: TsNode): boolean;
  isCaseBlock(node: TsNode): boolean;
  isSourceFile(node: TsNode): boolean;
  isWithStatement(node: TsNode): boolean;
  isRegularExpressionLiteral(node: TsNode): boolean;
  isTryStatement(node: TsNode): boolean;
  isObjectLiteralExpression(node: TsNode): boolean;
  isTypeAssertionExpression(node: TsNode): boolean;
  isThrowStatement(node: TsNode): boolean;
  isReturnStatement(node: TsNode): boolean;
  isBreakStatement(node: TsNode): boolean;
  isContinueStatement(node: TsNode): boolean;
  isNewExpression(node: TsNode): boolean;
  isCaseClause(node: TsNode): boolean;
  isDefaultClause(node: TsNode): boolean;
  isClassStaticBlockDeclaration(node: TsNode): boolean;
  isConstructorDeclaration(node: TsNode): boolean;
  isPrivateIdentifier(node: TsNode): boolean;
  isJsxAttribute(node: TsNode): boolean;
  isJsxText(node: TsNode): boolean;
  isJsxExpression(node: TsNode): boolean;
  isExternalModuleReference(node: TsNode): boolean;
  isModuleDeclaration(node: TsNode): boolean;
  isMethodDeclaration(node: TsNode): boolean;
  isExportAssignment(node: TsNode): boolean;
  isExpressionWithTypeArguments(node: TsNode): boolean;
  isMetaProperty(node: TsNode): boolean;
  isEmptyStatement(node: TsNode): boolean;
  isExpression(node: TsNode): boolean;
  isLabeledStatement(node: TsNode): boolean;
  isHeritageClause(node: TsNode): boolean;
  forEachChild(node: TsNode, cb: (child: TsNode) => void): void;
  getTrailingCommentRanges(text: string, pos: number): TsCommentRange[] | undefined;
  getLeadingCommentRanges(text: string, pos: number): TsCommentRange[] | undefined;
}

export interface TypeEquivalenceHelper {
  isNullishEqualityEquivalent?(start: number, end: number, target: string): boolean;
  hasLocalNaNBinding?(start: number, end: number): boolean;
  isNullishFallbackEquivalent?(start: number, end: number, rightFalsy: string | undefined): boolean;
  possibleNullishFallbackFalsy?(start: number, end: number): string[] | null;
  isNever?(start: number, end: number): boolean;
  isLiteralKey?(start: number, end: number): boolean;
  isRegExp?(start: number, end: number): boolean;
  isMap?(start: number, end: number): boolean | null;
  optionalProperties?(start: number, end: number, names: string[]): string[];
}

// Options whose absence is a defect of its own rather than another preference, the most telling first.
const TELLING_OPTIONS = ['httpOnly', 'secure', 'sameSite', 'signal', 'redirect', 'credentials', 'expires', 'maxAge', 'algorithms', 'audience', 'issuer',
  'rejectUnauthorized', 'timeout', 'nonce', 'integrity', 'mode', 'flag', 'cache', 'domain', 'path'];
// More than this from one call would ask the same question again.
const MAX_DROPPED_OPTIONS = 2;

interface StrykerDirectiveRule {
  names: string[];
  line: number | undefined;
  reason: string | undefined;
  previous: StrykerDirectiveRule | null;
}

interface PlacementInfo {
  kind: string;
  placement: ByteSpan;
  statement?: boolean;
  leading?: boolean;
  named?: string;
  mutated: string;
  bodyStart?: number;
  bodyEnd?: number;
  functionBody?: boolean;
}

// The parts of a `try` statement that the renderer puts its switch between.
export interface CatchParts {
  clauseStart: number;
  // The parameter with its type annotation. `simple` when it is a plain name, which is then `errorName`.
  parameter?: ByteSpan;
  simple: boolean;
  errorName: string;
  block: ByteSpan;
  // What the edit does in place of the block.
  action: string;
}

interface MutationExtra {
  targeted?: { form?: string; operator?: string; [key: string]: unknown };
  selectionSpan?: ByteSpan;
  reportOffset?: number;
  operator?: [number, string];
  boundaryRule?: string;
  ignored?: string;
  shift?: number;
  compareSpan?: [number, number, number, number, string];
  arithmeticSwap?: string;
  fullDiagnostic?: Record<string, unknown>;
  optReceiverSpan?: ByteSpan;
  continuesChain?: boolean;
  operands?: ByteSpan[];
  catchParts?: CatchParts;
  [key: string]: unknown;
}

export interface CollectedMutation extends PlacementInfo, MutationExtra {
  name: string;
  start: number;
  end: number;
  replacement: string;
  ignored?: string;
  ignoredSourceLine?: string;
}

// The built-in mutation set follows the StrykerJS mutators, found here in the TypeScript syntax tree.
// Each mutation names the node it replaces and the enclosing node where a runtime switch can be placed.
const arithmetic = new Map([['+', '-'], ['-', '+'], ['*', '/'], ['/', '*'], ['%', '*']]);
const assignment = new Map([['+=', '-='], ['-=', '+='], ['*=', '/='], ['/=', '*='], ['%=', '*='], ['<<=', '>>='], ['>>=', '<<='],
  ['&=', '|='], ['|=', '&='], ['&&=', '||='], ['||=', '&&='], ['??=', '&&=']]);
const equality = new Map([['<', ['<=', '>=']], ['<=', ['<', '>']], ['>', ['>=', '<=']], ['>=', ['>', '<']],
  ['==', ['!=']], ['!=', ['==']], ['===', ['!==']], ['!==', ['===']]]);
const logical = new Map([['&&', '||'], ['||', '&&'], ['??', '&&']]);
// Operators that give a boolean for any operands.
const booleanResultOperators = new Set(['!=', '!==', '<', '<=', '==', '===', '>', '>=', 'in', 'instanceof']);
const booleanOperators = new Set(['!=', '!==', '&&', '<', '<=', '==', '===', '>', '>=', '||']);
const methods = new Map<string, string | null>([['charAt', null], ['endsWith', 'startsWith'], ['every', 'some'], ['filter', null], ['reverse', null],
  ['slice', null], ['sort', null], ['substr', null], ['substring', null], ['toLocaleLowerCase', 'toLocaleUpperCase'],
  ['toLowerCase', 'toUpperCase'], ['trim', null], ['trimEnd', 'trimStart'], ['min', 'max'], ['setDate', 'setTime'],
  ['setFullYear', 'setMonth'], ['setHours', 'setMinutes'], ['setSeconds', 'setMilliseconds'], ['setUTCDate', 'setTime'],
  ['setUTCFullYear', 'setUTCMonth'], ['setUTCHours', 'setUTCMinutes'], ['setUTCSeconds', 'setUTCMilliseconds']]);
for (const [name, other] of [...methods]) if (other && name !== 'setUTCDate') methods.set(other, name);

// Stands for the helper that applies the active shift to a value. The renderer puts its name there.
export const shiftPlaceholder = '\u0000shift\u0000';
export const relPlaceholder = '\u0000rel\u0000';
export const propPlaceholder = '\u0000prop\u0000';

// The targeted rules: edits whose behaviour on the values a test passes can be told from the operands alone, so a
// recording run knows in which tests an edit would have gone another way. `ignored-operand` drops what one side
// of a logical operator decides and still evaluates it.
export { targetedRules };

export const focusedRules = [
  'comparison-boundary/v1',
  'comparison-threshold/v1',
  'comparison-margin/v1',
  'comparison-tighten/v1',
  'jsx-disabled-drop-left/v1',
];

export const builtinMutatorNames = [
  'ArithmeticOperator',
  'ArrayDeclaration',
  'ArrowFunction',
  'AssignmentOperator',
  'BlockStatement',
  'BooleanLiteral',
  'CallExpression',
  'ConditionalExpression',
  'EqualityOperator',
  'LogicalOperator',
  'MethodExpression',
  'ObjectLiteral',
  'OptionalChaining',
  'Regex',
  'StringLiteral',
  'UnaryOperator',
  'UpdateOperator',
];

const witnessRules = [
  'contract-source/v1',
  'paired-source/v1',
  'substitute-number/v1',
  'first-to-last-index/v1',
  'any-to-all-flags/v1',
  'include-next-element/v1',
  'code-point-to-utf8-length/v1',
  'code-unit-to-code-point-length/v1',
  'divide-before-multiply/v1',
  'composite-key-omit/v1',
  'omit-sort-tiebreaker/v1',
  'reverse-sort-direction/v1',
  'swap-sort-keys/v1',
];

export const KNOWN_MUTATION_RULES = new Set([
  ...Object.values(targetedRules),
  ...focusedRules,
  ...builtinMutatorNames,
  ...witnessRules,
]);

const KNOWN_RULE_CANONICAL = new Map<string, string>();
for (const rule of KNOWN_MUTATION_RULES) {
  KNOWN_RULE_CANONICAL.set(rule.toLowerCase(), rule);
  const base = rule.replace(/\/v\d+$/, '');
  if (base !== rule) KNOWN_RULE_CANONICAL.set(base.toLowerCase(), rule);
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

function suggestRuleName(input: string): string | null {
  const query = input.toLowerCase();
  let best: string | null = null;
  let bestDist = Infinity;
  for (const rule of KNOWN_MUTATION_RULES) {
    const full = rule.toLowerCase();
    const base = full.replace(/\/v\d+$/, '');
    const dist = Math.min(editDistance(query, full), editDistance(query, base));
    if (dist < bestDist) {
      bestDist = dist;
      best = rule;
    }
  }
  const threshold = Math.max(2, Math.floor(Math.max(query.length, (best ?? '').length) * 0.4));
  return best && bestDist <= threshold ? best : null;
}

export const KNOWN_RULE_NAMES_LOWER = new Set(KNOWN_RULE_CANONICAL.keys());

export function validateExcludeRules(rules: unknown[] = []): string[] {
  const normalized: string[] = [];
  for (const raw of rules) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    const canonical = KNOWN_RULE_CANONICAL.get(trimmed.toLowerCase());
    if (!canonical) {
      const suggestion = suggestRuleName(trimmed);
      const hint = suggestion ? ` Did you mean "${suggestion}"?` : '';
      throw new Error(`Unknown rule "${trimmed}" in --exclude-rule.${hint}`);
    }
    if (!normalized.includes(canonical)) normalized.push(canonical);
  }
  return normalized;
}
// Two other operators for each arithmetic one: its inverse, and the one the same operands most often agree on.
// (Maps: a method may be named like a property every object has.)
const arithmeticSwaps = new Map([['+', ['-', '*']], ['-', ['+', '/']], ['*', ['/', '+']], ['/', ['*', '%']], ['%', ['/', '+']]]);
const roundingSwaps = new Map([['floor', ['ceil', 'round', 'trunc']], ['ceil', ['floor', 'round']], ['round', ['floor', 'ceil']], ['trunc', ['floor', 'round']]]);
const endSwaps = new Map([['find', 'findLast'], ['findLast', 'find'], ['findIndex', 'findLastIndex'], ['findLastIndex', 'findIndex'],
  ['indexOf', 'lastIndexOf'], ['lastIndexOf', 'indexOf']]);
const ignoredValue: Record<string, string> = { '&&': 'true', '||': 'false', '??': 'undefined' };

export function collectMutations(
  text: string,
  file: string,
  {
    dialect,
    selected = () => true,
    shifts = false,
    recordComparisons = false,
    targeted = false,
    excludeRules = [],
    typeEquivalence = null,
    skipTmtIgnore = false,
    ts = loadTypeScript(),
  }: {
    dialect?: string;
    selected?: (line: number) => boolean;
    shifts?: boolean;
    recordComparisons?: boolean;
    targeted?: boolean;
    excludeRules?: string[];
    typeEquivalence?: TypeEquivalenceHelper | null;
    skipTmtIgnore?: boolean;
    ts?: TsApi;
  } = {},
): CollectedMutation[] {
  const excludedRuleSet = new Set((excludeRules ?? []).map(r => String(r).trim()).filter(Boolean));
  const kind = dialect === 'tsx' ? ts.ScriptKind.TSX : dialect === 'ts' ? ts.ScriptKind.TS : undefined;
  const tree = parseSourceFile(ts, file, text, true, kind) as TsNode;
  const K = ts.SyntaxKind;
  const starts: number[] = tree.getLineStarts();
  const lineOf = (offset: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const begin = (node: TsNode | TsToken): number => node.getStart(tree);
  const source = (node: TsNode): string => text.slice(begin(node), node.end);
  const strip = (node: TsNode): TsNode => {
    while (node && ts.isParenthesizedExpression(node)) node = node.expression;
    return node;
  };
  // The parent as a parser without parenthesis nodes sees it, with the child that parent holds.
  const up = (node: TsNode): [TsNode, TsNode] => {
    let child = node;
    while (ts.isParenthesizedExpression(child.parent)) child = child.parent;
    return [child.parent, child];
  };
  const operatorOf = (node: TsNode): string | undefined => ts.isBinaryExpression(node) ? text.slice(begin(node.operatorToken), node.operatorToken.end) : undefined;
  const isAssignment = (node: TsNode): boolean => ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= K.FirstAssignment && node.operatorToken.kind <= K.LastAssignment;
  const isLogical = (node: TsNode): boolean => ts.isBinaryExpression(node) && logical.has(operatorOf(node)!);
  function isDiscarded(node: TsNode): boolean {
    const [parent, child] = up(node);
    if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) return true;
    if (ts.isForStatement(parent)) return parent.initializer === child || parent.incrementor === child;
    if (operatorOf(parent) === ',') return parent.left === child || isDiscarded(parent);
    if (ts.isConditionalExpression(parent) && parent.condition !== child) return isDiscarded(parent);
    return isLogical(parent) && parent.right === child && isDiscarded(parent);
  }

  const isBinary = (node: TsNode): boolean => ts.isBinaryExpression(node) && !isAssignment(node) && !isLogical(node) &&
    node.operatorToken.kind !== K.CommaToken;
  const isString = (node: TsNode): boolean => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node);
  const isMember = (node: TsNode): boolean => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
  const merges = (unit: number): boolean => '+-*/=&|?!<>%'.includes(text[unit] ?? ' ');
  const swapToken = (node: TsNode, token: TsToken, replacement: string): string => text.slice(begin(node), begin(token)) + (merges(begin(token) - 1) ? ' ' : '') +
    replacement + (merges(token.end) ? ' ' : '') + text.slice(token.end, node.end);

  // Array and object literals on the left of an assignment are patterns, not values.
  function isAssignmentTarget(node: TsNode): boolean {
    const [parent, child] = up(node);
    if (isAssignment(parent) && parent.left === child) return true;
    if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === child) return true;
    if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) return isAssignmentTarget(parent);
    if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent) || ts.isSpreadAssignment(parent)) {
      return isAssignmentTarget(parent.parent);
    }
    return false;
  }

  function canHoldSwitch(node: TsNode): boolean {
    const [parent, child] = up(node);
    const chained = (isMember(node) || ts.isCallExpression(node) || ts.isNonNullExpression(node)) && (
      (isMember(parent) && parent.expression === child) || ts.isNonNullExpression(parent) ||
      (ts.isCallExpression(parent) && parent.expression === child));
    return !chained && !ts.isTaggedTemplateExpression(parent) && !ts.isDeleteExpression(parent) &&
      !(isAssignment(parent) && parent.left === child);
  }

  function containsSuperCall(node: TsNode): boolean {
    let found = false;
    (function look(inner: TsNode): void {
      if (found) return;
      if (ts.isCallExpression(inner) && inner.expression.kind === K.SuperKeyword) found = true;
      else ts.forEachChild(inner, look);
    })(node);
    return found;
  }

  // `// Stryker disable` and `// Stryker restore` comments, read the way StrykerJS reads them: a comment counts
  // when it leads a node, it takes effect from that node on, and `next-line` limits it to mutations that start on
  // that node's line. The newest matching rule decides.
  const directive = /^\s?Stryker (disable|restore)(?: (next-line))? ([a-zA-Z, ]+)(?::(.+)?)?/;
  const hasDirectives = text.includes('Stryker ');
  const tmtIgnored = skipTmtIgnore ? new Map() : tmtIgnoreDirectives<TsNode>(text, ts, file);
  let rule: StrykerDirectiveRule | null = null;
  let directivesReadTo = 0;
  function readDirectives(node: TsNode): void {
    if (!hasDirectives || node.pos < directivesReadTo) return;
    directivesReadTo = begin(node);
    const comments = [...ts.getTrailingCommentRanges(text, node.pos) ?? [], ...ts.getLeadingCommentRanges(text, node.pos) ?? []];
    for (const comment of comments.sort((a, b) => a.pos - b.pos)) {
      const value = text.slice(comment.pos + 2, comment.kind === K.MultiLineCommentTrivia ? comment.end - 2 : comment.end);
      const match = directive.exec(value);
      if (!match) continue;
      const [, type, scope, names, reason] = match;
      rule = { names: names.split(',').map((name: string) => name.trim().toLowerCase()), line: scope ? lineOf(begin(node)) : undefined,
        reason: type === 'disable' ? (reason ?? 'Ignored using a comment').trim() : undefined, previous: rule };
    }
  }
  function strykerIgnoreReason(name: string, line: number, from: StrykerDirectiveRule | null = rule): string | undefined {
    for (let current = from; current; current = current.previous) {
      if ((current.line === undefined || current.line === line) && (current.names.includes(name.toLowerCase()) || current.names.includes('all'))) {
        return current.reason;
      }
    }
    return undefined;
  }
  function ignoreReason(name: string, line: number, from: StrykerDirectiveRule | null = rule): string | undefined {
    return matchTmtIgnoreDetail(tmtIgnored, line, name)?.reason ?? strykerIgnoreReason(name, line, from);
  }
  function tmtIgnoreMatch(name: string, line: number, context: Record<string, unknown> = {}, extraRuleNames: string[] = []): { reason: string; sourceLine: number; key: string } | undefined {
    const direct = matchTmtIgnoreDetail(tmtIgnored, line, name, context);
    if (direct !== undefined) return direct;
    for (const extraRule of extraRuleNames) {
      const extraMatch = matchTmtIgnoreDetail(tmtIgnored, line, extraRule, context);
      if (extraMatch !== undefined) return extraMatch;
    }
    return undefined;
  }

  const mutations: CollectedMutation[] = [];
  // Suppression decisions count the full scan, independent of the requested lines.
  let candidates = 0;
  let live = 0;
  let insideAsExpression = false;
  // Code that a probe does not evaluate again (the index in `list[list.length - 1]`) holds no edit of its own.
  const unprobed: [number, number][] = [];
  function fullySelected(node: TsNode): boolean {
    const start = begin(node);
    const last = lineOf(Math.max(start, node.end - 1));
    for (let line = lineOf(start); line <= last; line++) if (!selected(line + 1)) return false;
    return true;
  }

  // Targeted edits run before condition edits on the same node.
  const redundantStrings = new Set<TsNode>();
  const activeConstants = new Set<string>();
  const activeBooleanConditions = new Set<string>();
  function add(name: string, node: TsNode, replacement: string, placement?: PlacementInfo, extra?: MutationExtra, from?: StrykerDirectiveRule | null): void {
    // Preserve the Stryker skip even in full, except for the boundary used by focused analysis.
    if (insideAsExpression && !extra?.targeted && !extra?.boundaryRule && extra?.shift === undefined) return;
    if (excludedRuleSet.has(name)) return;
    const start = begin(node);
    if (extra?.targeted && unprobed.some(([from, to]) => from <= start && node.end <= to)) return;
    const exprLine = lineOf(start);
    const exprCol = start - starts[exprLine] + 1;
    const reportStart = extra?.reportOffset ?? start;
    const reportLine = lineOf(reportStart);
    const reportCol = reportStart - starts[reportLine] + 1;
    const opOffset = extra?.operator?.[0];
    const opLine = opOffset !== undefined ? lineOf(opOffset) : undefined;
    const opCol = opOffset !== undefined ? opOffset - starts[opLine!] + 1 : undefined;
    const columns = [reportCol];
    const offsets = [reportStart];
    if (extra?.reportOffset === undefined && reportLine === exprLine && !columns.includes(exprCol)) columns.push(exprCol);
    if (extra?.targeted?.form !== 'right' && reportLine === exprLine && !offsets.includes(start)) offsets.push(start);
    if (opOffset !== undefined && opLine === reportLine) {
      if (!columns.includes(opCol!)) columns.push(opCol!);
      if (!offsets.includes(opOffset)) offsets.push(opOffset);
    }
    const ignoreContext = {
      column: reportCol,
      columns,
      replacement: extra?.operator?.[1] ?? replacement,
      form: extra?.targeted?.form,
      offset: reportStart,
      offsets,
      spanStart: start,
    };
    const extraRuleNames = extra?.boundaryRule ? [extra.boundaryRule] : [];
    let ignored = extra?.ignored;
    let ignoredSourceLine: string | undefined;
    if (ignored === undefined) {
      let tmtMatch = tmtIgnoreMatch(name, reportLine, ignoreContext, extraRuleNames);
      if (!tmtMatch && opOffset !== undefined && opLine !== reportLine) {
        tmtMatch = tmtIgnoreMatch(name, opLine!, {
          ...ignoreContext,
          column: opCol,
          columns: [opCol],
          offset: opOffset,
          offsets: [opOffset],
        }, extraRuleNames);
      }
      // Preserve backward compatibility for bare `// tmt:ignore` placed on the expression's starting line
      // when a multiline logical chain reports an operand mutation on a later line.
      if (!tmtMatch && reportLine !== exprLine) {
        tmtMatch = tmtIgnoreMatch(name, exprLine, {
          ...ignoreContext,
          column: exprCol,
          columns: [exprCol],
          offset: start,
          offsets: [start],
          bareOnly: true,
        }, extraRuleNames);
      }
      if (tmtMatch) {
        ignored = tmtMatch.reason;
        ignoredSourceLine = tmtMatch.key;
      } else {
        // Stryker disable/restore directives always match the expression's starting line.
        ignored = strykerIgnoreReason(name, exprLine, from);
      }
    }
    // A shift switch is not a mutation of the set, so it does not count for the rules about statement removals.
    if (ignored === undefined && extra?.shift === undefined && extra?.targeted === undefined) live++;
    if (ignored === undefined && targeted && name === 'ConditionalExpression' && (replacement === 'true' || replacement === 'false') &&
      activeConstants.has(`${start}:${node.end}:${replacement}`)) return;
    if (ignored === undefined && targeted && name === 'BooleanLiteral' &&
      activeBooleanConditions.has(`${start}:${node.end}:${replacement}`)) return;
    candidates++;
    if (extra?.selectionSpan || name !== 'BlockStatement') {
      const [selStart, selEnd] = extra?.selectionSpan ?? [start, node.end];
      const lastOffset = Math.max(selStart, selEnd - 1);
      let inSelected = extra?.selectionSpan !== undefined && selected(reportLine + 1);
      for (let line = lineOf(selStart); line <= lineOf(lastOffset) && !inSelected; line++) {
        inSelected = selected(line + 1);
      }
      if (!inSelected) return;
    } else if (!fullySelected(node)) return;
    if (name === targetedRules.constant && ignored === undefined && extra?.targeted?.pureOperands === true) {
      activeConstants.add(`${start}:${node.end}:${extra?.targeted?.form}`);
    }
    if (targeted && name === 'ConditionalExpression' && ignored === undefined &&
      (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) &&
      (replacement === 'true' || replacement === 'false')) {
      activeBooleanConditions.add(`${start}:${node.end}:${replacement}`);
    }
    mutations.push({ name, start, end: node.end, replacement, ...(placement ?? expressionPlacement(node, replacement)), ...extra,
      ...(ignored === undefined ? {} : { ignored }),
      ...(ignoredSourceLine === undefined ? {} : { ignoredSourceLine }) });
  }

  let statementStart: number | undefined;
  function expressionPlacement(node: TsNode, replacement: string): PlacementInfo {
    let holder = node;
    while (!canHoldSwitch(holder)) holder = up(holder)[0];
    const start = begin(holder);
    const [parent, child] = up(holder);
    const statement = ts.isExpressionStatement(holder.parent);
    // An arrow function takes its name from the variable, property or field it initializes.
    const names = ts.isArrowFunction(holder) && parent.initializer === child && parent.name && ts.isIdentifier(parent.name) &&
      (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent));
    const named = names ? parent.name!.text : undefined;
    return {
      kind: 'expression', placement: [start, holder.end], statement, leading: !statement && start === statementStart, named,
      // Spaces keep the replacement from merging with a neighbouring token.
      mutated: text.slice(start, begin(node)) + ' ' + replacement + ' ' + text.slice(node.end, holder.end),
    };
  }

  function skipped(node: TsNode): boolean {
    // StrykerJS leaves `x as T` alone: a switch inside it would change what the assertion is checked against.
    return ts.isTypeNode(node) || ts.isAsExpression(node) || ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isExportDeclaration(node) ||
      ts.isDecorator(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) ||
      ts.isTypeParameterDeclaration(node) || Boolean(node.modifiers?.some((modifier) => modifier.kind === K.DeclareKeyword));
  }

  function binary(node: TsNode): void {
    const operator = operatorOf(node)!;
    const token = node.operatorToken;
    if (isBinary(node)) {
      const left = strip(node.left);
      const leftKind = isBinary(left) ? strip(left.right) : left;
      if (arithmetic.has(operator) && !isString(strip(node.right)) && !isString(leftKind)) {
        const swappedOp = arithmetic.get(operator)!;
        add('ArithmeticOperator', node, swapToken(node, token, swappedOp), undefined, { arithmeticSwap: swappedOp });
      }
      const boundarySwap = ({ '<': '<=', '<=': '<', '>': '>=', '>=': '>' } as Record<string, string>)[operator];
      for (const replacement of equality.get(operator) ?? []) {
        if (replacement === boundarySwap && excludedRuleSet.has('comparison-boundary/v1')) continue;
        add('EqualityOperator', node, swapToken(node, token, replacement), undefined, {
          operator: [begin(token), replacement],
          ...(replacement === boundarySwap ? { boundaryRule: 'comparison-boundary/v1' } : {}),
        });
      }
      // The focused analysis moves a comparison's right side by an integer it only knows after a recorded run:
      // another threshold, or one step tighter. One switch per comparison takes that amount, or the whole threshold
      // where it is no integer, at run time.
      if ((shifts || recordComparisons) && ['<', '<=', '>', '>='].includes(operator)) {
        const rhsExpr = shifts ? `${shiftPlaceholder}(${source(node.right)})` : `(${source(node.right)})`;
        add('ComparisonShift', node, `${text.slice(begin(node), token.end)} ${rhsExpr}`, undefined, {
          shift: begin(token),
          ...(recordComparisons ? { compareSpan: [begin(node.left), node.left.end, begin(node.right), node.right.end, operator] } : {}),
        });
      }
    } else if (isLogical(node)) {
      // A different precedence would regroup an unparenthesized operand, so operands keep their own group.
      const operand = (side: TsNode): string => ts.isBinaryExpression(side) ? `(${source(side)})` : source(side);
      const replacement = `${operand(node.left)} ${logical.get(operator)} ${operand(node.right)}`;
      // The surrounding expression must also keep its grouping in a plain source rewrite.
      // Mixing ?? and && is invalid, and swapping the first && in a chain would change the outer operand.
      const parentOp = operatorOf(node.parent);
      const group = parentOp === '??' || (parentOp === '&&' && operator === '&&');
      add('LogicalOperator', node, group ? `(${replacement})` : replacement);
    } else if (assignment.has(operator) && !(isString(strip(node.right)) && !['&&=', '||=', '??='].includes(operator))) {
      add('AssignmentOperator', node, swapToken(node, token, assignment.get(operator)!));
    }
  }

  // Whether only the truth of the expression's value is used: as a condition, under `!`, inside a
  // single-argument global `Boolean(...)` call, or as an operand of a logical operator used that way.
  // Returns 1 for syntactic truthiness contexts (`if`, `while`, `do`, `for`, `?:`, `!`),
  // 2 when truthiness comes from an unshadowed `Boolean(expr)` call (which could be monkey-patched at runtime),
  // or 0 when the expression's value itself is used.
  function truthContextKind(node: TsNode): number {
    for (let [parent, child] = up(node); ; [parent, child] = up(parent)) {
      if (ts.isPrefixUnaryExpression(parent) && parent.operator === K.ExclamationToken) return 1;
      if ((ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === child) return 1;
      if ((ts.isForStatement(parent) || ts.isConditionalExpression(parent)) && parent.condition === child) return 1;
      if (ts.isCallExpression(parent) && !ts.isOptionalChain(parent) &&
          parent.arguments.length === 1 && parent.arguments[0] === child) {
        const callee = strip(parent.expression);
        if (ts.isIdentifier(callee) && callee.text === 'Boolean' && !ownBoolean()) return 2;
      }
      if (!isLogical(parent) || operatorOf(parent) === '??') return 0;
    }
  }

  function onlyTruthUsed(node: TsNode): boolean {
    return truthContextKind(node) !== 0;
  }

  // A right operand that awaits or yields cannot be evaluated inside the function a probe wraps it in, and a
  // direct eval there would declare its variables in that function.
  function staysInPlace(node: TsNode): boolean {
    let found = false;
    (function look(inner: TsNode): void {
      if (found) return;
      if (ts.isAwaitExpression(inner) || ts.isYieldExpression(inner) ||
          (ts.isCallExpression(inner) && ts.isIdentifier(strip(inner.expression)) && strip(inner.expression).text === 'eval')) found = true;
      else if (!ts.isFunctionLike(inner)) ts.forEachChild(inner, look);
      // A computed name belongs to the code around its method.
      else if (inner.name && ts.isComputedPropertyName(inner.name)) look(inner.name);
    })(node);
    return found;
  }

  // A condition replacement skips both operands. Equality constants still evaluate them.
  const PURE_SIZE_PROPERTIES = new Set(['length', 'size', 'byteLength']);
  function isPurePropertyChainBase(node: TsNode): boolean {
    const inner = strip(node);
    if (ts.isIdentifier(inner) || inner.kind === K.ThisKeyword) return true;
    return ts.isPropertyAccessExpression(inner) && !inner.questionDotToken && isPurePropertyChainBase(inner.expression);
  }
  function isPureSizePropertyAccess(node: TsNode): boolean {
    const inner = strip(node);
    return ts.isPropertyAccessExpression(inner) && !inner.questionDotToken &&
      ts.isIdentifier(inner.name!) && PURE_SIZE_PROPERTIES.has(inner.name!.text) &&
      isPurePropertyChainBase(inner.expression);
  }
  function pureEqualityOperand(node: TsNode): boolean {
    const inner = strip(node);
    if (ts.isIdentifier(inner) || inner.kind === K.ThisKeyword) return true;
    if (ts.isTypeOfExpression(inner)) return pureEqualityOperand(inner.expression);
    if (!ts.isPrefixUnaryExpression(inner)) return written(inner);
    if (inner.operator !== K.PlusToken && inner.operator !== K.MinusToken) return false;
    const operand = strip(inner.operand);
    // Unary plus throws on BigInt.
    return !ts.isIdentifier(operand) && !ts.isPrefixUnaryExpression(operand) && written(operand) &&
      !(inner.operator === K.PlusToken && ts.isBigIntLiteral(operand));
  }
  function isPureEqualityComparison(left: TsNode, right: TsNode): boolean {
    if (pureEqualityOperand(left) && pureEqualityOperand(right)) return true;
    if (isPureSizePropertyAccess(left) && written(right)) return true;
    if (written(left) && isPureSizePropertyAccess(right)) return true;
    return false;
  }

  // A written value: evaluating it has no effect and always gives the same.
  function written(node: TsNode): boolean {
    const inner = strip(node);
    return ts.isNumericLiteral(inner) || ts.isBigIntLiteral(inner) || ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) ||
      [K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(inner.kind) || (ts.isIdentifier(inner) && inner.text === 'undefined' && !isUndefinedBoundAt(inner)) ||
      (ts.isPrefixUnaryExpression(inner) && inner.operator === K.MinusToken && (ts.isNumericLiteral(inner.operand) || ts.isBigIntLiteral(inner.operand)));
  }
  const writtenFalsy = (node: TsNode): boolean => {
    const inner = strip(node);
    const number = ts.isPrefixUnaryExpression(inner) ? inner.operand : inner;
    return written(node) && (['false', 'null', 'undefined'].includes(source(inner)) ||
      (ts.isNumericLiteral(number) && Number(number.text) === 0) || (ts.isBigIntLiteral(number) && /^0[box]?0*n$/i.test(number.text)) ||
      ((ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) && inner.text === ''));
  };

  const falsyLiteralLabel = (node: TsNode): string | undefined => {
    const inner = strip(node);
    const number = ts.isPrefixUnaryExpression(inner) && inner.operator === K.MinusToken ? inner.operand : inner;
    if (inner.kind === K.FalseKeyword) return 'false';
    if (ts.isIdentifier(inner) && inner.text === 'NaN') return 'NaN';
    if (ts.isNumericLiteral(number) && Number(number.text) === 0) return '0';
    if (ts.isBigIntLiteral(number) && /^0[box]?0*n$/i.test(number.text)) return '0n';
    if ((ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) && inner.text === '') return "''";
    return undefined;
  };

  const nullishLiteral = (node: TsNode): string | undefined => {
    const inner = strip(node);
    return inner.kind === K.NullKeyword ? 'null' : ts.isIdentifier(inner) && inner.text === 'undefined' ? 'undefined' : undefined;
  };

  const safeNullishLiteral = (node: TsNode): string | undefined => {
    const kind = nullishLiteral(node);
    return kind === 'undefined' && isUndefinedBoundAt(node) ? undefined : kind;
  };

  function isSimplePath(node: TsNode): boolean {
    node = strip(node);
    // Restrict to bare identifiers so property getters that may return different values on
    // re-evaluation (e.g. `typeof o.value === "object" && o.value !== null`) are never skipped.
    return Boolean(node && ts.isIdentifier(node));
  }

  // Expressions guaranteed by ECMA-262 not to invoke getters, Proxy traps, functions, ReferenceErrors, or ToPrimitive coercions.
  function isPureGuardExpr(node: TsNode): boolean {
    const inner = strip(node);
    if (!inner) return false;
    if (written(inner)) return true;
    if (ts.isIdentifier(inner)) return isSafeGuardIdentifier(inner);
    if (ts.isTypeOfExpression(inner) || ts.isVoidExpression(inner)) return isPureGuardExpr(inner.expression);
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === K.ExclamationToken) return isPureGuardExpr(inner.operand);
    if (ts.isBinaryExpression(inner)) {
      const op = operatorOf(inner);
      if (op === '===' || op === '!==' || op === '&&' || op === '||' || op === '??') {
        return isPureGuardExpr(inner.left) && isPureGuardExpr(inner.right);
      }
      if (op === '==' || op === '!=') {
        const leftNullish = safeNullishLiteral(inner.left);
        const rightNullish = safeNullishLiteral(inner.right);
        return (leftNullish !== undefined && isPureGuardExpr(inner.right)) ||
          (rightNullish !== undefined && isPureGuardExpr(inner.left));
      }
      return false;
    }
    if (ts.isConditionalExpression(inner)) {
      return isPureGuardExpr(inner.condition) && isPureGuardExpr(inner.whenTrue) && isPureGuardExpr(inner.whenFalse);
    }
    return false;
  }

  function isBooleanPureGuardExpr(node: TsNode): boolean {
    const inner = strip(node);
    if (!inner || !isPureGuardExpr(inner)) return false;
    if (inner.kind === K.TrueKeyword || inner.kind === K.FalseKeyword) return true;
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === K.ExclamationToken) return true;
    if (ts.isBinaryExpression(inner)) {
      const op = operatorOf(inner);
      if (op === '===' || op === '!==' || op === '==' || op === '!=') return true;
      if (op === '&&' || op === '||') return isBooleanPureGuardExpr(inner.left) && isBooleanPureGuardExpr(inner.right);
    }
    if (ts.isConditionalExpression(inner)) {
      return isBooleanPureGuardExpr(inner.whenTrue) && isBooleanPureGuardExpr(inner.whenFalse);
    }
    return false;
  }

  // An operation whose result is `true` or `false` whatever its operands are.
  function alwaysBoolean(node: TsNode): boolean {
    const inner = strip(node);
    if (ts.isDeleteExpression(inner)) return true;
    if (ts.isPrefixUnaryExpression(inner)) return inner.operator === K.ExclamationToken;
    if (ts.isConditionalExpression(inner)) return alwaysBoolean(inner.whenTrue) && alwaysBoolean(inner.whenFalse);
    if (ts.isCallExpression(inner)) {
      return ts.isIdentifier(inner.expression) && inner.expression.text === 'Boolean' && !ts.isOptionalChain(inner) && !ownBoolean();
    }
    if (!ts.isBinaryExpression(inner)) return false;
    const operator = operatorOf(inner)!;
    if (operator === '&&' || operator === '||') return alwaysBoolean(inner.left) && alwaysBoolean(inner.right);
    return booleanResultOperators.has(operator);
  }

  function isTypeofObjectTerm(term: TsNode, targetText: string, negated: boolean): boolean {
    term = strip(term);
    if (ts.isPrefixUnaryExpression(term) && term.operator === K.ExclamationToken) {
      return isTypeofObjectTerm(term.operand, targetText, !negated);
    }
    if (!ts.isBinaryExpression(term)) return false;
    const op = operatorOf(term);
    const eq = op === '===' || op === '==';
    const neq = op === '!==' || op === '!=';
    if (negated ? !neq : !eq) return false;
    const check = (typeNode: TsNode, strNode: TsNode): boolean => {
      typeNode = strip(typeNode);
      strNode = strip(strNode);
      return ts.isTypeOfExpression(typeNode) &&
        ts.isStringLiteralLike(strNode) && strNode.text === 'object' &&
        source(strip(typeNode.expression)) === targetText;
    };
    return check(term.left, term.right) || check(term.right, term.left);
  }

  function isStrictNullishTerm(term: TsNode, targetText: string, expectedOp: string, expectedLiteral: string): boolean {
    term = strip(term);
    if (!ts.isBinaryExpression(term) || operatorOf(term) !== expectedOp) return false;
    const check = (subj: TsNode, lit: TsNode): boolean => isSimplePath(subj) && source(strip(subj)) === targetText && safeNullishLiteral(lit) === expectedLiteral;
    return check(term.left, term.right) || check(term.right, term.left);
  }

  function flattenLogicalChain(node: TsNode, chainOp: string): { terms: TsNode[]; idx: number } | null {
    let top = node;
    let [parent] = up(top);
    while (parent && isLogical(parent) && operatorOf(parent) === chainOp) {
      top = parent;
      [parent] = up(top);
    }
    if (top === node) return null;
    const terms: TsNode[] = [];
    (function collectTerms(expr: TsNode): void {
      expr = strip(expr);
      if (isLogical(expr) && operatorOf(expr) === chainOp && expr !== node) {
        collectTerms(expr.left);
        collectTerms(expr.right);
      } else {
        terms.push(expr);
      }
    })(top);
    const idx = terms.indexOf(strip(node));
    return idx === -1 ? null : { terms, idx };
  }

  function isShortCircuitNullishEquivalent(node: TsNode, subjectNode: TsNode, literalKind: string, form: string, differsFor: string): boolean {
    if (insideWith(node) || isUndefinedBoundAt(node) || !isSimplePath(subjectNode) || !isSafeGuardIdentifier(subjectNode)) return false;
    const targetText = source(subjectNode);
    const op = operatorOf(node);
    const pureSideEffectFreeBetween = (terms: TsNode[], from: number, to: number): boolean => {
      for (let k = from; k < to; k++) {
        if (!isPureGuardExpr(terms[k])) return false;
      }
      return true;
    };
    const pureBooleanBetween = (terms: TsNode[], from: number, to: number): boolean => {
      for (let k = from; k < to; k++) {
        if (!isBooleanPureGuardExpr(terms[k])) return false;
      }
      return true;
    };

    const andChain = flattenLogicalChain(node, '&&');
    if (andChain) {
      const { terms, idx } = andChain;
      if (literalKind === 'null' && differsFor === 'undefined') {
        if (terms.some((t, j) => j < idx && isTypeofObjectTerm(t, targetText, false) && pureSideEffectFreeBetween(terms, j + 1, idx))) {
          return true;
        }
        if ((op === '!==' || op === '!=') &&
            terms.some((t, j) => j > idx && isTypeofObjectTerm(t, targetText, false) && pureBooleanBetween(terms, idx + 1, j))) {
          return true;
        }
      }
      if (form === 'loose' && op === '!==') {
        if (terms.some((t, j) => j < idx && isStrictNullishTerm(t, targetText, '!==', differsFor) && pureSideEffectFreeBetween(terms, j + 1, idx))) {
          return true;
        }
        if (terms.some((t, j) => j > idx && isStrictNullishTerm(t, targetText, '!==', differsFor) && pureBooleanBetween(terms, idx + 1, j))) {
          return true;
        }
      }
    }

    const orChain = flattenLogicalChain(node, '||');
    if (orChain) {
      const { terms, idx } = orChain;
      if (literalKind === 'null' && differsFor === 'undefined') {
        if (terms.some((t, j) => j < idx && isTypeofNotObjectTerm(t, targetText) && pureSideEffectFreeBetween(terms, j + 1, idx))) {
          return true;
        }
        if ((op === '===' || op === '==') &&
            terms.some((t, j) => j > idx && isTypeofNotObjectTerm(t, targetText) && pureBooleanBetween(terms, idx + 1, j))) {
          return true;
        }
      }
      if (form === 'loose' && op === '===') {
        if (terms.some((t, j) => j < idx && isStrictNullishTerm(t, targetText, '===', differsFor) && pureSideEffectFreeBetween(terms, j + 1, idx))) {
          return true;
        }
        if (terms.some((t, j) => j > idx && isStrictNullishTerm(t, targetText, '===', differsFor) && pureBooleanBetween(terms, idx + 1, j))) {
          return true;
        }
      }
    }

    return false;
  }

  function isTypeofNotObjectTerm(term: TsNode, targetText: string): boolean {
    return isTypeofObjectTerm(term, targetText, true);
  }

  // Runtime-guarded pure expressions for short-circuit absorption: also allows `<`, `<=`, `>`, `>=`
  // when rendered through `relPlaceholder`, which aborts on non-primitives so `valueOf`/`toPrimitive` never runs.
  function isPureRuntimeGuardExpr(node: TsNode): boolean {
    const inner = strip(node);
    if (!inner) return false;
    if (written(inner)) return true;
    if (ts.isIdentifier(inner)) return isSafeGuardIdentifier(inner);
    if (ts.isPropertyAccessExpression(inner) && !inner.questionDotToken && inner.name && ts.isIdentifier(inner.name)) {
      return isPureRuntimeGuardExpr(inner.expression);
    }
    if (ts.isTypeOfExpression(inner) || ts.isVoidExpression(inner)) return isPureRuntimeGuardExpr(inner.expression);
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === K.ExclamationToken) return isPureRuntimeGuardExpr(inner.operand);
    if (ts.isBinaryExpression(inner)) {
      const op = operatorOf(inner);
      if (op === '===' || op === '!==' || op === '&&' || op === '||' || op === '??' ||
          op === '<' || op === '<=' || op === '>' || op === '>=') {
        return isPureRuntimeGuardExpr(inner.left) && isPureRuntimeGuardExpr(inner.right);
      }
      if (op === '==' || op === '!=') {
        const leftNullish = safeNullishLiteral(inner.left);
        const rightNullish = safeNullishLiteral(inner.right);
        return (leftNullish !== undefined && isPureRuntimeGuardExpr(inner.right)) ||
          (rightNullish !== undefined && isPureRuntimeGuardExpr(inner.left));
      }
      return false;
    }
    if (ts.isConditionalExpression(inner)) {
      return isPureRuntimeGuardExpr(inner.condition) && isPureRuntimeGuardExpr(inner.whenTrue) && isPureRuntimeGuardExpr(inner.whenFalse);
    }
    return false;
  }

  function renderPureRuntimeGuard(node: TsNode): string {
    const inner = strip(node);
    if (written(inner) || ts.isIdentifier(inner)) return source(inner);
    if (ts.isPropertyAccessExpression(inner) && !inner.questionDotToken && inner.name && ts.isIdentifier(inner.name)) {
      return `${propPlaceholder}((${renderPureRuntimeGuard(inner.expression)}), ${JSON.stringify(inner.name.text)})`;
    }
    if (ts.isTypeOfExpression(inner)) return `typeof (${renderPureRuntimeGuard(inner.expression)})`;
    if (ts.isVoidExpression(inner)) return `void (${renderPureRuntimeGuard(inner.expression)})`;
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === K.ExclamationToken) {
      return `!(${renderPureRuntimeGuard(inner.operand)})`;
    }
    if (ts.isBinaryExpression(inner)) {
      const op = operatorOf(inner);
      const l = renderPureRuntimeGuard(inner.left);
      const r = renderPureRuntimeGuard(inner.right);
      if (op === '<' || op === '<=' || op === '>' || op === '>=') {
        return `${relPlaceholder}(${JSON.stringify(op)}, (${l}), (${r}))`;
      }
      return `((${l}) ${op} (${r}))`;
    }
    if (ts.isConditionalExpression(inner)) {
      return `((${renderPureRuntimeGuard(inner.condition)}) ? (${renderPureRuntimeGuard(inner.whenTrue)}) : (${renderPureRuntimeGuard(inner.whenFalse)}))`;
    }
    return source(inner);
  }

  // Build forward-only pure guard evaluation steps above `node`. When `cur` is the right-hand operand of an
  // enclosing `&&`, `||`, or `??`, reaching `node` guarantees the left-hand operand already passed without
  // short-circuiting, so `L op v === v` identically and `L` is never re-evaluated.
  function enclosingPureGuard(node: TsNode, canAbsorb: boolean): Record<string, unknown> | null {
    if (!canAbsorb || insideWith(node)) return null;
    const steps: Array<Record<string, unknown>> = [];
    let cur = node;
    for (;;) {
      const [parent, child] = up(cur);
      if (ts.isPrefixUnaryExpression(parent) && parent.operator === K.ExclamationToken) {
        steps.push({ kind: 'not' });
        cur = parent;
        continue;
      }
      if (isLogical(parent)) {
        if (parent.right === child) {
          cur = parent;
          continue;
        }
        if (parent.left === child && isPureRuntimeGuardExpr(parent.right)) {
          steps.push({
            kind: 'logical',
            op: operatorOf(parent),
            rightSpan: [begin(parent.right), parent.right.end],
            rightRendered: renderPureRuntimeGuard(parent.right),
          });
          cur = parent;
          continue;
        }
      }
      break;
    }
    if (!steps.some(step => step.kind === 'logical')) return null;
    return {
      guardSteps: steps,
      guardTruthMode: truthContextKind(cur),
      guardExpression: source(cur),
    };
  }

  // An edit of one expression that a probe can stand for. `operands` are the parts the probe evaluates, in order.
  function probed(node: TsNode, operator: string, operands: TsNode[], shared: Record<string, unknown> = {}) {
    // The probe stands where the expression stands, inside its own parentheses: what encloses them (a template
    // tag, `delete`) still applies to what the probe gives.
    // A probe call cannot itself carry a const assertion (TS1355). Replace the assertion
    // along with a whole literal, leaving assertions around nested edits intact.
    let placement = node;
    if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) {
      let parent = node.parent;
      while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
      if ((ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) && source(parent.type) === 'const') placement = parent;
    }
    const statement = ts.isExpressionStatement(placement.parent);
    const boolean = onlyTruthUsed(node);
    const spans: ByteSpan[] = operands.map(operand => [begin(operand), operand.end]);
    const canAbsorb = ['===', '!==', '==', '!='].includes(operator) || Boolean(shared.pureRightGuard);
    const guardInfo = enclosingPureGuard(node, canAbsorb);
    return (rule: string, form: string, replacement: string, more?: Record<string, unknown>): void => {
      const { ignored, reportOffset, selectionSpan, ...targetedMore } = (more ?? {}) as {
        ignored?: string;
        reportOffset?: number;
        selectionSpan?: ByteSpan;
        [key: string]: unknown;
      };
      return add(rule, node, replacement, { kind: 'observed', placement: [begin(placement), placement.end], statement,
        leading: !statement && begin(placement) === statementStart, mutated: ` ${replacement} ` },
      { targeted: { operator, form, boolean, left: source(operands[0]), ...(guardInfo ?? {}), ...shared, ...targetedMore }, operands: spans,
        ...(reportOffset === undefined ? {} : { reportOffset }),
        ...(selectionSpan === undefined ? {} : { selectionSpan }),
        ...(ignored === undefined ? {} : { ignored }) });
    };
  }

  // A different precedence would regroup an unparenthesized operand, so operands keep their own group.
  const grouped = (side: TsNode): string => ts.isBinaryExpression(side) ? `(${source(side)})` : source(side);

  function isNonNegativeNumericLiteral(expr: TsNode): boolean {
    const inner = strip(expr);
    return Boolean(inner && ts.isNumericLiteral(inner) && Number.isFinite(Number(inner.text)) && Number(inner.text) >= 0);
  }

  function isMathMaxWithNonNeg(callNode: TsNode, targetArg: TsNode): boolean {
    if (!callNode || !ts.isCallExpression(callNode) || ts.isOptionalChain(callNode)) return false;
    const callee = strip(callNode.expression);
    if (!callee || !ts.isPropertyAccessExpression(callee) || callee.questionDotToken ||
        !ts.isIdentifier(callee.expression) || callee.expression.text !== 'Math' ||
        !callee.name || callee.name.text !== 'max' || callNode.arguments.length !== 2) return false;
    const [a0, a1] = callNode.arguments;
    if (strip(a0) === targetArg) return isNonNegativeNumericLiteral(a1);
    if (strip(a1) === targetArg) return isNonNegativeNumericLiteral(a0);
    return false;
  }

  function isClampedNonNegativeMathCall(node: TsNode): boolean {
    if (insideWith(node)) return false;
    const [parent, child] = up(node);
    if (isMathMaxWithNonNeg(parent, child)) return true;
    if (ts.isVariableDeclaration(parent) && parent.initializer === child && parent.name && ts.isIdentifier(parent.name)) {
      const declList = parent.parent;
      const stmt = declList?.parent;
      const block = stmt?.parent;
      if (!declList || !(declList.flags & ts.NodeFlags.Const) || !stmt || !ts.isVariableStatement(stmt) ||
          !block || !ts.isBlock(block)) return false;
      const idx = block.statements.indexOf(stmt);
      if (idx < 0) return false;
      const idName = parent.name.text;
      const refs: TsNode[] = [];
      const collectRefs = (cur: TsNode): void => {
        if (!cur) return;
        // Stop descending into inner blocks/functions that re-declare the same identifier.
        if (cur !== block && (ts.isBlock(cur) || ts.isFunctionLike(cur))) {
          let shadowed = false;
          if (ts.isFunctionLike(cur) && cur.parameters?.some((p) => p.name && ts.isIdentifier(p.name) && p.name.text === idName)) {
            shadowed = true;
          }
          if (ts.isBlock(cur)) {
            for (const s of cur.statements) {
              if (ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => d.name && ts.isIdentifier(d.name) && d.name.text === idName)) {
                shadowed = true;
              }
            }
          }
          if (shadowed) return;
        }
        if (ts.isIdentifier(cur) && cur.text === idName) {
          const p = cur.parent;
          if (!(ts.isPropertyAccessExpression(p) && p.name === cur) &&
              !(ts.isPropertyAssignment(p) && p.name === cur)) {
            refs.push(cur);
          }
        }
        ts.forEachChild(cur, collectRefs);
      };
      for (let i = 0; i < block.statements.length; i++) {
        if (i === idx) continue;
        collectRefs(block.statements[i]);
      }
      if (refs.length === 1) {
        const [refParent, refChild] = up(refs[0]);
        return isMathMaxWithNonNeg(refParent, refChild);
      }
    }
    return false;
  }

  function isHalfStepMulOrDiv(argNode: TsNode): boolean {
    const inner = strip(argNode);
    if (!inner || !ts.isBinaryExpression(inner)) return false;
    const op = operatorOf(inner);
    if (op === '*') {
      const l = strip(inner.left);
      const r = strip(inner.right);
      return (ts.isNumericLiteral(l) && Number(l.text) === 0.5) || (ts.isNumericLiteral(r) && Number(r.text) === 0.5);
    }
    if (op === '/') {
      const r = strip(inner.right);
      return ts.isNumericLiteral(r) && Number(r.text) === 2;
    }
    return false;
  }

  function findNonFalsyConstTableName(leftNode: TsNode): string | null {
    const inner = strip(leftNode);
    if (!inner || (!ts.isElementAccessExpression(inner) && !ts.isPropertyAccessExpression(inner))) return null;
    const base = strip(inner.expression);
    if (!base || !ts.isIdentifier(base)) return null;
    const name = base.text;
    // Bail if `name` is shadowed by any enclosing parameter or local variable binding.
    for (let cur = base.parent; cur && cur !== tree; cur = cur.parent) {
      if (ts.isFunctionLike(cur) && cur.parameters?.some((p) => p.name && ts.isIdentifier(p.name) && p.name.text === name)) return null;
      if (ts.isBlock(cur)) {
        for (const s of cur.statements) {
          if (ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => d.name && ts.isIdentifier(d.name) && d.name.text === name)) {
            return null;
          }
        }
      }
    }
    let tableDecl: TsNode | null = null;
    for (const stmt of tree.statements) {
      if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const)) continue;
      if (stmt.modifiers?.some((m) => m.kind === K.ExportKeyword)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (decl.name && ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
          tableDecl = decl;
          break;
        }
      }
    }
    if (!tableDecl?.initializer) return null;
    let init = strip(tableDecl.initializer);
    while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init))) init = strip(init.expression);
    if (!init || !ts.isObjectLiteralExpression(init) || init.properties.length === 0) return null;
    for (const prop of init.properties) {
      if (!ts.isPropertyAssignment(prop)) return null;
      const keyName = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : null;
      if (keyName === '__proto__') return null;
      const val = strip(prop.initializer!);
      if (!val || !written(val) || writtenFalsy(val) || (ts.isIdentifier(val) && val.text === 'NaN')) return null;
    }
    return name;
  }

  function targetedEdits(node: TsNode): void {
    const operator = operatorOf(node)!;
    const token = node.operatorToken;
    const left = source(node.left);
    const right = source(node.right);
    const boolean = onlyTruthUsed(node);
    const nullishSafeLoose = (operator === '==' || operator === '!=') &&
      (safeNullishLiteral(node.left) !== undefined || safeNullishLiteral(node.right) !== undefined);
    const pureRightGuard = isLogical(node) && isPureRuntimeGuardExpr(node.right);
    const edit = probed(node, operator, [node.left, node.right], {
      ...(nullishSafeLoose ? { nullishSafeLoose: true } : {}),
      ...(pureRightGuard ? {
        pureRightGuard: true,
        rawRightSpan: [begin(node.right), node.right.end],
        rawRightRendered: renderPureRuntimeGuard(node.right),
      } : {}),
    });
    if (operator === 'in') {
      // Written out, `Object.hasOwn(right, left)` evaluates `right` before `left`; preserve left-to-right order when
      // either operand could have side effects (and skip if suspending keywords prevent wrapping in a helper call).
      if (!ownObject() && !hasKnownKey(node.left) && !lacksPrototype(node.right)) {
        const isPureOperand = (expr: TsNode): boolean => {
          const e = strip(expr);
          if (ts.isIdentifier(e) || ts.isStringLiteral(e) || ts.isNumericLiteral(e) ||
              e.kind === K.NoSubstitutionTemplateLiteral || e.kind === K.ThisKeyword ||
              e.kind === K.TrueKeyword || e.kind === K.FalseKeyword || e.kind === K.NullKeyword) return true;
          return ts.isPropertyAccessExpression(e) && isPureOperand(e.expression);
        };
        const hasSuspend = (expr: TsNode): boolean => {
          let found = false;
          const walk = (n: TsNode): void => {
            if (found || ts.isFunctionLike(n)) return;
            if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) { found = true; return; }
            ts.forEachChild(n, walk);
          };
          walk(expr);
          return found;
        };
        if (isPureOperand(node.left) && isPureOperand(node.right)) {
          edit(targetedRules.ownKey, 'hasOwn', `Object.hasOwn(${right}, ${left})`, { right });
        } else if (!hasSuspend(node.left) && !hasSuspend(node.right)) {
          edit(targetedRules.ownKey, 'hasOwn', `((__tmt_k, __tmt_o) => Object.hasOwn(__tmt_o, __tmt_k))(${left}, ${right})`, { right });
        }
      }
      return;
    }
    if (isBinary(node) && arithmeticSwaps.has(operator)) {
      const leftKind = isBinary(strip(node.left)) ? strip(strip(node.left).right) : strip(node.left);
      // Text is joined with `+`; another operator there is a type error and not a wrong program.
      if (isString(strip(node.right)) || isString(leftKind)) return;
      const isAlwaysUnit = (expr: TsNode): boolean => {
        const inner = strip(expr);
        if (ts.isNumericLiteral(inner)) return Number(inner.text) === 1;
        if (ts.isPrefixUnaryExpression(inner) && (inner.operator === K.MinusToken || inner.operator === K.PlusToken)) {
          return isAlwaysUnit(inner.operand);
        }
        if (ts.isConditionalExpression(inner)) {
          return isAlwaysUnit(inner.whenTrue) && isAlwaysUnit(inner.whenFalse);
        }
        return false;
      };
      const skipMulDivSwap = (operator === '*' || operator === '/') && isAlwaysUnit(node.right);
      for (const swap of arithmeticSwaps.get(operator)!) {
        if (skipMulDivSwap && (swap === '/' || swap === '*')) continue;
        edit(targetedRules.arithmetic, swap, `(${grouped(node.left)} ${swap} ${grouped(node.right)})`);
      }
      return;
    }
    if (isBinary(node) && ['===', '!==', '==', '!='].includes(operator)) {
      const meta = {
        ...(isPureEqualityComparison(node.left, node.right) ? { pureOperands: true } : {}),
        ...(operator === '===' || operator === '!==' ? { strictEquality: true } : {}),
      };
      edit(targetedRules.constant, 'true', `(${left}, ${right}, true)`, meta);
      edit(targetedRules.constant, 'false', `(${left}, ${right}, false)`, {
        ...meta,
        ...(operator === '===' && guardedEmptyString(node) ? {
          equivalenceHint: 'likely-equivalent',
          equivalenceReason: 'the preceding guard exits for every falsy value, including the empty string',
        } : {}),
      });
      // typeof never returns an empty string. Only share a selected, non-ignored pure constant.
      if (activeConstants.has(`${begin(node)}:${node.end}:${operator === '!=' || operator === '!=='}`)) {
        const a = strip(node.left);
        const b = strip(node.right);
        if (ts.isTypeOfExpression(a)) redundantStrings.add(b);
        if (ts.isTypeOfExpression(b)) redundantStrings.add(a);
      }
      const written = [nullishLiteral(node.left), nullishLiteral(node.right)];
      // Beside a written null or undefined, the strict and the loose comparison differ for the other of the two.
      if ((written[0] === undefined) === (written[1] === undefined)) return;
      const literalSide = written[0] === undefined ? 1 : 0;
      const literalKind = written[literalSide]!;
      const other = literalKind === 'null' ? 'undefined' : 'null';
      const subjectNode = strip(literalSide ? node.left : node.right);
      const subject = literalSide ? left : right;
      const isNullishEqv = (target: string): boolean => Boolean(typeEquivalence?.isNullishEqualityEquivalent?.(begin(subjectNode), subjectNode.end, target));
      if (operator.length === 3) {
        if (!isShortCircuitNullishEquivalent(node, subjectNode, literalKind, 'loose', other) && !isNullishEqv(other)) {
          edit(targetedRules.nullish, 'loose', swapToken(node, token, operator.slice(0, 2)), { literalSide, differsFor: other, subject });
        }
      } else {
        const strict = operator + '=';
        if (!isShortCircuitNullishEquivalent(node, subjectNode, literalKind, 'strict', other) && !isNullishEqv(other)) {
          edit(targetedRules.nullish, 'strict', swapToken(node, token, strict), { literalSide, differsFor: other, subject });
        }
        if (!isShortCircuitNullishEquivalent(node, subjectNode, literalKind, 'other', literalKind) && !isNullishEqv(literalKind)) {
          edit(targetedRules.nullish, 'other', literalSide ? `${left} ${strict} ${other}` : `${other} ${strict} ${right}`,
            { literalSide, differsFor: literalKind, subject });
        }
      }
    } else if (isLogical(node) && !staysInPlace(node.right)) {
      const operand = grouped;
      const isPureRight = written(node.right);
      const more = { thunk: true, ...(isPureRight ? { pureRight: true, rightText: right } : {}) };
      const leftStripped = strip(node.left);
      const isChainedLeft = isLogical(leftStripped);
      const alwaysTruthy = alwaysMatches(leftStripped);
      // `s.match(/x*/) && y` is `y` for every text.
      if (!alwaysTruthy || operator !== '&&') edit(targetedRules.ignored, 'left', `(${left}, ${right})`, {
        ...more,
        ...(isChainedLeft ? { reportOffset: begin(token), selectionSpan: [begin(token), token.end] } : { selectionSpan: [begin(leftStripped), leftStripped.end] }),
        leftSpan: [begin(leftStripped), leftStripped.end],
      });
      // The fallback of a search that finds something in every text never runs.
      if (alwaysTruthy && operator !== '&&') return;
      const rightNode = strip(node.right);
      if (!isDiscarded(node)) edit(targetedRules.ignored, 'right', `(${left} ${operator} (${right}, ${ignoredValue[operator]}))`, {
        ...more,
        ...(isPureRight && (source(strip(node.right)) === ignoredValue[operator] ||
          (boolean && (operator === '&&' ? !writtenFalsy(node.right) : writtenFalsy(node.right)))) ? {
          equivalenceHint: 'likely-equivalent',
          equivalenceReason: 'The literal right operand already has the replacement value in this context.',
        } : {}),
        ...(!boolean && operator !== '&&' && writtenFalsy(node.right) && source(strip(node.right)) !== ignoredValue[operator] ? { unfit: true } : {}),
        rightSpan: [begin(rightNode), rightNode.end],
        reportOffset: begin(node.right),
        selectionSpan: [begin(node.right), node.right.end],
      });
      // Only `??` and non-boolean `||` can emit `nullish-fallback/v1`; avoid triggering lazy type-checking for `&&`.
      const canEmitFallback = operator === '??' || (operator === '||' && !boolean);
      if (!canEmitFallback) return;
      // After a boolean `??` never reaches its right side, which is what `ignored-operand/v1` tries already.
      if (operator === '||' && alwaysBoolean(node.left)) return;
      // Where only the truth is used, a written falsy fallback makes `??` and `||` the same for every value.
      if (boolean && writtenFalsy(node.right)) return;
      const rawRightFalsy = falsyLiteralLabel(node.right);
      const rightFalsy = rawRightFalsy === 'NaN' && typeEquivalence?.hasLocalNaNBinding?.(begin(rightNode), rightNode.end)
        ? undefined
        : rawRightFalsy;
      const leftNode = strip(node.left);
      if (typeEquivalence?.isNullishFallbackEquivalent?.(begin(leftNode), leftNode.end, rightFalsy)) return;
      const possibleFalsy = typeEquivalence?.possibleNullishFallbackFalsy?.(begin(leftNode), leftNode.end) ?? null;
      const constTableName = operator === '??' ? findNonFalsyConstTableName(leftNode) : null;
      const fallback = withoutTypeAssertion(node.right);
      const fallbackMore = {
        ...more,
        ...(operator === '||' && (ts.isObjectLiteralExpression(fallback) || ts.isArrayLiteralExpression(fallback)) ? { collectionFallback: true } : {}),
        ...(rightFalsy ? { rightFalsy } : {}),
        ...(possibleFalsy?.length ? { possibleFalsy } : {}),
        ...(constTableName ? {
          equivalenceHint: 'likely-equivalent',
          equivalenceReason: `likely equivalent: all own entries in ${constTableName} are non-falsy literals (only differs if an inherited prototype property is falsy)`,
        } : {}),
        evidence: true,
        reportOffset: begin(token),
        selectionSpan: [begin(token), token.end],
      };
      if (operator === '??') edit(targetedRules.fallback, 'or', `(${operand(node.left)} || ${operand(node.right)})`, fallbackMore);
      else edit(targetedRules.fallback, 'nullish', `(${operand(node.left)} ?? ${operand(node.right)})`, fallbackMore);
    }
  }

  const rename = (node: TsNode, name: TsNode, to: string): string => text.slice(begin(node), begin(name)) + to + text.slice(name.end, node.end);

  // A file that binds or reassigns a global name itself (a parameter, a variable, a function, an import,
  // or a bare assignment) is not guaranteed to be calling the built-in one.
  function bindsIdentifier(targetName: string, pattern: RegExp): boolean {
    if (!pattern.test(text) && !text.includes('\\u')) return false;
    let found = false;
    (function look(inner: TsNode): void {
      if (found) return;
      if (ts.isIdentifier(inner) && inner.text === targetName &&
          !(ts.isPropertyAssignment(inner.parent) && inner.parent.name === inner) &&
          isAssignmentTarget(inner)) {
        found = true;
        return;
      }
      const name = inner.name;
      if (name !== undefined && ts.isIdentifier(name) && name.text === targetName) {
        if (ts.isImportSpecifier(inner)) {
          const clause = inner.parent?.parent;
          found = !inner.isTypeOnly && !clause?.isTypeOnly;
        } else if (ts.isImportClause(inner)) {
          found = !inner.isTypeOnly;
        } else if (ts.isNamespaceImport(inner)) {
          found = !inner.parent?.isTypeOnly;
        } else if (ts.isImportEqualsDeclaration(inner)) {
          found = !inner.isTypeOnly;
        } else {
          found = ts.isParameter(inner) || ts.isVariableDeclaration(inner) ||
            ts.isBindingElement(inner) || ts.isFunctionDeclaration(inner) || ts.isClassDeclaration(inner) ||
            ts.isFunctionExpression(inner) || ts.isClassExpression(inner);
        }
      }
      if (!found) ts.forEachChild(inner, look);
    })(tree);
    return found;
  }
  let bindsMath: boolean | undefined;
  function ownMath(): boolean {
    if (bindsMath === undefined) bindsMath = bindsIdentifier('Math', /\bMath\b(?!\s*(?:\.|\?\.|\[))/);
    return bindsMath;
  }
  let bindsBoolean: boolean | undefined;
  function ownBoolean(): boolean {
    if (bindsBoolean === undefined) bindsBoolean = bindsIdentifier('Boolean', /\bBoolean\b/);
    return bindsBoolean;
  }
  let bindsRegExp: boolean | undefined;
  function ownRegExp(): boolean {
    if (bindsRegExp === undefined) bindsRegExp = bindsIdentifier('RegExp', /\bRegExp\b/);
    return bindsRegExp;
  }
  let bindsObject: boolean | undefined;
  function ownObject(): boolean {
    if (bindsObject === undefined) bindsObject = bindsIdentifier('Object', /\bObject\b(?!\s*(?:\.|\?\.|\[))/);
    return bindsObject;
  }
  const isModuleFile = ts.isExternalModule(tree) || /\.(?:mjs|mts)$/i.test(file);
  let mayMentionUndefined: boolean | undefined;
  function bindingNameContains(nameNode: TsNode | undefined, target: string): boolean {
    if (!nameNode) return false;
    if (ts.isIdentifier(nameNode)) return nameNode.text === target;
    if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      return nameNode.elements.some((el) => ts.isBindingElement(el) && bindingNameContains(el.name, target));
    }
    return false;
  }
  function isNodeInside(inner: TsNode | undefined, outer: TsNode | undefined): boolean {
    return Boolean(inner && outer && inner.pos >= outer.pos && inner.end <= outer.end);
  }
  function hasHoistedVarInScope(scopeRoot: TsNode, target: string): boolean {
    let found = false;
    (function walkVar(inner: TsNode): void {
      if (found) return;
      if (inner !== scopeRoot && ts.isFunctionLike(inner)) return;
      if (ts.isVariableDeclarationList(inner) && (inner.flags & ts.NodeFlags.BlockScoped) === 0) {
        if (inner.declarations.some((d) => bindingNameContains(d.name, target))) {
          found = true;
          return;
        }
      }
      ts.forEachChild(inner, walkVar);
    })(scopeRoot);
    return found;
  }
  function resolveStatementsDeclaration(stmts: TsNode[], target: string, refOffset: number, atScriptRoot: boolean): string | null {
    for (const stmt of stmts) {
      if (ts.isVariableStatement(stmt)) {
        const list = stmt.declarationList;
        const decl = list.declarations.find((d) => bindingNameContains(d.name, target));
        if (!decl) continue;
        if ((list.flags & ts.NodeFlags.BlockScoped) === 0) {
          return atScriptRoot ? 'unsafe' : 'safe';
        }
        return decl.end <= refOffset ? 'safe' : 'unsafe';
      }
      if (ts.isFunctionDeclaration(stmt) && stmt.name && ts.isIdentifier(stmt.name) && stmt.name.text === target) {
        return atScriptRoot ? 'unsafe' : 'safe';
      }
      if ((ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name && ts.isIdentifier(stmt.name) && stmt.name.text === target) {
        return 'unsafe';
      }
      if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
        const clause = stmt.importClause;
        if (clause.name?.text === target) return 'unsafe';
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings) && clause.namedBindings.name?.text === target) return 'unsafe';
          if (ts.isNamedImports(clause.namedBindings) &&
              clause.namedBindings.elements.some((el) => !el.isTypeOnly && el.name?.text === target)) return 'unsafe';
        }
      }
      if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly && stmt.name?.text === target) {
        return 'unsafe';
      }
    }
    return null;
  }
  // Classify how `ident` resolves lexically:
  // - `'safe'`: declarative local/parameter/module binding guaranteed initialized and free of global getters/TDZ
  // - `'unsafe'`: bound in scope, but potentially in TDZ, script global var, or live import binding
  // - `'unbound'`: no enclosing declaration (resolves against globalThis or throws ReferenceError)
  function resolveIdentifierBinding(ident: TsNode, targetName: string = ident.text): string {
    const refOffset = begin(ident);
    for (let cur = ident?.parent; cur; cur = cur.parent) {
      if (ts.isFunctionLike(cur)) {
        if (cur.parameters?.some((p) => bindingNameContains(p.name, targetName))) {
          return cur.body && isNodeInside(ident, cur.body) ? 'safe' : 'unsafe';
        }
        if (cur.body && hasHoistedVarInScope(cur.body, targetName)) return 'safe';
        // Only named FunctionExpression / FunctionDeclaration bind their own name inside their body;
        // object/class methods and accessors (`{ flag() { return flag; } }`) do NOT bind `flag` lexically.
        if ((ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur)) &&
            cur.name && ts.isIdentifier(cur.name) && cur.name.text === targetName) {
          return ts.isFunctionDeclaration(cur) && ts.isSourceFile(cur.parent) && !isModuleFile ? 'unsafe' : 'safe';
        }
      } else if (ts.isClassLike(cur)) {
        if (cur.name && ts.isIdentifier(cur.name) && cur.name.text === targetName) return 'unsafe';
      } else if (ts.isCatchClause(cur)) {
        if (bindingNameContains(cur.variableDeclaration?.name, targetName)) {
          return isNodeInside(ident, cur.block) ? 'safe' : 'unsafe';
        }
      } else if (ts.isForStatement(cur) || ts.isForInStatement(cur) || ts.isForOfStatement(cur)) {
        if (cur.initializer && ts.isVariableDeclarationList(cur.initializer) &&
            cur.initializer.declarations.some((d) => bindingNameContains(d.name, targetName))) {
          return (cur.initializer.flags & ts.NodeFlags.BlockScoped) !== 0 && !isNodeInside(ident, cur.initializer)
            ? 'safe'
            : 'unsafe';
        }
      } else if (ts.isBlock(cur) || ts.isModuleBlock(cur)) {
        const hit = resolveStatementsDeclaration(cur.statements, targetName, refOffset, false);
        if (hit) return hit;
      } else if (ts.isCaseBlock(cur)) {
        for (const clause of cur.clauses) {
          const hit = resolveStatementsDeclaration(clause.statements, targetName, refOffset, false);
          if (hit) return hit;
        }
      } else if (ts.isSourceFile(cur)) {
        const atScriptRoot = !isModuleFile;
        const hit = resolveStatementsDeclaration(cur.statements, targetName, refOffset, atScriptRoot);
        if (hit) return hit;
        if (hasHoistedVarInScope(cur, targetName)) return atScriptRoot ? 'unsafe' : 'safe';
      }
    }
    return 'unbound';
  }
  function isUndefinedBoundAt(node: TsNode): boolean {
    if (mayMentionUndefined === undefined) {
      mayMentionUndefined = /\bundefined\b/.test(text) || text.includes('\\u');
    }
    if (!mayMentionUndefined) return false;
    return resolveIdentifierBinding(node, 'undefined') !== 'unbound';
  }
  function isSafeGuardIdentifier(ident: TsNode): boolean {
    if (insideWith(ident)) return false;
    if (ident.text === 'undefined') return !isUndefinedBoundAt(ident);
    return resolveIdentifierBinding(ident, ident.text) === 'safe';
  }
  function insideWith(node: TsNode): boolean {
    for (let cur = node?.parent; cur; cur = cur.parent) {
      if (ts.isWithStatement(cur)) return true;
    }
    return false;
  }

  function isMathCall(node: TsNode, expectedName: string): boolean {
    if (!ts.isCallExpression(node) || ts.isOptionalChain(node) || node.arguments.length !== 2 || node.arguments.some(ts.isSpreadElement)) return false;
    const c = node.expression;
    return ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === 'Math' &&
      Boolean(c.name && ts.isIdentifier(c.name) && c.name.text === expectedName);
  }

  function hasTopLevelAlternative(pattern: string, unicodeSets: boolean): boolean {
    let groups = 0;
    let classes = 0;
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i];
      if (ch === '\\') i++;
      else if (ch === '[' && (!classes || unicodeSets)) classes++;
      else if (classes) {
        if (ch === ']') classes--;
      } else if (ch === '(') groups++;
      else if (ch === ')') groups--;
      else if (ch === '|' && !groups) return true;
    }
    return false;
  }

  function hasUnescapedTrailingDollar(pattern: string): boolean {
    if (!pattern.endsWith('$')) return false;
    let slashes = 0;
    for (let i = pattern.length - 2; i >= 0 && pattern[i] === '\\'; i--) slashes++;
    return slashes % 2 === 0;
  }

  function compilesRegex(pattern: string, flags: string): boolean {
    try { new RegExp(pattern, flags); return true; } catch { return false; }
  }

  // The initializer of the `const` that `ident` refers to, or null where another kind of binding may be meant.
  function constInitializerOf(ident: TsNode): TsNode | null {
    const target = ident.text;
    if (insideWith(ident)) return null;
    for (let cur = ident.parent; cur; cur = cur.parent) {
      if (ts.isBlock(cur) || ts.isModuleBlock(cur) || ts.isSourceFile(cur)) {
        for (const statement of cur.statements) {
          if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
          const found = statement.declarationList.declarations.find((d) => d.name && ts.isIdentifier(d.name) && d.name.text === target);
          if (found) return found.initializer ?? null;
        }
        if (cur.statements.some((statement) => ts.isModuleDeclaration(statement) && statement.name?.text === target) ||
            hasHoistedVarInScope(cur, target) || resolveStatementsDeclaration(cur.statements, target, begin(ident), false)) return null;
      } else if (ts.isCaseBlock(cur)) {
        if (cur.clauses.some((clause) => resolveStatementsDeclaration(clause.statements, target, begin(ident), false))) return null;
      } else if (ts.isFunctionLike(cur) || ts.isClassLike(cur)) {
        // The name of a method or an accessor is not a binding inside it.
        const bindsOwnName = ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur) || ts.isClassLike(cur);
        if ((bindsOwnName && bindingNameContains(cur.name, target)) || cur.parameters?.some((p) => bindingNameContains(p.name, target))) return null;
      } else if (ts.isCatchClause(cur)) {
        if (bindingNameContains(cur.variableDeclaration?.name, target)) return null;
      } else if (ts.isForStatement(cur) || ts.isForInStatement(cur) || ts.isForOfStatement(cur)) {
        if (cur.initializer && ts.isVariableDeclarationList(cur.initializer) &&
            cur.initializer.declarations.some((d) => bindingNameContains(d.name, target))) return null;
      }
    }
    return null;
  }

  // `/x/g`, `new RegExp(x, 'g')`, or a constant of this file that holds one of them. With it `replace` and
  // `replaceAll` do the same.
  function isGlobalRegExp(node: TsNode): boolean {
    const written = withoutTypeAssertion(node);
    const inner = ts.isIdentifier(written) ? withoutTypeAssertion(constInitializerOf(written) ?? written) : written;
    if (ts.isRegularExpressionLiteral(inner)) return inner.text.slice(inner.text.lastIndexOf('/') + 1).includes('g');
    if (!(ts.isNewExpression(inner) || (ts.isCallExpression(inner) && !ts.isOptionalChain(inner)))) return false;
    if (!ts.isIdentifier(inner.expression) || inner.expression.text !== 'RegExp' || inner.arguments?.length !== 2) return false;
    const [pattern, flags] = inner.arguments;
    const flagText = strip(flags);
    return !ts.isSpreadElement(pattern) && (ts.isStringLiteral(flagText) || ts.isNoSubstitutionTemplateLiteral(flagText)) &&
      flagText.text.includes('g') && !ownRegExp();
  }

  function withoutTypeAssertion(node: TsNode): TsNode {
    let inner = strip(node);
    while (ts.isAsExpression(inner) || ts.isSatisfiesExpression?.(inner) || ts.isNonNullExpression(inner) || ts.isTypeAssertionExpression(inner)) {
      inner = strip(inner.expression);
    }
    return inner;
  }

  function literalPrimitiveValue(node: TsNode): { ok: boolean; value?: string | number | bigint | boolean | null } {
    const inner = strip(node);
    if (ts.isNumericLiteral(inner)) return { ok: true, value: Number(inner.text) };
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === K.MinusToken && ts.isNumericLiteral(inner.operand)) {
      return { ok: true, value: -Number(inner.operand.text) };
    }
    if (ts.isBigIntLiteral(inner)) return { ok: true, value: BigInt(inner.text.slice(0, -1)) };
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === K.MinusToken && ts.isBigIntLiteral(inner.operand)) {
      return { ok: true, value: -BigInt(inner.operand.text.slice(0, -1)) };
    }
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return { ok: true, value: inner.text };
    if (inner.kind === K.TrueKeyword) return { ok: true, value: true };
    if (inner.kind === K.FalseKeyword) return { ok: true, value: false };
    if (inner.kind === K.NullKeyword) return { ok: true, value: null };
    return { ok: false };
  }

  const skippedMathCalls = new Set<TsNode>();

  function targetedCall(node: TsNode): void {
    const callee = node.expression;
    if (!ts.isPropertyAccessExpression(callee) || !callee.name || !ts.isIdentifier(callee.name) || ts.isOptionalChain(node) ||
        callee.expression.kind === K.SuperKeyword || node.arguments.some(ts.isSpreadElement)) return;
    const name = callee.name.text;
    const args = node.arguments;
    if (ts.isIdentifier(callee.expression) && callee.expression.text === 'Math') {
      if (ownMath() || skippedMathCalls.has(node)) return;
      if ((name === 'max' || name === 'min') && args.length === 2) {
        const innerName = name === 'max' ? 'min' : 'max';
        const innerPos = isMathCall(strip(args[0]), innerName) ? 0 : isMathCall(strip(args[1]), innerName) ? 1 : -1;
        if (innerPos !== -1 && !staysInPlace(args[0]) && !staysInPlace(args[1])) {
          const inner = strip(args[innerPos]);
          const outerOther = args[1 - innerPos];
          const [ia, ib] = inner.arguments;
          const ordered = innerPos === 0 ? [ia, ib, outerOther] : [outerOther, ia, ib];
          const pures = ordered.map(arg => written(arg) ? 1 : 0);
          const beforeClamp = candidates;
          const edit = probed(node, 'clamp', ordered, { clampMeta: { outer: name, inner: innerName, innerPos, pures } });
          edit(targetedRules.clampBound, 'dropOuter', source(inner), { boundKind: name === 'min' ? 'upper' : 'lower' });
          const aLit = written(ia);
          const bLit = written(ib);
          if (aLit !== bLit) {
            const keepIdx = aLit ? 1 : 0;
            const keptNode = inner.arguments[keepIdx];
            const innerReplacement = innerPos === 0 ? `Math.${name}(${source(keptNode)}, ${source(outerOther)})`
              : `Math.${name}(${source(outerOther)}, ${source(keptNode)})`;
            edit(targetedRules.clampBound, keepIdx === 0 ? 'dropInnerB' : 'dropInnerA', innerReplacement,
              { boundKind: innerName === 'min' ? 'upper' : 'lower' });
          }
          if (candidates > beforeClamp) skippedMathCalls.add(inner);
          return;
        }
        if (!staysInPlace(args[0]) && !staysInPlace(args[1])) {
          probed(node, name, [callee.expression, args[0], args[1]])(
            targetedRules.extreme, name === 'max' ? 'min' : 'max', rename(node, callee.name, name === 'max' ? 'min' : 'max'),
          );
        }
      } else if (roundingSwaps.has(name) && args.length === 1) {
        const edit = probed(node, name, [args[0]]);
        const roundingEq = (name === 'floor' || name === 'trunc') ? classifyRoundingEquivalence(args[0], ts as unknown as Parameters<typeof classifyRoundingEquivalence>[1]) : null;
        const clampedNonNeg = (name === 'floor' || name === 'trunc') && isClampedNonNegativeMathCall(node);
        const halfStep = isHalfStepMulOrDiv(args[0]);
        const nonNegativeArg = isProvablyNonNegativeNode(args[0], ts as unknown as Parameters<typeof isProvablyNonNegativeNode>[1]) || roundingEq?.kind === 'likely-equivalent';
        for (const swap of roundingSwaps.get(name)!) {
          const isFloorTrunc = (name === 'floor' && swap === 'trunc') || (name === 'trunc' && swap === 'floor');
          const isRoundCeil = (name === 'round' && swap === 'ceil') || (name === 'ceil' && swap === 'round');
          const baseExtra = nonNegativeArg ? { nonNegativeArg: true } : {};
          if (isFloorTrunc && roundingEq?.kind === 'equivalent') {
            edit(targetedRules.rounding, swap, rename(node, callee.name, swap), { ...baseExtra, ignored: roundingEq.reason });
          } else if (isFloorTrunc && clampedNonNeg) {
            edit(targetedRules.rounding, swap, rename(node, callee.name, swap), {
              ...baseExtra,
              equivalenceHint: 'likely-equivalent',
              equivalenceReason: 'likely equivalent: clamped to >= 0 by Math.max(..., 0), so Math.floor and Math.trunc return the same value for all finite inputs',
            });
          } else if (isFloorTrunc && roundingEq?.kind === 'likely-equivalent') {
            edit(targetedRules.rounding, swap, rename(node, callee.name, swap),
              { ...baseExtra, equivalenceHint: 'likely-equivalent', equivalenceReason: roundingEq.reason });
          } else if (isRoundCeil && halfStep) {
            edit(targetedRules.rounding, swap, rename(node, callee.name, swap), {
              ...baseExtra,
              equivalenceHint: 'likely-equivalent',
              equivalenceReason: 'likely equivalent: Math.round and Math.ceil agree on all integers and .5 half-integers (differs on non-half fractions like 2.25 * 0.5)',
            });
          } else {
            edit(targetedRules.rounding, swap, rename(node, callee.name, swap), baseExtra);
          }
        }
      }
    } else if ((name === 'sort' || name === 'toSorted') && args.length === 1 && ascending(args[0])) {
      // Without its comparison a sort orders numbers as text: 10 before 9.
      probed(node, name, [callee.expression, args[0]])(targetedRules.order, 'default', text.slice(begin(node), args.pos) + ')');
    } else if (endSwaps.has(name) && args.length === 1) {
      if ((name === 'indexOf' || name === 'lastIndexOf' || name === 'findIndex' || name === 'findLastIndex') && onlyAsksForMatch(node)) return;
      probed(node, name, [callee.expression, args[0]])(targetedRules.ends, endSwaps.get(name)!, rename(node, callee.name, endSwaps.get(name)!));
    } else if (name === 'at' && args.length === 1 && ['0', '-1'].includes(source(args[0]).replace(/\s/g, ''))) {
      const first = source(args[0]) === '0';
      const lengthOneHint = lengthOneGuardHint(callee.expression, node);
      probed(node, first ? 'at0' : 'at-1', [callee.expression])(targetedRules.ends, first ? 'at-1' : 'at0',
        text.slice(begin(node), begin(args[0])) + (first ? '-1' : '0') + text.slice(args[0].end, node.end),
        lengthOneHint);
    } else if ((name === 'startsWith' || name === 'endsWith') && args.length === 1 && !staysInPlace(args[0])) {
      probed(node, name, [callee.expression, args[0]])(targetedRules.prefixSubstring, 'includes', rename(node, callee.name, 'includes'));
    } else if (name === 'replace' && args.length === 2 && ts.isRegularExpressionLiteral(strip(args[0]))) {
      const literal = strip(args[0]);
      const raw = source(literal);
      const close = raw.lastIndexOf('/');
      const pattern = raw.slice(1, close);
      const flags = raw.slice(close + 1);
      if (!flags.includes('g') || flags.includes('y')) return;
      if (!flags.includes('m') && (pattern.startsWith('^') || hasUnescapedTrailingDollar(pattern)) &&
          !hasTopLevelAlternative(pattern, flags.includes('v'))) return;
      add(targetedRules.replaceMultiplicity, literal, raw.slice(0, close + 1) + flags.replace('g', ''), undefined, {
        targeted: { operator: 'regexReplace', form: 'dropGlobal', left: source(callee.expression) },
      });
    } else if ((name === 'replace' || name === 'replaceAll') && args.length === 2 && !ts.isRegularExpressionLiteral(strip(args[0])) &&
        !isGlobalRegExp(args[0]) && !staysInPlace(args[0]) && !staysInPlace(args[1])) {
      const swapped = name === 'replace' ? 'replaceAll' : 'replace';
      const search = strip(args[0]);
      // The type of a search written as text is not asked for: that would load the type checker for nothing.
      const typedRegExp = !isString(search) && typeEquivalence?.isRegExp?.(begin(search), search.end);
      probed(node, name, [callee.expression, args[0], args[1]])(targetedRules.replaceMultiplicity, swapped, rename(node, callee.name, swapped),
        typedRegExp ? { ignored: regExpSearchReason } : undefined);
    } else if ((name === 'every' || name === 'some') && args.length === 1 && !staysInPlace(args[0])) {
      const swapped = name === 'every' ? 'some' : 'every';
      probed(node, name, [callee.expression, args[0]])(targetedRules.quantifierSwap, swapped, rename(node, callee.name, swapped));
    } else if (name === 'includes' && args.length === 1 && !staysInPlace(args[0])) {
      const recv = strip(callee.expression);
      if (ts.isArrayLiteralExpression(recv) && recv.elements.length >= 2 && recv.elements.length <= 16) {
        const parsed = recv.elements.map((el) => ts.isSpreadElement(el) ? { ok: false } : literalPrimitiveValue(el));
        if (parsed.every((entry) => entry.ok)) {
          const elems = recv.elements.map((el) => source(el));
          // SameValueZero duplicate values cannot change `includes` when only one copy is pruned.
          const sameValueZero = (a: unknown, b: unknown): boolean => a === b || (a !== a && b !== b);
          const counts = parsed.map((a) => parsed.filter((b) => sameValueZero(a.value, b.value)).length);
          const prunable = counts.map((count: number, idx: number) => count === 1 ? idx : -1).filter((idx: number) => idx >= 0);
          if (prunable.length) {
            // One edit stands for the whole list. The last literal is the likeliest to have no test: lists grow at the end.
            const j = prunable.at(-1)!;
            const kept = elems.filter((_, idx) => idx !== j);
            probed(node, 'literalIncludes', [args[0]], { setElems: elems, argName: source(args[0]) })(
              targetedRules.literalSetPrune, `prune:${j}`, `[${kept.join(', ')}].includes(${source(args[0])})`, { pruned: elems[j] });
          }
        }
      }
    } else if (name === 'catch' && args.length === 1) {
      promiseCatch(node, args[0]);
    } else if (name === 'get' && args.length === 1 && !staysInPlace(args[0]) && onlyTruthUsed(node)) {
      // Something that is known not to be a map has no `has` to ask, and a value that is never falsy gives no difference.
      const receiver = strip(callee.expression);
      if (typeEquivalence?.isMap?.(begin(receiver), receiver.end) === false) return;
      if (typeEquivalence?.possibleNullishFallbackFalsy?.(begin(node), node.end)?.length === 0) return;
      probed(node, 'get', [callee.expression, args[0]])(targetedRules.ownKey, 'has', rename(node, callee.name, 'has'));
    } else if (name === 'test' && args.length === 1 && !staysInPlace(args[0])) {
      const recv = strip(callee.expression);
      if (recv.kind === K.RegularExpressionLiteral) {
        const raw = source(recv);
        const close = raw.lastIndexOf('/');
        const pattern = raw.slice(1, close);
        const flags = raw.slice(close + 1);
        const alts: [string, string][] = [];
        if (pattern.startsWith('^') && compilesRegex(pattern.slice(1), flags)) {
          alts.push(['dropStart', pattern.slice(1)]);
        }
        if (hasUnescapedTrailingDollar(pattern) && compilesRegex(pattern.slice(0, -1), flags)) {
          alts.push(['dropEnd', pattern.slice(0, -1)]);
        }
        if (alts.length) {
          const altMap = Object.fromEntries(alts);
          const edit = probed(node, 'regexTest', [args[0]], { regexMeta: { pattern, flags, alts: altMap }, argName: source(args[0]) });
          for (const [form, altPattern] of alts) {
            const regexLiteralReplacement = `/${altPattern || '(?:)'}/${flags}`;
            edit(targetedRules.regexAnchor, form, `${regexLiteralReplacement}.test(${source(args[0])})`, {
              regexLiteralSpan: [begin(recv), recv.end],
              regexLiteralReplacement,
            });
          }
        }
      }
    }
  }

  // `s.match(/x*/)`, `/x*/.test(s)` and `/x*/.exec(s)`: a pattern that matches the empty text, and asks nothing about
  // what stands around it, matches at the start of every text.
  function alwaysMatches(node: TsNode): boolean {
    const call = withoutTypeAssertion(node);
    if (!ts.isCallExpression(call) || ts.isOptionalChain(call) || call.arguments.length !== 1 || !ts.isPropertyAccessExpression(call.expression)) return false;
    const method = call.expression.name!.text;
    const searched = withoutTypeAssertion(method === 'match' ? call.arguments[0] : call.expression.expression);
    if (!['match', 'test', 'exec'].includes(method) || !ts.isRegularExpressionLiteral(searched)) return false;
    const close = searched.text.lastIndexOf('/');
    const pattern = searched.text.slice(1, close);
    const flags = searched.text.slice(close + 1);
    if (flags.includes('v') || !compilesRegex(pattern, flags)) return false;
    // Without escaped characters and classes, what is left of `$`, `\b` and lookarounds asks about the surroundings.
    if (/\\[bB]/.test(pattern) || /\$|\(\?<?[=!]/.test(pattern.replace(/\\./g, '').replace(/\[[^\]]*\]/g, ''))) return false;
    return new RegExp(pattern, flags).test('');
  }

  // `list.indexOf(x) === -1` and its like: whether there is a match, which both ends of the search answer alike.
  function onlyAsksForMatch(node: TsNode): boolean {
    const [parent, child] = up(node);
    if (ts.isPrefixUnaryExpression(parent) && parent.operator === K.TildeToken) return onlyTruthUsed(parent);
    if (!ts.isBinaryExpression(parent)) return false;
    const onLeft = parent.left === child;
    const bound = literalPrimitiveValue(onLeft ? parent.right : parent.left);
    if (!bound.ok) return false;
    const mirrored: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
    const operator = operatorOf(parent)!;
    const asked = onLeft ? operator : mirrored[operator] ?? operator;
    return bound.value === -1 ? ['===', '!==', '==', '!=', '>', '<='].includes(asked) : bound.value === 0 && ['<', '>='].includes(asked);
  }

  // A key written in the code, or of a type that lists its values: the question is which kind of object this is, and
  // no test would ask it with an inherited name.
  function hasKnownKey(node: TsNode): boolean {
    const key = withoutTypeAssertion(node);
    if (ts.isPrivateIdentifier(key) || written(key)) return true;
    if (ts.isPropertyAccessExpression(key) && ts.isIdentifier(key.expression) && key.expression.text === 'Symbol') return true;
    const constant = ts.isIdentifier(key) ? constInitializerOf(key) : null;
    return Boolean(constant && written(withoutTypeAssertion(constant))) || Boolean(typeEquivalence?.isLiteralKey?.(begin(key), key.end));
  }

  // A constant of this file made by `Object.create(null)` inherits nothing.
  function lacksPrototype(node: TsNode): boolean {
    const object = withoutTypeAssertion(node);
    const made = ts.isIdentifier(object) ? constInitializerOf(object) : object;
    if (!made) return false;
    const call = withoutTypeAssertion(made);
    return ts.isCallExpression(call) && source(call.expression) === 'Object.create' && call.arguments.length === 1 && nullishLiteral(call.arguments[0]) === 'null';
  }

  const relationalOrLogical = new Set([...equality.keys(), ...logical.keys()]);
  // Names that tell where the code runs. The tests run in one place, so the other answer is not theirs to give.
  const environmentName = /^(?:__\w+__|DEV|PROD|SSR|DEBUG|(?:is|in|IS_|IN_)(?:Browser|Server|Client|Node|NodeJS|Deno|Bun|SSR|Dev|Development|Prod|Production|Test|CI|Windows|Mac|MacOS|Linux|BROWSER|SERVER|CLIENT|NODE|DENO|BUN|DEV|DEVELOPMENT|PROD|PRODUCTION|TEST|WINDOWS|MAC|MACOS|LINUX))$/;
  const environmentObjects = new Set(['process', 'globalThis', 'window', 'document', 'navigator', 'self', 'Deno', 'Bun']);

  function contains(root: TsNode, matches: (node: TsNode) => boolean): boolean {
    let found = false;
    (function look(node: TsNode): void {
      if (found) return;
      if (matches(node)) found = true;
      else ts.forEachChild(node, look);
    })(root);
    return found;
  }

  const asksEnvironment = (node: TsNode): boolean => ts.isMetaProperty(node) || (ts.isIdentifier(node) &&
    !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
    (environmentObjects.has(node.text) || (environmentName.test(node.text) && !isCalledWithValue(node))) && !isParameterOrLocal(node));

  // `isNode(value)` asks about the value.
  function isCalledWithValue(node: TsNode): boolean {
    return ts.isCallExpression(node.parent) && node.parent.expression === node && node.parent.arguments.length > 0;
  }

  // `window` as a parameter is a value of the program and not the page's own.
  function isParameterOrLocal(ident: TsNode): boolean {
    for (let cur = ident.parent; cur; cur = cur.parent) {
      if (ts.isFunctionLike(cur) && (cur.parameters?.some((parameter) => bindingNameContains(parameter.name, ident.text)) ||
          (cur.body && ts.isBlock(cur.body) && resolveStatementsDeclaration(cur.body.statements, ident.text, Infinity, false) !== null))) return true;
    }
    return false;
  }

  function leavingStatement(node: TsNode): TsNode | null {
    const last = ts.isBlock(node) ? node.statements.at(-1) : node;
    return last && (ts.isReturnStatement(last) || ts.isThrowStatement(last) || ts.isContinueStatement(last)) ? last : null;
  }

  // The branch that no value should reach: it names the type `never`, calls `assertNever`, or throws about a value
  // that has no type left.
  function isExhaustivenessCheck(guard: TsNode, leaving: TsNode): boolean {
    const body = guard.thenStatement;
    if (contains(body, (node) => node.kind === K.NeverKeyword ||
        (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(?:assert|expect|is)?_?(?:never|unreachable|exhaustive\w*)$/i.test(node.expression.text)))) return true;
    return Boolean(typeEquivalence?.isNever) && ts.isThrowStatement(leaving) &&
      contains(leaving, (node) => ts.isIdentifier(node) && typeEquivalence!.isNever!(begin(node), node.end));
  }

  // `if (!verify(sig)) return null;`: a guard whose condition no other rule looks at. Comparisons and logical
  // expressions have rules of their own.
  function guardEdit(node: TsNode): void {
    const leaving = leavingStatement(node.thenStatement);
    if (!leaving || node.elseStatement) return;
    const test = strip(node.expression);
    let asked = withoutTypeAssertion(test);
    let negations = 0;
    while (ts.isPrefixUnaryExpression(asked) && asked.operator === K.ExclamationToken) {
      negations++;
      asked = withoutTypeAssertion(asked.operand);
    }
    if (written(asked) || (ts.isBinaryExpression(asked) && relationalOrLogical.has(operatorOf(asked)!))) return;
    // Holding the guard at `false` is equivalent only when an always-matching regex is negated an odd number of times.
    if ((negations % 2 === 1 && alwaysMatches(asked)) || contains(asked, asksEnvironment) || isExhaustivenessCheck(node, leaving)) return;
    const exit = ts.isThrowStatement(leaving) ? 'throw' : ts.isContinueStatement(leaving) ? 'continue' : 'return';
    // The condition is still evaluated, with what it assigns or calls: only its outcome is gone.
    add(targetedRules.guardOutcome, test, `(${source(test)}, false)`, undefined, {
      targeted: { operator: 'guard', form: 'false', left: source(test), exit },
    });
  }

  let freeErrorName: string | undefined;
  function errorName(): string {
    if (freeErrorName === undefined) {
      freeErrorName = 'tmtError';
      while (text.includes(freeErrorName)) freeErrorName += '_';
    }
    return freeErrorName;
  }

  const doesNothing = (block: TsNode): boolean => block.statements.every(ts.isEmptyStatement);
  const throwsAgain = (block: TsNode, parameter: TsNode | undefined): boolean => {
    const [only] = block.statements;
    return block.statements.length === 1 && ts.isThrowStatement(only) && Boolean(parameter && ts.isIdentifier(parameter)) &&
      ts.isIdentifier(strip(only.expression)) && strip(only.expression).text === parameter!.text;
  };

  // The error goes on in place of what the `catch` makes of it. Where the `catch` only throws it again, it is swallowed.
  function catchEdit(node: TsNode): void {
    const clause = node.catchClause;
    if (!clause || !node.tryBlock.statements.length || doesNothing(clause.block)) return;
    // While a module loads, a `catch` is there to find out what the platform has, and no test runs yet.
    let host = node.parent;
    while (host && !ts.isFunctionLike(host)) host = host.parent;
    if (!host) return;
    const declared = clause.variableDeclaration;
    const simple = Boolean(declared?.name && ts.isIdentifier(declared.name));
    const name = simple ? declared!.name!.text : errorName();
    const swallow = throwsAgain(clause.block, declared?.name);
    const action = swallow ? '' : `throw ${name};`;
    // A `var` of the block belongs to the function, which needs it whatever the block does.
    const body = hasHoistedVar(clause.block) ? ` ${source(clause.block)}` : '';
    const parameter = declared ? text.slice(begin(declared), declared.end) : name;
    const replacement = swallow ? `catch (${parameter}) {}` : `catch (${simple ? parameter : name}) { ${action}${body} }`;
    const first = node.tryBlock.statements[0];
    add(targetedRules.catchPath, clause, replacement, {
      kind: 'catch', placement: [begin(node), node.end],
      mutated: text.slice(begin(node), begin(clause)) + replacement + text.slice(clause.end, node.end),
    }, {
      targeted: { operator: 'catch', form: swallow ? 'swallow' : 'rethrow', left: node.tryBlock.statements.length === 1 ? source(first) : 'try' },
      selectionSpan: [begin(clause), clause.end],
      catchParts: { clauseStart: begin(clause), ...(declared ? { parameter: [begin(declared), declared.end] as ByteSpan } : {}), simple, errorName: name,
        block: [begin(clause.block), clause.block.end], action },
    });
  }

  function hasHoistedVar(block: TsNode): boolean {
    let found = false;
    (function look(node: TsNode): void {
      if (found || ts.isFunctionLike(node)) return;
      if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) found = true;
      else ts.forEachChild(node, look);
    })(block);
    return found;
  }

  // `promise.catch(fallback)`, with the handler written in place or named.
  function promiseCatch(node: TsNode, handler: TsNode): void {
    const fn = strip(handler);
    const inline = ts.isArrowFunction(fn) || ts.isFunctionExpression(fn);
    if (!inline && !plainReference(fn)) return;
    if (inline ? handlesNothing(fn) : /^(?:undefined|_?noop)$/i.test((fn.name ?? fn).text ?? '')) return;
    const swallow = inline && ts.isBlock(fn.body) && throwsAgain(fn.body, fn.parameters[0]?.name);
    const name = errorName();
    const callee = node.expression;
    add(targetedRules.catchPath, fn, swallow ? '() => {}' : `(${name}) => { throw ${name}; }`, undefined, {
      targeted: { operator: 'promiseCatch', form: swallow ? 'swallow' : 'rethrow', left: source(callee.expression) },
      reportOffset: begin(callee.name!),
      selectionSpan: [begin(callee.name!), node.end],
    });
  }

  function handlesNothing(fn: TsNode): boolean {
    if (ts.isBlock(fn.body)) return doesNothing(fn.body);
    const value = strip(fn.body);
    return nullishLiteral(value) === 'undefined' || ts.isVoidExpression(value);
  }

  // `(a, b) => a - b`: the comparison that puts numbers in ascending order.
  function ascending(node: TsNode): boolean {
    if (!ts.isArrowFunction(node) || node.parameters.length !== 2 || !node.parameters.every((parameter) => Boolean(parameter.name && ts.isIdentifier(parameter.name) && !parameter.initializer))) return false;
    const body = ts.isBlock(node.body) ? undefined : strip(node.body);
    return body !== undefined && ts.isBinaryExpression(body) && operatorOf(body) === '-' && ts.isIdentifier(strip(body.left)) && ts.isIdentifier(strip(body.right)) &&
      strip(body.left).text === node.parameters[0].name!.text && strip(body.right).text === node.parameters[1].name!.text;
  }

  function insideFinallyBlock(node: TsNode): boolean {
    let cur = node.parent;
    let prev = node;
    while (cur) {
      if (ts.isFunctionLike(cur) || ts.isClassLike(cur)) return false;
      if (ts.isTryStatement(cur) && cur.finallyBlock === prev) return true;
      prev = cur;
      cur = cur.parent;
    }
    return false;
  }

  // `cookie(name, value, { httpOnly: true })` without one of the options its type lets the caller leave out. An
  // update that starts with a spread is `spread-property-drop/v1`; beside any other spread the option may come from there.
  function optionEdits(node: TsNode): void {
    if (!typeEquivalence?.optionalProperties) return;
    for (const argument of node.arguments ?? []) {
      const literal = strip(argument);
      if (!ts.isObjectLiteralExpression(literal) || !literal.properties.length || literal.properties.some(ts.isSpreadAssignment)) continue;
      const candidates: Array<{ key: string; property: TsNode }> = [];
      for (const property of literal.properties) {
        const name = property.name;
        const shorthand = ts.isShorthandPropertyAssignment(property);
        if (!shorthand && !ts.isPropertyAssignment(property) && !ts.isMethodDeclaration(property)) continue;
        if (!name || !(ts.isIdentifier(name) || ts.isStringLiteral(name)) || name.text === '__proto__') continue;
        const value = shorthand ? name : property.initializer;
        if (value && nullishLiteral(value) === 'undefined') continue;
        candidates.push({ key: name.text, property });
      }
      // A key written twice is still there without one of them.
      const once = candidates.filter(({ key }) => literal.properties.filter(other => other.name && !ts.isComputedPropertyName(other.name) && other.name.text === key).length === 1);
      if (!once.length) continue;
      const optional = new Set(typeEquivalence.optionalProperties(begin(literal), literal.end, once.map(({ key }) => key)));
      const rank = (key: string): number => TELLING_OPTIONS.includes(key) ? TELLING_OPTIONS.indexOf(key) : TELLING_OPTIONS.length;
      const chosen = once.filter(({ key }) => optional.has(key)).sort((a, b) => rank(a.key) - rank(b.key)).slice(0, MAX_DROPPED_OPTIONS);
      for (const { key, property } of chosen) {
        const kept = literal.properties.filter(other => other !== property).map(source);
        const replacement = kept.length ? `{ ${kept.join(', ')} }` : '{}';
        const option = ts.isMethodDeclaration(property) ? `${key}()` : source(property);
        add(targetedRules.optionDrop, literal, replacement,
          { kind: 'expression', placement: [begin(literal), literal.end], mutated: ` ${replacement} ` },
          { targeted: { operator: 'option', form: `drop:${key}`, left: source(node.expression), key, option }, selectionSpan: [begin(property), property.end] });
      }
    }
  }

  // Guards and error paths, and edits that no recording can judge: those change when something happens or which
  // object is which, not a value.
  function statementAndLiteralEdits(node: TsNode): void {
    if (ts.isIfStatement(node)) return guardEdit(node);
    if (ts.isTryStatement(node)) return catchEdit(node);
    if (ts.isExpressionStatement(node)) {
      const expr = strip(node.expression);
      const isAwaited = ts.isAwaitExpression(expr);
      const call = isAwaited ? strip(expr.expression) : expr;
      if (ts.isCallExpression(call) && call.expression.kind !== K.SuperKeyword && insideFinallyBlock(node)) {
        add(targetedRules.cleanupDropped, node, ';', { kind: 'statement', placement: [begin(node), node.end], mutated: ' ;' },
          { targeted: { operator: 'cleanup', form: 'dropped', left: source(call) } });
        return;
      }
      // The call goes on alone: what follows no longer waits for it. `void` keeps it an expression whatever it
      // begins with (a parenthesis, a function that is called at once), and the space keeps it off an `else`.
      if (isAwaited && ts.isCallExpression(call)) {
        add(targetedRules.awaited, node, `void ${source(call)};`, { kind: 'statement', placement: [begin(node), node.end], mutated: ` void ${source(call)};` },
          { targeted: { operator: 'await', form: 'dropped', left: source(call) } });
      }
      return;
    }
    // `[...list]` and `{ ...record }` as the whole literal are copies (or iterable/spread conversions):
    // probing records whether the operand is actually an array or a plain object.
    const isArray = ts.isArrayLiteralExpression(node);
    const only = isArray ? node.elements : ts.isObjectLiteralExpression(node) ? node.properties : undefined;
    if (!only || isAssignmentTarget(node)) return;
    if (only.length === 1 && (ts.isSpreadElement(only[0]) || ts.isSpreadAssignment(only[0]))) {
      const original = source(only[0].expression);
      probed(node, isArray ? 'copyArray' : 'copyObject', [only[0].expression])(targetedRules.copy, 'dropped', `(${original})`);
      return;
    }
    // `{ ...a, ...b }`: swap merge precedence to `{ ...b, ...a }`.
    if (!isArray && only.length === 2 && ts.isSpreadAssignment(only[0]) && ts.isSpreadAssignment(only[1]) &&
        !staysInPlace(only[0].expression) && !staysInPlace(only[1].expression)) {
      const a = source(only[0].expression);
      const b = source(only[1].expression);
      const pureMerge = ts.isIdentifier(strip(only[0].expression)) && ts.isIdentifier(strip(only[1].expression)) ? 1 : 0;
      probed(node, 'mergeSpread', [only[0].expression, only[1].expression], { right: b, pureMerge })(
        targetedRules.mergePrecedence, 'swap', `{ ...${b}, ...${a} }`,
      );
      return;
    }
    // `{ ...base, k1: v1, k2: v2 }`: drop one explicit static property at a time.
    if (!isArray && only.length >= 2 && ts.isSpreadAssignment(only[0])) {
      const rest = only.slice(1);
      const keys: string[] = [];
      const values: TsNode[] = [];
      const pureProps: number[] = [];
      const seenKeys = new Set<string>();
      for (const prop of rest) {
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return;
        const name = prop.name;
        if (!name) return;
        let key: string;
        if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) key = name.text;
        else return;
        if (key === '__proto__' || seenKeys.has(key)) return;
        const valueNode = ts.isShorthandPropertyAssignment(prop) ? name : prop.initializer!;
        if (staysInPlace(valueNode)) return;
        // Anonymous functions and classes receive inferred `.name` from their property key in an object literal,
        // including through erased TypeScript wrappers (`as`, `satisfies`, `<T>x`, `!`).
        let innerVal = valueNode;
        while (innerVal && (ts.isParenthesizedExpression(innerVal) || ts.isAsExpression(innerVal) ||
            ts.isSatisfiesExpression?.(innerVal) || ts.isTypeAssertionExpression(innerVal) || ts.isNonNullExpression(innerVal))) {
          innerVal = innerVal.expression;
        }
        if (ts.isArrowFunction(innerVal) || (ts.isFunctionExpression(innerVal) && !innerVal.name) ||
            (ts.isClassExpression(innerVal) && !innerVal.name)) return;
        seenKeys.add(key);
        keys.push(key);
        values.push(valueNode);
        pureProps.push(written(valueNode) ? 1 : 0);
      }
      const edit = probed(node, 'spreadUpdate', [only[0].expression, ...values], { spreadKeys: keys, pureProps });
      for (let j = 0; j < rest.length; j++) {
        const kept = [only[0], ...rest.filter((_, idx) => idx !== j)];
        edit(targetedRules.spreadDrop, `drop:${j}`, `{ ${kept.map((prop) => source(prop)).join(', ')} }`, { key: keys[j] });
      }
    }
  }

  // A name or a chain of property names: reading it twice gives the same and does nothing else.
  const plainReference = (node: TsNode): boolean => ts.isIdentifier(node) || node.kind === K.ThisKeyword ||
    (ts.isPropertyAccessExpression(node) && !node.questionDotToken && Boolean(node.name && ts.isIdentifier(node.name)) && plainReference(node.expression));

  const MUTATING_ARRAY_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'fill', 'copyWithin', 'sort', 'reverse']);

  function isLengthPropOf(expr: TsNode, targetName: string): boolean {
    const inner = strip(expr);
    if (!inner || !ts.isPropertyAccessExpression(inner) || inner.questionDotToken) return false;
    if (inner.name?.text !== 'length') return false;
    const base = strip(inner.expression);
    return Boolean(base && ts.isIdentifier(base) && base.text === targetName);
  }

  function isNumericOne(expr: TsNode): boolean {
    const inner = strip(expr);
    return Boolean(inner && ts.isNumericLiteral(inner) && Number(inner.text) === 1);
  }

  function isLengthCheck(expr: TsNode, targetName: string, negated: boolean): boolean {
    const inner = strip(expr);
    if (!inner) return false;
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === K.ExclamationToken) {
      return isLengthCheck(inner.operand, targetName, !negated);
    }
    if (ts.isBinaryExpression(inner)) {
      const op = operatorOf(inner);
      if (!negated && op === '&&') {
        return isLengthCheck(inner.left, targetName, false) || isLengthCheck(inner.right, targetName, false);
      }
      if (negated && op === '||') {
        return isLengthCheck(inner.left, targetName, true) || isLengthCheck(inner.right, targetName, true);
      }
      const matchesOp = negated ? (op === '!==' || op === '!=') : (op === '===' || op === '==');
      if (matchesOp) {
        return (isLengthPropOf(inner.left, targetName) && isNumericOne(inner.right)) ||
          (isNumericOne(inner.left) && isLengthPropOf(inner.right, targetName));
      }
    }
    return false;
  }

  function alwaysExits(stmt: TsNode | undefined): boolean {
    if (!stmt) return false;
    if (ts.isThrowStatement(stmt) || ts.isReturnStatement(stmt) || ts.isBreakStatement(stmt) || ts.isContinueStatement(stmt)) {
      return true;
    }
    if (ts.isBlock(stmt)) return stmt.statements.some(alwaysExits);
    if (ts.isIfStatement(stmt) && stmt.elseStatement) {
      return alwaysExits(stmt.thenStatement) && alwaysExits(stmt.elseStatement);
    }
    return false;
  }

  function mayMutateOrShadowTarget(rootNode: TsNode, targetName: string, beforeOffset: number = Infinity): boolean {
    let found = false;
    const isMutatingTargetRef = (ref: TsNode): boolean => {
      const [p, child] = up(ref);
      if (isAssignmentTarget(child) ||
          ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && [K.PlusPlusToken, K.MinusMinusToken].includes(p.operator)) ||
          (isAssignment(p) && p.left === child)) {
        return true;
      }
      if (ts.isPropertyAccessExpression(p) && p.expression === child && p.name?.text === 'length') {
        const [gp, gchild] = up(p);
        if (isAssignmentTarget(gchild) ||
            ((ts.isPrefixUnaryExpression(gp) || ts.isPostfixUnaryExpression(gp)) && [K.PlusPlusToken, K.MinusMinusToken].includes(gp.operator)) ||
            (isAssignment(gp) && gp.left === gchild)) {
          return true;
        }
      }
      if (ts.isElementAccessExpression(p) && p.expression === child) {
        const [gp, gchild] = up(p);
        if (isAssignmentTarget(gchild) || ts.isDeleteExpression(gp) ||
            (ts.isCallExpression(gp) && gp.expression === gchild) ||
            ((ts.isPrefixUnaryExpression(gp) || ts.isPostfixUnaryExpression(gp)) && [K.PlusPlusToken, K.MinusMinusToken].includes(gp.operator)) ||
            (isAssignment(gp) && gp.left === gchild)) {
          return true;
        }
      }
      if (ts.isPropertyAccessExpression(p) && p.expression === child && p.name && MUTATING_ARRAY_METHODS.has(p.name.text)) {
        const [gp, gchild] = up(p);
        if (ts.isCallExpression(gp) && gp.expression === gchild) return true;
      }
      if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && Array.isArray(p.arguments) && p.arguments.includes(child)) {
        return true;
      }
      if ((ts.isVariableDeclaration(p) && p.initializer === child) ||
          (isAssignment(p) && p.right === child) ||
          (ts.isPropertyAssignment(p) && p.initializer === child) ||
          ts.isShorthandPropertyAssignment(p) ||
          ts.isArrayLiteralExpression(p)) {
        return true;
      }
      return false;
    };
    const walk = (cur: TsNode): void => {
      if (!cur || found) return;
      if (begin(cur) >= beforeOffset) return;
      if (ts.isAwaitExpression(cur) || ts.isYieldExpression(cur)) {
        found = true;
        return;
      }
      if (ts.isFunctionLike(cur) && cur.parameters?.some((param) => bindingNameContains(param.name, targetName))) {
        return;
      }
      if (ts.isVariableDeclaration(cur) && bindingNameContains(cur.name, targetName)) {
        found = true;
        return;
      }
      if ((ts.isFunctionDeclaration(cur) || ts.isClassDeclaration(cur)) && cur.name?.text === targetName) {
        found = true;
        return;
      }
      if (ts.isIdentifier(cur) && cur.text === targetName) {
        const p = cur.parent;
        const isPropName = (ts.isPropertyAccessExpression(p) && p.name === cur) ||
          (ts.isPropertyAssignment(p) && p.name === cur);
        if (!isPropName && isMutatingTargetRef(cur)) {
          found = true;
          return;
        }
      }
      ts.forEachChild(cur, walk);
    };
    walk(rootNode);
    return found;
  }

  function guardedEmptyString(node: TsNode): boolean {
    const left = strip(node.left);
    const right = strip(node.right);
    const subject = ts.isIdentifier(left) ? left : right;
    const literal = subject === left ? right : left;
    if (!ts.isStringLiteral(literal) || literal.text !== '' || !ts.isIdentifier(subject) || !isSafeGuardIdentifier(subject)) return false;
    const [stmt, child] = up(node);
    if (!(ts.isReturnStatement(stmt) || ts.isExpressionStatement(stmt) || ts.isIfStatement(stmt)) || stmt.expression !== child ||
        !ts.isBlock(stmt.parent)) return false;
    const statements = stmt.parent.statements;
    const guard = statements[statements.indexOf(stmt) - 1];
    if (!guard || !ts.isIfStatement(guard) || guard.elseStatement || !alwaysExits(guard.thenStatement)) return false;
    const condition = strip(guard.expression);
    if (!ts.isPrefixUnaryExpression(condition) || condition.operator !== K.ExclamationToken) return false;
    const value = strip(condition.operand);
    return ts.isIdentifier(value) && value.text === subject.text;
  }

  function lengthOneGuardHint(receiverNode: TsNode, accessNode: TsNode): Record<string, string> | undefined {
    if (insideWith(accessNode)) return undefined;
    const recv = strip(receiverNode);
    if (!recv || !ts.isIdentifier(recv)) return undefined;
    const targetName = recv.text;
    const accessStart = begin(accessNode);

    const hint = {
      equivalenceHint: 'likely-equivalent',
      equivalenceReason: `likely equivalent: ${targetName}.length === 1 is guarded in scope, so first and last elements are identical`,
    };

    const hasCallExpression = (exprNode: TsNode): boolean => {
      let hasCall = false;
      const scan = (cur: TsNode): void => {
        if (!cur || hasCall) return;
        if (ts.isCallExpression(cur) || ts.isNewExpression(cur)) {
          hasCall = true;
          return;
        }
        ts.forEachChild(cur, scan);
      };
      scan(exprNode);
      return hasCall;
    };

    const hasPriorAliasOrEscape = (guardStart: number): boolean => {
      let fnScope = accessNode.parent;
      while (fnScope && !ts.isFunctionLike(fnScope) && !ts.isSourceFile(fnScope)) {
        fnScope = fnScope.parent;
      }
      if (!fnScope) return false;
      const body = ts.isFunctionLike(fnScope) ? fnScope.body : fnScope;
      if (!body) return false;
      let escaped = false;
      const scan = (cur: TsNode): void => {
        if (!cur || escaped) return;
        if (begin(cur) >= guardStart) return;
        if (ts.isFunctionLike(cur) && cur.parameters?.some((param) => bindingNameContains(param.name, targetName))) {
          return;
        }
        if (ts.isIdentifier(cur) && cur.text === targetName) {
          const [p, child] = up(cur);
          const isPropName = (ts.isPropertyAccessExpression(p) && p.name === child) ||
            (ts.isPropertyAssignment(p) && p.name === child);
          if (!isPropName) {
            if ((ts.isVariableDeclaration(p) && p.initializer === child) ||
                (ts.isParameter(p) && p.initializer === child) ||
                (isAssignment(p) && p.right === child) ||
                (ts.isPropertyAssignment(p) && p.initializer === child) ||
                ts.isShorthandPropertyAssignment(p) ||
                ts.isArrayLiteralExpression(p) ||
                ((ts.isCallExpression(p) || ts.isNewExpression(p)) && Array.isArray(p.arguments) && p.arguments.includes(child))) {
              escaped = true;
              return;
            }
          }
        }
        ts.forEachChild(cur, scan);
      };
      if (ts.isFunctionLike(fnScope) && Array.isArray(fnScope.parameters)) {
        for (const param of fnScope.parameters) {
          if (param.initializer) scan(param.initializer);
        }
      }
      scan(body);
      return escaped;
    };

    // Only accept the first evaluation on the right, before any possible intervening effect.
    let [and, rhs] = up(accessNode);
    if (isBinary(and) && and.left === rhs && ['===', '!=='].includes(operatorOf(and) ?? '')) [and, rhs] = up(and);
    if (ts.isBinaryExpression(and) && operatorOf(and) === '&&' && and.right === rhs) {
      const check = strip(and.left);
      if (ts.isBinaryExpression(check) && operatorOf(check) === '===' && isLengthCheck(check, targetName, false) &&
          !hasPriorAliasOrEscape(begin(check)) && !mayMutateOrShadowTarget(check, targetName)) return hint;
    }

    // Walk enclosing statements/blocks within the same function without crossing function boundaries.
    let child = accessNode;
    let cur = accessNode.parent;
    let inLoop = false;
    while (cur && !ts.isFunctionLike(cur)) {
      if (ts.isForStatement(cur) || ts.isForInStatement(cur) || ts.isForOfStatement(cur) ||
          ts.isWhileStatement(cur) || ts.isDoStatement(cur)) {
        if (mayMutateOrShadowTarget(cur, targetName, Infinity)) return undefined;
        inLoop = true;
      }
      if (ts.isIfStatement(cur) && cur.thenStatement === child && isLengthCheck(cur.expression, targetName, false)) {
        const limit = inLoop ? Infinity : accessStart;
        if (!hasCallExpression(cur.expression) &&
            !hasPriorAliasOrEscape(begin(cur)) &&
            !mayMutateOrShadowTarget(cur.expression, targetName, Infinity) &&
            !mayMutateOrShadowTarget(cur.thenStatement, targetName, limit)) return hint;
      }
      if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
        const stmts = cur.statements ?? [];
        const stmtIdx = stmts.indexOf(child);
        if (stmtIdx > 0) {
          for (let i = stmtIdx - 1; i >= 0; i--) {
            const stmt = stmts[i];
            if (ts.isIfStatement(stmt) && !stmt.elseStatement &&
                isLengthCheck(stmt.expression, targetName, true) && alwaysExits(stmt.thenStatement)) {
              const limit = inLoop ? Infinity : accessStart;
              let unsafe = hasCallExpression(stmt.expression) ||
                hasPriorAliasOrEscape(begin(stmt)) ||
                mayMutateOrShadowTarget(stmt.expression, targetName, Infinity);
              for (let j = i + 1; !unsafe && j <= stmtIdx; j++) {
                if (mayMutateOrShadowTarget(stmts[j], targetName, limit)) {
                  unsafe = true;
                  break;
                }
              }
              if (!unsafe) return hint;
              break;
            }
          }
        }
      }
      child = cur;
      cur = cur.parent;
    }
    return undefined;
  }

  function targetedElement(node: TsNode): void {
    // What the element is used for shows above its parentheses and erased TypeScript wrappers.
    let [parent, child] = up(node);
    while (ts.isNonNullExpression(parent) || ts.isSatisfiesExpression?.(parent) ||
        ts.isTypeAssertionExpression(parent) || ts.isAsExpression(parent)) {
      [parent, child] = up(parent);
    }
    if (ts.isNewExpression(parent) && parent.expression === child) return;
    const written = isAssignmentTarget(child) || ts.isDeleteExpression(parent) ||
      ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && [K.PlusPlusToken, K.MinusMinusToken].includes(parent.operator)) ||
      (isAssignment(parent) && parent.left === child);
    // As a callee the element is called with its sequence as `this`.
    const called = (ts.isCallExpression(parent) && parent.expression === child) || (ts.isTaggedTemplateExpression(parent) && parent.tag === child);
    if (written || called || ts.isOptionalChain(node) || node.expression.kind === K.SuperKeyword) return;
    const index = strip(node.argumentExpression);
    const receiver = source(node.expression);
    const lengthOneHint = lengthOneGuardHint(node.expression, node);
    if (ts.isNumericLiteral(index) && index.text === '0') {
      probed(node, 'idx0', [node.expression])(targetedRules.ends, 'at-1', `${receiver}.at(-1)`, lengthOneHint);
    } else if (ts.isBinaryExpression(index) && operatorOf(index) === '-' && ts.isNumericLiteral(strip(index.right)) && strip(index.right).text === '1' &&
        ts.isPropertyAccessExpression(strip(index.left)) && strip(index.left).name?.text === 'length' && plainReference(node.expression) &&
        source(strip(index.left).expression) === receiver) {
      probed(node, 'idxLast', [node.expression])(targetedRules.ends, 'idx0', `${receiver}[0]`, lengthOneHint);
      unprobed.push([begin(node.argumentExpression), node.argumentExpression.end]);
    }
  }

  function condition(node: TsNode): void {
    const [parent, child] = up(node);
    const truthMode = truthContextKind(node);
    const condExtra = (target: string) => ({
      fullDiagnostic: {
        kind: 'condition',
        target,
        expression: source(node),
        truthMode,
        pureBoolean: isBooleanPureGuardExpr(node),
      },
    });
    const loopTest = (ts.isForStatement(parent) && parent.condition === child) ||
      ((ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === child);
    if (loopTest) add('ConditionalExpression', node, 'false', undefined, condExtra('false'));
    else if (ts.isIfStatement(parent) && parent.expression === child) {
      add('ConditionalExpression', node, 'true', undefined, condExtra('true'));
      add('ConditionalExpression', node, 'false', undefined, condExtra('false'));
    } else if ((isBinary(node) || isLogical(node)) && booleanOperators.has(operatorOf(node)!)) {
      const outer = isLogical(parent) ? operatorOf(parent) : undefined;
      if (outer !== '&&') add('ConditionalExpression', node, 'false', undefined, condExtra('false'));
      if (outer !== '||') add('ConditionalExpression', node, 'true', undefined, condExtra('true'));
    }
  }

  function block(node: TsNode): void {
    if (ts.isClassStaticBlockDeclaration(node.parent)) return;
    let directives = 0;
    if (ts.isFunctionLike(node.parent)) {
      while (directives < node.statements.length && ts.isExpressionStatement(node.statements[directives]) &&
        ts.isStringLiteral(node.statements[directives].expression)) directives++;
    }
    if (node.statements.length === directives) return;
    if (ts.isConstructorDeclaration(node.parent) && containsSuperCall(node)) {
      const parameterProperty = node.parent.parameters.some((parameter) => parameter.modifiers?.some((modifier) =>
        [K.PublicKeyword, K.PrivateKeyword, K.ProtectedKeyword, K.ReadonlyKeyword, K.OverrideKeyword].includes(modifier.kind)));
      const initialized = node.parent.parent.members.some((member) => ts.isPropertyDeclaration(member) && member.initializer &&
        member.name && !ts.isPrivateIdentifier(member.name));
      if (parameterProperty || initialized) return;
    }
    const bodyStart = directives ? node.statements[directives - 1].end : begin(node) + 1;
    add('BlockStatement', node, '{}', { kind: 'block', placement: [begin(node), node.end], bodyStart, bodyEnd: node.end - 1, mutated: '{}',
      functionBody: ts.isFunctionLike(node.parent) });
  }

  function literal(node: TsNode): void {
    const [parent] = up(node);
    if (ts.isCallExpression(parent) && isImportSource(ts, parent.expression)) return;
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const empty = ts.isNoSubstitutionTemplateLiteral(node) && node.end - begin(node) === 2;
      if (!empty && redundantStrings.has(node)) return;
      add('StringLiteral', node, empty ? '`tmt-mutated`' : '``');
      return;
    }
    const called = ts.isCallExpression(parent) && (parent.expression.kind === K.ImportKeyword ||
      (ts.isIdentifier(parent.expression) && ['require', 'Symbol'].includes(parent.expression.text)));
    const named = parent.name === node || parent.propertyName === node || ts.isComputedPropertyName(parent) || ts.isJsxAttribute(parent) || ts.isExpressionStatement(parent) ||
      ts.isExternalModuleReference(parent) || ts.isModuleDeclaration(parent) || ts.isExportAssignment(parent);
    if (node.text.length && redundantStrings.has(node)) return;
    if (!called && !named) add('StringLiteral', node, node.text.length ? '""' : '"tmt-mutated"');
    if (ts.isNewExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === 'RegExp' &&
        parent.arguments?.[0] === node) {
      const flags = parent.arguments[1] && ts.isStringLiteral(parent.arguments[1]) ? parent.arguments[1].text : undefined;
      for (const pattern of mutatePattern(node.text, flags)) add('Regex', node, JSON.stringify(pattern));
    }
  }

  function call(node: TsNode): void {
    const callee = strip(node.expression);
    if (ts.isIdentifier(callee) && callee.text === 'Array' && !ts.isOptionalChain(node)) {
      const prefix = ts.isNewExpression(node) ? 'new Array' : 'Array';
      add('ArrayDeclaration', node, node.arguments?.length ? `${prefix}()` : `${prefix}([])`);
    }
    if (ts.isNewExpression(node) || !ts.isPropertyAccessExpression(callee) || !callee.name || !ts.isIdentifier(callee.name)) return;
    const renamed = methods.get(callee.name.text);
    if (renamed === null) add('MethodExpression', node, source(callee.expression));
    else if (renamed !== undefined) {
      add('MethodExpression', node, text.slice(begin(node), begin(callee.name)) + renamed + text.slice(callee.name.end, node.end));
    }
  }

  function stripTypeOnly(n: TsNode): TsNode {
    while (n && (ts.isNonNullExpression(n) || ts.isAsExpression(n) ||
        ts.isSatisfiesExpression?.(n) || ts.isTypeAssertionExpression(n) || ts.isExpressionWithTypeArguments(n))) {
      n = n.expression;
    }
    return n;
  }

  function stripTypeAndParens(n: TsNode): TsNode {
    while (n && (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) ||
        ts.isAsExpression(n) || ts.isSatisfiesExpression?.(n) || ts.isTypeAssertionExpression(n) ||
        ts.isExpressionWithTypeArguments(n))) {
      n = n.expression;
    }
    return n;
  }

  function withoutQuestionDot(node: TsNode): void {
    const token = node.questionDotToken!;
    const replacement = ts.isPropertyAccessExpression(node) ? '.' : '';
    let holder = node;
    while (!canHoldSwitch(holder)) holder = up(holder)[0];
    const [holderParent] = up(holder);
    const unwrappedExpr = stripTypeAndParens(node.expression);
    const isDirectEvalCandidate = ts.isCallExpression(node) &&
      ts.isIdentifier(unwrappedExpr) && unwrappedExpr.text === 'eval';
    const isMemberCallCandidate = ts.isCallExpression(node) && isMember(unwrappedExpr);
    const wrapSafe = !insideWith(node) && !ts.isDeleteExpression(holderParent) &&
      !isDirectEvalCandidate && !isMemberCallCandidate &&
      (isMember(node) || ts.isCallExpression(node));
    const exprNoTypes = stripTypeOnly(node.expression);
    const continuesChain = Boolean(exprNoTypes && ts.isOptionalChain(exprNoTypes));
    const extra = wrapSafe
      ? {
        fullDiagnostic: {
          kind: 'optional-chaining',
          left: source(node.expression),
          wrapSafe: true,
        },
        optReceiverSpan: [begin(node.expression), node.expression.end] as ByteSpan,
        continuesChain,
      }
      : {};
    add('OptionalChaining', node, text.slice(begin(node), begin(token)) + replacement + text.slice(token.end, node.end), undefined, extra);
  }

  // A declaration in a case clause is visible in the clauses after it, so such a clause cannot move into a block.
  const lexical = (statement: TsNode): boolean => ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement) ||
    (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.BlockScoped) !== 0);

  function statementMutation(node: TsNode, replacement: string, mutated: string, from: StrykerDirectiveRule | null): void {
    add('CallExpression', node, replacement, { kind: 'statement', placement: [begin(node), node.end], mutated }, undefined, from);
  }

  // StrykerJS keeps a statement removal beside inner mutations whenever the statement contains a node it skips
  // (a type annotation, type arguments, `as`, a decorator). The built-in set reproduces that so it stays a superset.
  let skips = 0;
  (function visit(node: TsNode): void {
    readDirectives(node);
    // StrykerJS decides a statement's removal when it enters the statement, before comments inside it are read.
    const ruleOnEntry = rule;
    if (targeted && ts.isAsExpression(node)) {
      const outer = insideAsExpression;
      insideAsExpression = true;
      visit(node.expression);
      insideAsExpression = outer;
      rule = ruleOnEntry;
      skips++;
      return;
    }
    if (skipped(node)) {
      const parent = node.parent;
      const direct = ts.isSatisfiesExpression?.(parent) || ts.isTypeAssertionExpression(parent) || ts.isHeritageClause(parent);
      // A type written directly after `satisfies` or in `<T>x` is traversed there; only its type arguments are skipped.
      if (!ts.isTypeNode(node) || (direct ? source(node).includes('<') : !ts.isTypeNode(parent))) skips++;
      return;
    }
    const skipsBefore = skips;
    if (ts.isExpressionStatement(node)) statementStart = begin(node.expression);
    const before = candidates;
    if (ts.isBinaryExpression(node)) binary(node);
    if (targeted && (ts.isCallExpression(node) || ts.isNewExpression(node))) optionEdits(node);
    if (targeted && ts.isBinaryExpression(node)) targetedEdits(node);
    else if (targeted && ts.isCallExpression(node)) targetedCall(node);
    else if (targeted && ts.isElementAccessExpression(node)) targetedElement(node);
    else if (targeted) statementAndLiteralEdits(node);
    if (ts.isExpression(node) && !ts.isParenthesizedExpression(node)) condition(node);
    if (ts.isArrayLiteralExpression(node) && !isAssignmentTarget(node)) {
      add('ArrayDeclaration', node, node.elements.length ? '[]' : '["tmt-mutated"]');
    } else if (ts.isObjectLiteralExpression(node) && node.properties.length && !isAssignmentTarget(node)) {
      add('ObjectLiteral', node, '{}');
    } else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      const body = strip(node.body);
      if (!(ts.isIdentifier(body) && body.text === 'undefined')) add('ArrowFunction', node, '() => undefined');
    } else if (ts.isBlock(node)) block(node);
    else if (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) {
      add('BooleanLiteral', node, node.kind === K.TrueKeyword ? 'false' : 'true');
    } else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      const operand = source(node.operand);
      const prefix = ts.isPrefixUnaryExpression(node);
      if (node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken) {
        const swapped = node.operator === K.PlusPlusToken ? '--' : '++';
        add('UpdateOperator', node, prefix ? swapped + operand : operand + swapped);
      } else if (node.operator === K.ExclamationToken) add('BooleanLiteral', node, operand);
      else if (node.operator === K.PlusToken) add('UnaryOperator', node, '- ' + operand);
      else if (node.operator === K.MinusToken) add('UnaryOperator', node, '+ ' + operand);
      else if (node.operator === K.TildeToken) add('UnaryOperator', node, operand);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) literal(node);
    else if (node.kind === K.RegularExpressionLiteral) {
      const raw = source(node);
      const close = raw.lastIndexOf('/');
      // An empty pattern is written as an empty group: `//` would start a comment.
      for (const pattern of mutatePattern(raw.slice(1, close), raw.slice(close + 1))) add('Regex', node, `/${pattern || '(?:)'}/${raw.slice(close + 1)}`);
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) call(node);
    if ((isMember(node) || ts.isCallExpression(node)) && node.questionDotToken) withoutQuestionDot(node);
    if (ts.isForStatement(node) && !node.condition && !ts.isLabeledStatement(node.parent)) {
      const semicolon = node.getChildren(tree).find((child) => child.kind === K.SemicolonToken)!;
      const mutated = text.slice(begin(node), semicolon.end) + ' false' + text.slice(semicolon.end, node.end);
      add('ConditionalExpression', node, mutated, { kind: 'statement', placement: [begin(node), node.end], mutated });
    } else if ((ts.isCaseClause(node) || ts.isDefaultClause(node)) && node.statements.length && !node.statements.some(lexical)) {
      const head = text.slice(begin(node), node.statements.pos);
      add('ConditionalExpression', node, head, { kind: 'case', placement: [begin(node), node.end], bodyStart: node.statements.pos, mutated: head });
    }
    const own = candidates;
    const liveBefore = live;
    ts.forEachChild(node, visit);
    // Removing a whole call or throw is kept only when nothing inside the statement is mutated on its own.
    // Mutations that a comment ignores do not count, and a removal that is itself ignored is always listed.
    const removalIgnored = () => ignoreReason('CallExpression', lineOf(begin(node)), ruleOnEntry) !== undefined;
    if (own === before && (live === liveBefore || skips !== skipsBefore || removalIgnored())) {
      if (ts.isExpressionStatement(node)) {
        const expression = strip(node.expression);
        if (ts.isCallExpression(expression) && !ts.isOptionalChain(expression) && expression.expression.kind !== K.SuperKeyword) {
          statementMutation(node, ';', ';', ruleOnEntry);
        }
      } else if (ts.isThrowStatement(node) && ts.isNewExpression(strip(node.expression))) statementMutation(node, ';', ';', ruleOnEntry);
    }
  })(tree);

  return mutations.sort((a, b) => a.start - b.start || b.end - a.end);
}

registerLineCandidateProvider((text: string, file: string, targetLine1: number) => {
  const muts = collectMutations(text, file, {
    selected: () => true,
    targeted: true,
    skipTmtIgnore: true,
  });
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const lineOfOffset = (offset: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  };
  return muts
    .filter(m => {
      if (!m.targeted && !m.operator) return false;
      const reportStart = m.reportOffset ?? m.start;
      return lineOfOffset(reportStart) + 1 === targetLine1;
    })
    .map(m => {
      const reportStart = m.reportOffset ?? m.start;
      const col = reportStart - (starts[targetLine1 - 1] ?? 0) + 1;
      return {
        rule: m.name,
        column: col,
        columns: [col],
        form: m.targeted?.form,
        replacement: m.operator?.[1] ?? m.replacement,
      };
    });
});
