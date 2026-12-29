import { expandCompactReport } from './json-compact.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadTypeScript } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import type { ByteSpan, DiagnosticRecord, MutantRecord, PriorKilledEntry, SourceLocation } from './types.mjs';

interface TsCommentRange {
  pos: number;
  end: number;
  kind: number;
}

interface TsNodeLike {
  pos: number;
  end: number;
  expression?: unknown;
  getStart(sf: TsNodeLike): number;
  getChildren?(sf: TsNodeLike): TsNodeLike[];
}

interface TsApi<N extends TsNodeLike = TsNodeLike> {
  SyntaxKind: {
    SingleLineCommentTrivia: number;
    MultiLineCommentTrivia: number;
  };
  isJsxText(node: N): boolean;
  isJsxExpression(node: N): boolean;
  forEachChild(node: N, cb: (child: N) => void): void;
  getLeadingCommentRanges(text: string, pos: number): TsCommentRange[] | undefined;
  getTrailingCommentRanges(text: string, pos: number): TsCommentRange[] | undefined;
}

interface IgnoreMatchContext {
  form?: string;
  replacement?: unknown;
  column?: number;
  columns?: number[];
  offset?: number;
  spanStart?: number;
  offsets?: number[];
  bareOnly?: boolean;
  rule?: string;
  [key: string]: unknown;
}

interface BaselineEntry {
  column?: number;
  scopeDigest?: string;
  id: string;
  kind: string;
  file: string;
  line?: number;
  rule?: string;
  code: string;
  comparison?: string;
  replacement?: string;
  reason: string;
}

interface BaselineDiagnostic extends DiagnosticRecord {
  replacement?: string;
  findingId?: string;
  site?: string;
  expression?: string;
  comparison?: { expression?: string; [key: string]: unknown };
  uncertain?: boolean;
  priorSurvived?: { source?: string };
}

export const tmtIgnoreLineSymbol = Symbol.for('targeted-mutation-ts/tmt-ignore-line');
export const baselineSuppressedSymbol = Symbol.for('targeted-mutation-ts/baseline-suppressed');

interface BaselineMutant extends Partial<MutantRecord> {
  site?: string;
  operator?: string;
  operatorSwap?: [number, string];
  auditStatus?: string;
  integerBoundaryPinned?: boolean;
  tests?: unknown[];
  priorSurvived?: { source?: string };
  [tmtIgnoreLineSymbol]?: string | number;
}

interface BaselineReport {
  evaluation?: string;
  capabilities?: { thresholdSynthesis?: boolean; [key: string]: unknown };
  mutants?: BaselineMutant[];
  diagnostics?: BaselineDiagnostic[];
  extraction?: Array<{ file?: string; path?: string; sha256?: string; digest?: string; [key: string]: unknown }>;
  sourceDigests?: Record<string, unknown>;
  suppressed?: Record<string, unknown>;
  [key: string]: unknown;
}

interface PriorSurvivorEntry {
  source?: string;
  mutants: BaselineMutant[];
  diagnostics: BaselineDiagnostic[];
  entries?: PriorSurvivorEntry[];
  sources?: Map<object, string>;
}

interface ParsedBaseline {
  ids: Set<string>;
  reasons: Map<string, string>;
  entries: BaselineEntry[];
}

interface AnnotatedBaselineDiagnostic extends BaselineDiagnostic {
  findingId: string;
}

const BASELINE_VERSION = 2;
const TMT_IGNORE_RE = /^\s*tmt:ignore(?:\[([^\]]+)\])?(?:\s+(.*))?$/i;
const TMT_IGNORE_RULE_SPEC_RE = /^([^@:]+?)(?:@([1-9]\d*))?(?::(.+))?$/;

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineOfOffset(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

export interface TmtIgnoreRuleSpec {
  raw: string;
  rule: string;
  column: number | null;
  mutation: string | null;
}

export interface TmtIgnoreDirective {
  key: string;
  rules: TmtIgnoreRuleSpec[] | null;
  reason: string;
  sourceLine: number;
  targetLine: number;
  inlineOffset: number | null;
  matched: number;
}

export function parseTmtIgnoreRuleSpec(raw: unknown): TmtIgnoreRuleSpec | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  const match = TMT_IGNORE_RULE_SPEC_RE.exec(trimmed);
  if (!match) return null;
  const rule = match[1].trim().toLowerCase();
  if (!rule) return null;
  const column = match[2] !== undefined ? Number(match[2]) : null;
  const mutation = match[3] !== undefined ? match[3].trim() : null;
  return { raw: trimmed, rule, column, mutation };
}

// Parse `// tmt:ignore [reason]`, `// tmt:ignore[rule1, rule2] [reason]`,
// fine-grained `rule@col` / `rule:mutation` selectors, JSX `{/* tmt:ignore[...] */}`,
// and inline expression-preceding `/* tmt:ignore[...] */ expr` comments using the TypeScript AST
// so occurrences inside strings, template literals, or regex literals are ignored accurately.
export function tmtIgnoreDirectives<N extends TsNodeLike = TsNodeLike>(text: string, ts: TsApi<N> = loadTypeScript(), file = 'source.tsx'): Map<number, TmtIgnoreDirective[]> {
  const ignored = new Map<number, TmtIgnoreDirective[]>();
  if (!/tmt:ignore/i.test(text)) return ignored;

  const starts = computeLineStarts(text);
  const sf = parseSourceFile(ts, file, text) as N;
  const seenRanges = new Set<string>();
  const jsxTextRanges: Array<[number, number]> = [];
  (function collectJsxText(node: N) {
    if (ts.isJsxText(node)) {
      jsxTextRanges.push([node.pos, node.end]);
      return;
    }
    ts.forEachChild(node, collectJsxText);
  })(sf);

  const isInsideJsxText = (range: TsCommentRange): boolean =>
    jsxTextRanges.some(([start, end]) => range.pos >= start && range.end <= end);

  const handleRange = (range: TsCommentRange): void => {
    const key = `${range.pos}:${range.end}`;
    if (seenRanges.has(key)) return;
    seenRanges.add(key);
    if (isInsideJsxText(range)) return;
    const raw = range.kind === ts.SyntaxKind.SingleLineCommentTrivia
      ? text.slice(range.pos + 2, range.end)
      : text.slice(range.pos + 2, range.end - 2);
    const match = TMT_IGNORE_RE.exec(raw.trim());
    if (!match) return;
    const rawRules = match[1];
    const rules = rawRules !== undefined
      ? rawRules.split(',').map(parseTmtIgnoreRuleSpec).filter((spec): spec is TmtIgnoreRuleSpec => spec !== null)
      : null;
    if (rawRules !== undefined && !rules!.length) return;
    const reason = (match[2] ?? '').trim() || 'Ignored using tmt:ignore';
    const startLine = lineOfOffset(starts, range.pos);
    const endLine = lineOfOffset(starts, Math.max(range.pos, range.end - 1));
    const linePrefix = text.slice(starts[startLine], range.pos).trim();
    const nextLineStart = endLine + 1 < starts.length ? starts[endLine + 1] : text.length;
    const lineSuffix = text.slice(range.end, nextLineStart).replace(/\r?\n$/, '').trim();
    const isJsxStandalone = range.kind === ts.SyntaxKind.MultiLineCommentTrivia &&
      linePrefix === '{' && lineSuffix === '}';
    const standalone = (linePrefix.length === 0 && lineSuffix.length === 0) || isJsxStandalone;
    const targetLine = standalone ? endLine + 1 : endLine;
    // A block comment placed mid-line directly before a subexpression (e.g. `a || /* tmt:ignore[...] */ b`)
    // scopes itself to the immediately following expression instead of the whole line.
    let inlineOffset: number | null = null;
    if (!standalone && range.kind === ts.SyntaxKind.MultiLineCommentTrivia && linePrefix.length > 0 && lineSuffix.length > 0) {
      let cursor = range.end;
      while (cursor < nextLineStart && /\s/.test(text[cursor])) cursor++;
      if (cursor < nextLineStart) inlineOffset = cursor;
    }
    const list = ignored.get(targetLine) ?? [];
    list.push({
      key,
      rules,
      reason,
      sourceLine: startLine + 1,
      targetLine,
      inlineOffset,
      matched: 0,
    });
    ignored.set(targetLine, list);
  };

  const inspectPosition = (pos: number): void => {
    for (const range of ts.getLeadingCommentRanges(text, pos) ?? []) handleRange(range);
    for (const range of ts.getTrailingCommentRanges(text, pos) ?? []) handleRange(range);
  };

  // Walk all tokens via getChildren(sf) as well as AST nodes so comments inside JSX `{/* ... */}`
  // expressions and trailing comments after punctuation tokens are never missed.
  (function walk(node: N): void {
    inspectPosition(node.pos);
    inspectPosition(node.end);
    if (ts.isJsxExpression(node) && !node.expression) {
      const openBraceEnd = node.getStart(sf) + 1;
      if (openBraceEnd < node.end) inspectPosition(openBraceEnd);
    }
    const children = node.getChildren?.(sf) as N[] | undefined;
    if (children?.length) {
      for (const child of children) walk(child);
    } else {
      ts.forEachChild(node, walk);
    }
  })(sf);

  return ignored;
}

let lineCandidateProvider: ((text: string, file: string, line: number) => IgnoreMatchContext[]) | null = null;

export function registerLineCandidateProvider(provider: ((text: string, file: string, line: number) => IgnoreMatchContext[]) | null): void {
  lineCandidateProvider = typeof provider === 'function' ? provider : null;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function suggestKnownRule(unknownRaw: unknown, knownRules: Iterable<string> | null): string | null {
  if (!knownRules || !unknownRaw) return null;
  const spec = parseTmtIgnoreRuleSpec(unknownRaw);
  const query = (spec?.rule ?? String(unknownRaw)).toLowerCase();
  let best: string | null = null;
  let bestDist = Infinity;
  for (const cand of knownRules) {
    if (cand.endsWith('/v1')) continue;
    const d = editDistance(query, cand);
    const limit = Math.max(2, Math.floor(Math.max(query.length, cand.length) / 3));
    if (d <= limit && (d < bestDist || (d === bestDist && best && cand.length < best.length))) {
      best = cand;
      bestDist = d;
    }
  }
  return best;
}

function matchesMutationToken(base: string, want: string, context: IgnoreMatchContext): boolean {
  const form = typeof context.form === 'string' ? context.form.toLowerCase() : '';
  if (form && form === want) return true;
  if (form && want.startsWith('math.') && form === want.slice(5)) return true;
  if (base === 'nullish-fallback') {
    if (want === '||' && form === 'or') return true;
    if (want === '??' && form === 'nullish') return true;
  }
  const rep = context.replacement !== undefined ? String(context.replacement).trim().toLowerCase() : '';
  if (rep && rep === want) return true;
  const nullishOpMatch = base === 'nullish-equality' && rep
    ? /^(===|!==|==|!=)\s+(null|undefined)$/.exec(want)
    : null;
  if (nullishOpMatch) {
    const [, op, lit] = nullishOpMatch;
    const opPattern = op === '==' ? '(?<![=!])==(?!=)'
      : op === '!=' ? '(?<![=!])!=(?!=)'
        : op === '===' ? '(?<![=!])===(?!=)'
          : '(?<![=!])!==(?!=)';
    const rhsRe = new RegExp(`${opPattern}\\s*${lit}\\b`);
    const lhsRe = new RegExp(`\\b${lit}\\s*${opPattern}`);
    if (rhsRe.test(rep) || lhsRe.test(rep)) return true;
  }
  return false;
}

function matchesRuleSpec(spec: TmtIgnoreRuleSpec, full: string, base: string, context: IgnoreMatchContext): boolean {
  const ruleMatches = spec.rule === 'all' || spec.rule === full || (Boolean(base) && spec.rule === base);
  if (!ruleMatches) return false;
  if (spec.column !== null) {
    const cols = context.columns ?? (context.column !== undefined ? [context.column] : []);
    if (!cols.includes(spec.column)) return false;
  }
  if (spec.mutation !== null) {
    const want = spec.mutation.toLowerCase();
    if (!matchesMutationToken(base, want, context)) return false;
  }
  return true;
}

export function formatExactIgnoreSelector(candidatesOnLine: IgnoreMatchContext[], target: IgnoreMatchContext): string | null {
  const full = String(target.rule ?? '').toLowerCase();
  const base = full.replace(/\/v\d+$/, '');
  const col = target.column;
  const form = typeof target.form === 'string' && target.form ? target.form : null;
  const rep = target.replacement !== undefined ? String(target.replacement).trim() : null;
  const tries = [base];
  if (form) tries.push(`${base}:${form}`);
  if (col) tries.push(`${base}@${col}`);
  if (col && form) tries.push(`${base}@${col}:${form}`);
  if (rep && rep.length <= 24 && !/[\]\n\r,]/.test(rep)) {
    tries.push(`${base}:${rep}`);
    if (col) tries.push(`${base}@${col}:${rep}`);
  }
  const list = Array.isArray(candidatesOnLine) && candidatesOnLine.length ? candidatesOnLine : [target];
  for (const raw of tries) {
    const spec = parseTmtIgnoreRuleSpec(raw);
    if (!spec) continue;
    let matches = 0;
    let matchedTarget = false;
    for (const c of list) {
      const cFull = String(c.rule ?? '').toLowerCase();
      const cBase = cFull.replace(/\/v\d+$/, '');
      if (matchesRuleSpec(spec, cFull, cBase, c)) {
        matches++;
        if (c === target) matchedTarget = true;
      }
    }
    if (matches === 1 && matchedTarget) return raw;
  }
  return null;
}

export function matchTmtIgnoreDetail(directives: Map<number, TmtIgnoreDirective[]> | null | undefined, line: number, ruleName: unknown, context: IgnoreMatchContext = {}): { reason: string; sourceLine: number; key: string } | undefined {
  const list = directives?.get?.(line);
  if (!list?.length) return undefined;
  const full = String(ruleName ?? '').toLowerCase();
  const base = full.replace(/\/v\d+$/, '');
  const candidateOffsets = context.offsets ?? [
    ...(context.offset !== undefined ? [context.offset] : []),
    ...(context.spanStart !== undefined ? [context.spanStart] : []),
  ];
  for (const entry of list) {
    if (context.bareOnly && (entry.rules !== null || entry.inlineOffset !== null)) continue;
    if (entry.inlineOffset !== null && entry.inlineOffset !== undefined) {
      if (!candidateOffsets.includes(entry.inlineOffset)) continue;
    }
    if (entry.rules === null) {
      entry.matched = (entry.matched ?? 0) + 1;
      return { reason: entry.reason, sourceLine: entry.sourceLine, key: entry.key };
    }
    if (entry.rules.some(spec => matchesRuleSpec(spec, full, base, context))) {
      entry.matched = (entry.matched ?? 0) + 1;
      return { reason: entry.reason, sourceLine: entry.sourceLine, key: entry.key };
    }
  }
  return undefined;
}

export function matchTmtIgnore(directives: Map<number, TmtIgnoreDirective[]> | null | undefined, line: number, ruleName: unknown, context: IgnoreMatchContext = {}): string | undefined {
  return matchTmtIgnoreDetail(directives, line, ruleName, context)?.reason;
}

const RUNTIME_SYNTHESIZED_RULES = new Set([
  'comparison-threshold',
  'comparison-threshold/v1',
  'comparison-margin',
  'comparison-margin/v1',
  'comparison-tighten',
  'comparison-tighten/v1',
  'comparison-value-threshold',
  'comparison-value-threshold/v1',
]);

export function collectReportUnusedTmtIgnores(fileTexts: Array<[string, string]>, report: BaselineReport, { isListed = false, knownRules = null, partialScope = false }: { isListed?: boolean; knownRules?: Set<string> | null; partialScope?: boolean } = {}): string[] {
  const warnings: string[] = [];
  const ignoredByFile = new Map<string, BaselineMutant[]>();
  const matchedSourceLinesByFile = new Map<string, Set<string | number>>();
  let hasTrackedLines = false;
  for (const mutant of report?.mutants ?? []) {
    if (mutant.status !== 'ignored') continue;
    const file = mutant.location?.file;
    if (!file) continue;
    let list = ignoredByFile.get(file);
    if (!list) {
      list = [];
      ignoredByFile.set(file, list);
    }
    list.push(mutant);
    const trackedKey = mutant[tmtIgnoreLineSymbol] as string | number | undefined;
    if (trackedKey !== undefined) {
      hasTrackedLines = true;
      let set = matchedSourceLinesByFile.get(file);
      if (!set) {
        set = new Set();
        matchedSourceLinesByFile.set(file, set);
      }
      set.add(trackedKey);
    }
  }
  for (const [file, text] of fileTexts) {
    if (!text || !/tmt:ignore/i.test(text)) continue;
    const directives = tmtIgnoreDirectives(text, undefined, file);
    if (!directives.size) continue;
    const fileMutants = ignoredByFile.get(file) ?? [];
    const trackedLines = matchedSourceLinesByFile.get(file);
    for (const [targetLine, list] of directives) {
      const lineMutants = fileMutants.filter(m => m.location?.line === targetLine + 1);
      for (const entry of list) {
        const unknown = knownRules && entry.rules
          ? entry.rules.filter(spec => spec.rule !== 'all' && !knownRules.has(spec.rule)).map(spec => spec.raw)
          : [];
        if (unknown.length) {
          const hints = unknown
            .map(raw => {
              const sug = suggestKnownRule(raw, knownRules);
              return sug ? `"${raw}" (Did you mean "${sug}"?)` : `"${raw}"`;
            })
            .join(', ');
          warnings.push(`tmt:ignore at ${file}:${entry.sourceLine} references unknown rule(s): ${hints}`);
          continue;
        }
        if (partialScope) continue;
        if (isListed && entry.rules?.some(spec => RUNTIME_SYNTHESIZED_RULES.has(spec.rule))) {
          continue;
        }
        let matched = false;
        if (hasTrackedLines) {
          matched = Boolean(trackedLines?.has(entry.key) || trackedLines?.has(entry.sourceLine));
        } else {
          matched = lineMutants.some(m => {
            if (m.statusReason !== entry.reason) return false;
            if (entry.rules === null) return true;
            const ruleName = m.rule ?? m.mutatorName ?? '';
            const full = String(ruleName).toLowerCase();
            const base = full.replace(/\/v\d+$/, '');
            return entry.rules.some(spec => {
              const ruleOk = spec.rule === 'all' || spec.rule === full || (base && spec.rule === base);
              if (!ruleOk) return false;
              if (spec.column !== null && m.location?.column !== spec.column) return false;
              return true;
            });
          });
        }
        if (!matched) {
          const specDesc = entry.rules ? `[${entry.rules.map(r => r.raw).join(', ')}]` : '';
          let availableSuffix = '';
          let autoSuppressed = false;
          if (lineCandidateProvider) {
            try {
              const candidates = lineCandidateProvider(text, file, targetLine + 1) ?? [];
              const autoIgnoredLineMutants = (report?.mutants ?? []).filter((m) =>
                m.location?.file === file && m.location?.line === targetLine + 1 &&
                m.status === 'ignored' && m[tmtIgnoreLineSymbol] === undefined);
              const isAutoIgnoredCandidate = (c: IgnoreMatchContext): boolean => autoIgnoredLineMutants.some((m) => {
                const mRule = String(m.rule ?? m.mutatorName ?? '').toLowerCase();
                const cRule = String(c.rule ?? '').toLowerCase();
                const ruleMatch = mRule === cRule || mRule.replace(/\/v\d+$/, '') === cRule.replace(/\/v\d+$/, '');
                if (!ruleMatch) return false;
                if (c.column !== undefined && m.location?.column !== undefined && m.location.column !== c.column) return false;
                if (c.replacement !== undefined && m.replacement !== undefined && m.replacement !== c.replacement) return false;
                return true;
              });
              const presentCandidates = candidates.filter(c => !isAutoIgnoredCandidate(c));
              if (entry.rules?.length) {
                const matchedStatic = candidates.filter(c => {
                  const cFull = String(c.rule ?? '').toLowerCase();
                  const cBase = cFull.replace(/\/v\d+$/, '');
                  return entry.rules!.some(spec => matchesRuleSpec(spec, cFull, cBase, c));
                });
                if (matchedStatic.length > 0 && matchedStatic.every(isAutoIgnoredCandidate)) {
                  autoSuppressed = true;
                }
              }
              if (!autoSuppressed && presentCandidates.length) {
                const selectors = [...new Set(presentCandidates.map(c => formatExactIgnoreSelector(presentCandidates, c)).filter(Boolean))].slice(0, 8);
                if (selectors.length) availableSuffix = `; available on line ${targetLine + 1}: ${selectors.join(', ')}`;
              }
            } catch { /* keep base warning */ }
          }
          if (autoSuppressed) {
            warnings.push(`Redundant tmt:ignore${specDesc} at ${file}:${entry.sourceLine}: already auto-suppressed as equivalent on line ${targetLine + 1} (safe to remove)`);
          } else {
            warnings.push(`Unused tmt:ignore${specDesc} at ${file}:${entry.sourceLine}: matched no mutation on line ${targetLine + 1}${availableSuffix}`);
          }
        }
      }
    }
  }
  return warnings;
}

export function collectUnusedTmtIgnores(directives: Map<number, TmtIgnoreDirective[]> | null | undefined, { file = '', selected = () => true, knownRules = null }: { file?: string; selected?: (line: number) => boolean; knownRules?: Set<string> | null } = {}): string[] {
  const warnings: string[] = [];
  if (!directives?.size) return warnings;
  for (const [targetLine, list] of directives) {
    if (!selected(targetLine + 1)) continue;
    for (const entry of list) {
      if ((entry.matched ?? 0) > 0) continue;
      const unknown = knownRules && entry.rules
        ? entry.rules.filter(spec => spec.rule !== 'all' && !knownRules.has(spec.rule)).map(spec => spec.raw)
        : [];
      const where = file ? `${file}:${entry.sourceLine}` : `line ${entry.sourceLine}`;
      if (unknown.length) {
        warnings.push(`Unused tmt:ignore at ${where}: unknown rule(s) ${unknown.map(r => `"${r}"`).join(', ')}`);
      } else {
        const specDesc = entry.rules ? `[${entry.rules.map(r => r.raw).join(', ')}]` : '';
        warnings.push(`Unused tmt:ignore${specDesc} at ${where}: matched no mutation on line ${targetLine + 1}`);
      }
    }
  }
  return warnings;
}

export function tmtIgnoreLines(text: string, ts: TsApi = loadTypeScript(), file = 'source.tsx'): Map<number, string> {
  const directives = tmtIgnoreDirectives(text, ts, file);
  const lines = new Map<number, string>();
  for (const [line, list] of directives) {
    lines.set(line, list[list.length - 1].reason);
  }
  return lines;
}

function normalizePosixPath(file: unknown): string {
  return String(file ?? '').replaceAll('\\', '/');
}

// Collapse whitespace outside string/template literals so formatting differences don't break
// comparison matching while preserving literal contents like "a b" vs "a  b".
export function normalizeComparisonExpression(value: unknown): string {
  if (typeof value !== 'string') return '';
  let out = '';
  let quote: string | null = null;
  let pendingSpace = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < value.length) {
        out += value[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      if (pendingSpace && out.length) out += ' ';
      pendingSpace = false;
      quote = ch;
      out += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && out.length) out += ' ';
    pendingSpace = false;
    out += ch;
  }
  return out;
}

function normalizeReplacementExpression(value: unknown): string {
  // Slashes and template literals can carry significant internal whitespace.
  return typeof value === 'string' && (value.includes('/') || value.includes('`'))
    ? value.trim()
    : normalizeComparisonExpression(value);
}

function normalizeCodeSnippet(diagnostic: BaselineDiagnostic): string {
  const raw = diagnostic.expression ??
    diagnostic.mutations?.[0]?.original ??
    (diagnostic.mutations?.length
      ? diagnostic.mutations.map((m) => `${m.rule ?? ''}:${m.replacement ?? ''}`).join('|')
      : diagnostic.rule ?? '');
  return String(raw).replace(/\s+/g, ' ').trim();
}

// Legacy finding key without comparison expression (used for guarded v2 baseline migration).
function legacyFindingKeyBase(diagnostic: BaselineDiagnostic): string {
  const kind = String(diagnostic.kind ?? 'GAP');
  const file = normalizePosixPath(diagnostic.location?.file);
  const rule = String(diagnostic.rule ?? diagnostic.mutations?.[0]?.rule ?? '');
  const code = normalizeCodeSnippet(diagnostic);
  return JSON.stringify([kind, file, rule, code]);
}

function findingIdFromBase(base: string, occurrence = 0): string {
  const payload = JSON.stringify([base, occurrence]);
  return `tmt-${createHash('sha256').update(payload).digest('hex').slice(0, 16)}`;
}

function replacementOf(diagnostic: BaselineDiagnostic): string | undefined {
  return diagnostic.mutations?.[0]?.replacement ?? diagnostic.replacement;
}

// Stable finding key without line numbers so findings survive edits and line moves.
// Comparison diagnostics include the normalized comparison expression so distinct comparisons
// in the same file never collide on bare operator/threshold tokens.
export function findingKeyBase(diagnostic: BaselineDiagnostic): string {
  const kind = String(diagnostic.kind ?? 'GAP');
  const file = normalizePosixPath(diagnostic.location?.file);
  const rule = String(diagnostic.rule ?? diagnostic.mutations?.[0]?.rule ?? '');
  const code = normalizeCodeSnippet(diagnostic);
  const comparison = normalizeComparisonExpression(diagnostic.comparison?.expression);
  const replacement = normalizeReplacementExpression(replacementOf(diagnostic));
  if (replacement) return JSON.stringify([kind, file, rule, code, comparison, replacement]);
  return comparison
    ? JSON.stringify([kind, file, rule, code, comparison])
    : JSON.stringify([kind, file, rule, code]);
}

export function findingId(diagnostic: BaselineDiagnostic, occurrence = 0): string {
  return findingIdFromBase(findingKeyBase(diagnostic), occurrence);
}

// Assign deterministic stable IDs to diagnostics, preserving any pre-assigned findingId
// (so SARIF/JSONL output after baseline filtering never re-numbers remaining findings).
export function annotateFindingIds(diagnostics: BaselineDiagnostic[]): AnnotatedBaselineDiagnostic[] {
  const counts = new Map<string, number>();
  return (diagnostics ?? []).map(diagnostic => {
    if (typeof diagnostic?.findingId === 'string' && diagnostic.findingId.length > 0) {
      return diagnostic as AnnotatedBaselineDiagnostic;
    }
    const base = findingKeyBase(diagnostic);
    const occurrence = counts.get(base) ?? 0;
    counts.set(base, occurrence + 1);
    const id = findingId(diagnostic, occurrence);
    return { ...diagnostic, findingId: id };
  });
}

function baselineEntryHasMetadata(entry: BaselineEntry | null | undefined): boolean {
  if (!entry || typeof entry !== 'object') return false;
  return Boolean(entry.file || entry.rule || entry.comparison || entry.code || entry.replacement);
}

function legacyComparisonBase(entry: BaselineEntry | null | undefined): string | null {
  if (!entry || typeof entry !== 'object' || !entry.comparison) return null;
  return JSON.stringify([
    String(entry.kind ?? 'GAP'),
    normalizePosixPath(entry.file),
    String(entry.rule ?? ''),
    String(entry.code ?? ''),
  ]);
}

// Old IDs omitted the replacement, and earlier IDs also omitted the comparison. After a partial write, their ordinal can exceed the number of retained entries.
// Never migrate by expression alone. Verify the historical ID, then look up compatible entries in baseline order.
function legacyFindingLookup(entries: BaselineEntry[], diagnostics: AnnotatedBaselineDiagnostic[], ids: Set<string>) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  function matchesCurrent(item: AnnotatedBaselineDiagnostic): boolean {
    const current = byId.get(item.findingId);
    return ids.has(item.findingId) && (!current || baselineEntryMatchesDiagnostic(current, item));
  }
  const direct = new Map<AnnotatedBaselineDiagnostic, string>();
  const mismatches = new Map<AnnotatedBaselineDiagnostic, BaselineEntry>();
  const reserved = new Set(diagnostics.filter(matchesCurrent).map(item => item.findingId));
  const counts = new Map<string, number>();
  function candidate(base: string, generation: string): string {
    const key = generation + base;
    const occurrence = counts.get(key) ?? 0;
    counts.set(key, occurrence + 1);
    return findingIdFromBase(base, occurrence);
  }
  // Reserve ordinal matches before a moved sibling can claim them through the metadata index.
  for (const item of diagnostics) {
    const candidates: string[] = [];
    if (item.rule === 'nullish-fallback/v1' && (item.kind === 'ASSERTION GAP' || (item.kind === 'INPUT GAP' && item.uncertain))) {
      const prior = { ...item, kind: 'ASSERTION GAP' };
      candidates.push(candidate(findingKeyBase(prior), 'kind'), candidate(baselineEntryKeyBase(diagnosticEntry(prior)), 'prior'));
      if (item.kind === 'ASSERTION GAP') candidates.length = 0;
    }
    const oldId = candidate(baselineEntryKeyBase(diagnosticEntry(item)), 'replacement');
    if (normalizeReplacementExpression(replacementOf(item))) candidates.push(oldId);
    const comparisonId = item.comparison?.expression ? candidate(legacyFindingKeyBase(item), 'comparison') : undefined;
    if (matchesCurrent(item)) continue;
    if (comparisonId) candidates.push(comparisonId);
    for (const id of candidates) {
      if (!ids.has(id) || reserved.has(id)) continue;
      const entry = byId.get(id);
      if (id === comparisonId && !baselineEntryHasMetadata(entry)) continue;
      if (entry && !baselineEntryMatchesDiagnostic(entry, item, { allowNullishKindMigration: true })) {
        mismatches.set(item, entry);
        continue;
      }
      direct.set(item, id);
      reserved.add(id);
      break;
    }
  }
  const byReplacement = historicalLookup(entries, entry => normalizeReplacementExpression(entry.replacement) ? baselineEntryKeyBase(entry) : null, reserved);
  const byComparison = historicalLookup(entries, legacyComparisonBase, reserved);
  return {
    mismatches,
    matchesCurrent,
    find(item: AnnotatedBaselineDiagnostic, consumed: Set<string>): string | undefined {
      const id = direct.get(item);
      if (id && !consumed.has(id)) return id;
      return byReplacement(item, consumed)?.id ?? byComparison(item, consumed)?.id;
    },
  };
}

function historicalLookup(entries: BaselineEntry[], baseOf: (entry: BaselineEntry) => string | null, reserved: Set<string>): (diagnostic: BaselineDiagnostic, consumed: Set<string>) => BaselineEntry | undefined {
  const groups = new Map<string, Map<string, BaselineEntry>>();
  const sizes = new Map<string, number>();
  const occurrences = new Map<string, number>();
  for (const entry of entries) {
    const base = baseOf(entry);
    if (base === null) continue;
    sizes.set(base, (sizes.get(base) ?? 0) + 1);
    const key = findingKeyBase({ kind: entry.kind, location: { file: entry.file }, rule: entry.rule,
      expression: entry.code, comparison: { expression: entry.comparison }, replacement: entry.replacement });
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    if (reserved.has(entry.id) || entry.id === findingIdFromBase(key, occurrence)) continue;
    if (!groups.has(base)) groups.set(base, new Map());
    groups.get(base)!.set(entry.id, entry);
  }
  const legacy = new Set<BaselineEntry>();
  // Historical ordinals were not stored. Share an extra search budget across unresolved groups to bound work.
  for (const [base, pending] of groups) {
    const maxOccurrence = Math.max(65, sizes.get(base)!) + Math.floor(8192 / groups.size);
    for (let occ = 0; occ <= maxOccurrence && pending.size; occ++) {
      const id = findingIdFromBase(base, occ);
      if (pending.has(id)) {
        legacy.add(pending.get(id)!);
        pending.delete(id);
      }
    }
  }
  const index = new Map<string, { items: Array<{ entry: BaselineEntry; order: number }>; start: number }>();
  const keyOf = (file: unknown, expression: unknown, rule: unknown, code: unknown, replacement: unknown): string => {
    const comparison = normalizeComparisonExpression(expression);
    return JSON.stringify(comparison ? [normalizePosixPath(file), comparison, replacement === undefined ? null : normalizeReplacementExpression(replacement)]
      : [normalizePosixPath(file), rule, code, normalizeReplacementExpression(replacement)]);
  };
  for (const [order, entry] of entries.entries()) {
    if (!legacy.has(entry)) continue;
    const key = keyOf(entry.file, entry.comparison, entry.rule, entry.code, entry.replacement);
    if (!index.has(key)) index.set(key, { items: [], start: 0 });
    index.get(key)!.items.push({ entry, order });
  }
  return (diagnostic, consumed) => {
    if (!index.size) return;
    const file = diagnostic.location?.file;
    let first: { entry: BaselineEntry; order: number } | undefined;
    // An older entry can omit the file. Preserve the order between that bucket and the file-specific one.
    const replacement = replacementOf(diagnostic);
    const values = diagnostic.comparison?.expression && replacement !== undefined ? [replacement, undefined] : [replacement];
    for (const value of values) {
      for (const path of file ? [file, ''] : ['']) {
        const bucket = index.get(keyOf(path, diagnostic.comparison?.expression, diagnostic.rule ?? diagnostic.mutations?.[0]?.rule, normalizeCodeSnippet(diagnostic), value));
        if (!bucket) continue;
        const { items } = bucket;
        while (bucket.start < items.length && consumed.has(items[bucket.start].entry.id)) bucket.start++;
        for (let i = bucket.start; i < items.length; i++) {
          const { entry, order } = items[i];
          if (first && order > first.order) break;
          if (entry.id === diagnostic.findingId || consumed.has(entry.id)) continue;
          if (baselineEntryMatchesDiagnostic(entry, diagnostic)) {
            first = items[i];
            break;
          }
        }
      }
    }
    return first?.entry;
  };
}

function baselineEntryMatchesDiagnostic(entry: BaselineEntry, diagnostic: BaselineDiagnostic, options: { allowNullishKindMigration?: boolean } = {}): boolean {
  const { allowNullishKindMigration = false } = options;
  if (!baselineEntryHasMetadata(entry)) return true;
  const diagFile = normalizePosixPath(diagnostic.location?.file);
  if (entry.file && normalizePosixPath(entry.file) !== diagFile) return false;
  const diagKind = String(diagnostic.kind ?? 'GAP');
  if (entry.kind && entry.kind !== 'GAP' && entry.kind !== diagKind) {
    const nullishMigrated = allowNullishKindMigration &&
      entry.rule === 'nullish-fallback/v1' &&
      entry.kind === 'ASSERTION GAP' &&
      diagKind === 'INPUT GAP';
    if (!nullishMigrated) return false;
  }
  const diagRule = String(diagnostic.rule ?? diagnostic.mutations?.[0]?.rule ?? '');
  if (entry.rule && diagRule && entry.rule !== diagRule) return false;
  if (entry.code) {
    const diagCode = normalizeCodeSnippet(diagnostic);
    if (diagCode !== entry.code) return false;
  }
  const entryComparison = normalizeComparisonExpression(entry.comparison);
  const diagComparison = normalizeComparisonExpression(diagnostic.comparison?.expression);
  if (entryComparison || diagComparison) {
    if (!entryComparison || !diagComparison || entryComparison !== diagComparison) {
      return false;
    }
  }
  const diagReplacement = replacementOf(diagnostic);
  if (typeof entry.replacement === 'string' && normalizeReplacementExpression(entry.replacement) !== normalizeReplacementExpression(diagReplacement)) return false;
  return true;
}

function diagnosticEntry(item: AnnotatedBaselineDiagnostic, reason = ''): BaselineEntry {
  return {
    id: item.findingId,
    kind: item.kind ?? 'GAP',
    file: normalizePosixPath(item.location?.file),
    ...(item.location?.column !== undefined ? { column: item.location.column } : {}),
    ...(item.location?.line !== undefined ? { line: item.location.line } : {}),
    rule: item.rule ?? item.mutations?.[0]?.rule ?? undefined,
    code: normalizeCodeSnippet(item),
    ...(item.comparison?.expression ? { comparison: item.comparison.expression } : {}),
    ...(typeof replacementOf(item) === 'string' ? { replacement: replacementOf(item) } : {}),
    reason,
  };
}

function isSurvivorFamily(entry: BaselineEntry): boolean {
  return entry.kind === 'SURVIVED' || entry.kind === 'INPUT GAP' || entry.kind === 'ASSERTION GAP';
}

function editPosition(entry: BaselineEntry): string | undefined {
  if (!isSurvivorFamily(entry) || entry.line === undefined || entry.column === undefined) return;
  return JSON.stringify([normalizePosixPath(entry.file), entry.line, entry.column, entry.rule, normalizeReplacementExpression(entry.replacement)]);
}

function indexPositions(entries: BaselineEntry[]): Map<string, BaselineEntry[]> {
  const positions = new Map<string, BaselineEntry[]>();
  for (const entry of entries) {
    const key = editPosition(entry);
    if (!key) continue;
    if (!positions.has(key)) positions.set(key, []);
    positions.get(key)!.push(entry);
  }
  return positions;
}

function sameFamilyEdit(a: BaselineEntry, b: BaselineEntry): boolean {
  const left = normalizeComparisonExpression(a.comparison);
  const right = normalizeComparisonExpression(b.comparison);
  if (left === right) return a.code === b.code;
  // Vitest retains the operator. Node audit can retain only the synthetic rule:replacement code.
  const survivor = left ? b : a;
  return (!left || !right) && survivor.kind === 'SURVIVED' && !!survivor.rule?.startsWith('comparison-') &&
    (a.code === b.code || survivor.code === `${survivor.rule}:${survivor.replacement}`);
}

function familyKey(entry: BaselineEntry): string {
  return JSON.stringify([normalizePosixPath(entry.file), entry.rule, normalizeReplacementExpression(entry.replacement), entry.code, normalizeComparisonExpression(entry.comparison)]);
}

// Each recorded position within a family contributes one ordinal, even in files written with duplicate classifications.
function familyOccurrences(baselineEntries: BaselineEntry[]): (item: BaselineEntry) => BaselineEntry | undefined {
  const families = new Map<string, BaselineEntry[]>();
  const seenPositions = new Set<string>();
  for (const entry of baselineEntries) {
    if (!isSurvivorFamily(entry)) continue;
    const key = familyKey(entry);
    const position = editPosition(entry);
    if (position) {
      const site = JSON.stringify([key, position]);
      if (seenPositions.has(site)) continue;
      seenPositions.add(site);
    }
    if (!families.has(key)) families.set(key, []);
    families.get(key)!.push(entry);
  }
  // Partial writes append refreshed entries after retained ones, regardless of source order.
  for (const group of families.values()) {
    if (group.length > 1 && group.every(entry => entry.line !== undefined && entry.column !== undefined)) {
      group.sort((a, b) => a.line! - b.line! || a.column! - b.column!);
    }
  }
  const counts = new Map<string, number>();
  return item => {
    if (!isSurvivorFamily(item)) return;
    const key = familyKey(item);
    const ordinal = counts.get(key) ?? 0;
    counts.set(key, ordinal + 1);
    return families.get(key)?.[ordinal];
  };
}

export function serializeBaseline(diagnostics: BaselineDiagnostic[], existingReasons: Map<string, string> = new Map(), existingEntries: BaselineEntry[] = [], migrations = new Map<string, string>()): { version: number; findings: BaselineEntry[] } {
  const annotated = annotateFindingIds(diagnostics);
  const entriesById = new Map(existingEntries.map(e => [e.id, e]));
  const legacy = legacyFindingLookup(existingEntries, annotated, new Set([...entriesById.keys(), ...existingReasons.keys()]));
  const consumed = new Set<string>();
  return {
    version: BASELINE_VERSION,
    findings: annotated.map(item => {
      let reason = existingReasons.get(item.findingId) ?? '';
      const id = legacy.matchesCurrent(item) ? undefined : legacy.find(item, consumed);
      if (id) {
        consumed.add(id);
        migrations.set(item.findingId, id);
        reason ||= existingReasons.get(id) ?? entriesById.get(id)?.reason ?? '';
      }
      return diagnosticEntry(item, reason);
    }),
  };
}

export function parseBaselineWithReasons(text: string, label = 'baseline'): ParsedBaseline {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`Invalid baseline JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (Array.isArray(data)) {
    if (!data.every((entry): entry is string => typeof entry === 'string')) {
      throw new Error(`Invalid legacy baseline array in ${label}`);
    }
    const entries: BaselineEntry[] = [...new Set(data)].map(id => ({ id, kind: 'GAP', file: '', code: '', reason: '' }));
    return { ids: new Set(data), reasons: new Map(), entries };
  }
  const obj = data as { version?: unknown; findings?: unknown } | null;
  if (!obj || typeof obj !== 'object' || obj.version !== BASELINE_VERSION || !Array.isArray(obj.findings)) {
    throw new Error(`Unsupported baseline format in ${label}: expected version ${BASELINE_VERSION}`);
  }
  const ids = new Set<string>();
  const reasons = new Map<string, string>();
  const entries: BaselineEntry[] = [];
  for (const entry of obj.findings as Array<string | Record<string, unknown>>) {
    const id = typeof entry === 'string' ? entry : (entry?.id as unknown);
    if (typeof id !== 'string' || !id.length) {
      throw new Error(`Invalid baseline entry in ${label}`);
    }
    let reason = '';
    if (entry && typeof entry === 'object' && entry.reason !== undefined) {
      if (typeof entry.reason !== 'string') {
        throw new Error(`Invalid baseline entry in ${label}: reason must be a string`);
      }
      if (entry.reason.trim().length > 0) {
        reasons.set(id, entry.reason);
        reason = entry.reason;
      }
    }
    if (!ids.has(id)) {
      entries.push(typeof entry === 'string'
        ? { id, kind: 'GAP', file: '', code: '', reason: '' }
        : {
          id,
          kind: typeof entry.kind === 'string' ? entry.kind : 'GAP',
          file: normalizePosixPath(entry.file),
          ...(typeof entry.column === 'number' ? { column: entry.column } : {}),
          ...(typeof entry.line === 'number' ? { line: entry.line } : {}),
          ...(typeof entry.rule === 'string' ? { rule: entry.rule } : {}),
          code: String(entry.code ?? ''),
          ...(entry.comparison !== undefined ? { comparison: String(entry.comparison) } : {}),
          ...(entry.replacement !== undefined ? { replacement: String(entry.replacement) } : {}),
          reason,
          ...(typeof entry.scopeDigest === 'string' ? { scopeDigest: entry.scopeDigest } : {}),
        });
    }
    ids.add(id);
  }
  return { ids, reasons, entries };
}

export function parseBaseline(text: string, label = 'baseline'): Set<string> {
  return parseBaselineWithReasons(text, label).ids;
}

export function loadBaseline(path: string): Set<string> {
  return loadBaselineWithReasons(path).ids;
}

export function loadBaselineWithReasons(path: string): ParsedBaseline {
  try {
    return parseBaselineWithReasons(readFileSync(path, 'utf8'), path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(`Baseline file not found: ${path} (run with --write-baseline ${path} to create one)`, { cause: error });
  }
}

// The options that select part of the findings of the files a run covers, as flags: a run with any of them sees
// only some of the findings that share a finding key, so the positions it numbers them by may differ from a full
// run's. `exclude` names keys to leave out, such as the ones a project configuration supplies: a selection the
// project always runs with is its full run, and a baseline written with it numbers findings the same way.
const PARTIAL_RUN_OPTIONS = ['lines', 'since', 'shard', 'exclude-rule', 'test', 'related', 'copy-exclude', 'project', 'spec'];

// `suite`: also count `--config`. Another Vitest or Playwright configuration runs another suite, which may find a gap
// at only some of the places a full run of the usual suite numbers, so its positions can differ in the same way.
// It is left out where the question is which recorded entries to keep: a project that always passes `--config`
// still drops the entries of gaps it has closed.
export function partialRunSelection(values: Record<string, unknown>, { exclude = new Set<string>(), suite = false }: { exclude?: Set<string>; suite?: boolean } = {}): string[] {
  return [...PARTIAL_RUN_OPTIONS, ...(suite ? ['config'] : [])].filter(key => {
    if (exclude.has(key)) return false;
    const value = values?.[key];
    return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== false && value !== null;
  }).map(key => `--${key}`);
}

export const SCOPE_DIGEST_FLAGS = [
  '--config', '--test', '--project', '--spec', '--copy-exclude', '--lines', '--since', '--shard', '--exclude-rule', '--related',
] as const;

export interface ScopeDigestInput {
  runner?: string;
  mutators?: string;
  config?: string;
  test?: readonly string[];
  project?: readonly string[];
  spec?: string;
  copyExclude?: readonly string[];
  copyInclude?: readonly string[];
  related?: boolean;
  testSpecs?: ReadonlyArray<{ file?: string; project?: string }>;
  testProjects?: readonly string[];
}

export function serializeSuiteSelection(input: ScopeDigestInput): string {
  const effectiveRunner = input.runner ?? 'vitest';
  const effectiveMutators = input.mutators ?? 'targeted';
  const base: unknown[] = [
    effectiveRunner,
    effectiveMutators,
    input.config ?? null,
    input.related
      ? [...new Set((input.test ?? []).map(file => normalizePosixPath(file)))].sort()
      : (input.test ?? []),
    input.project ?? [],
    input.spec ?? null,
    input.copyExclude ?? [],
    input.copyInclude ?? [],
  ];
  if (input.related) {
    const specs = [...new Set(
      (input.testSpecs ?? []).map(spec => JSON.stringify([spec.project ?? '', normalizePosixPath(spec.file)])),
    )].sort();
    const projects = [...new Set(input.testProjects ?? [])].sort();
    base.push({ related: true, specs, projects });
  }
  return JSON.stringify(base);
}

export function createScopeDigest(
  partialSelection: readonly string[],
  input: ScopeDigestInput,
  fileDigest: (file: string) => string | undefined,
): ((file: string) => string | undefined) | undefined {
  if (!partialSelection.every(flag => (SCOPE_DIGEST_FLAGS as readonly string[]).includes(flag))) {
    return undefined;
  }
  const suiteSelection = serializeSuiteSelection(input);
  return (file: string) => {
    const digest = fileDigest(file);
    return digest ? createHash('sha256').update(suiteSelection).update(digest).digest('hex') : undefined;
  };
}

interface ScopeOptions {
  scopeDigest?: (file: string) => string | undefined;
  legacyScopeDigests?: (file: string) => string[] | undefined;
  readSource?: (file: string) => string;
}

export interface WriteBaselineOptions extends ScopeOptions {
  replace?: boolean;
  evaluation?: string;
  scopedFiles?: Set<string> | null;
  partialInFile?: boolean;
  ambiguousScope?: boolean;
}

export function writeBaseline(path: string, diagnostics: BaselineDiagnostic[], options: WriteBaselineOptions = {}): {
  version: number;
  findings: BaselineEntry[];
  preserved: boolean;
  unrecorded?: Array<{ id: string; file: string; line?: number; baselineLine?: number }>;
  stats: { total: number; added: number; kept: number; removed: number };
} {
  const {
    replace = false,
    evaluation,
    scopedFiles = null,
    partialInFile = false,
    // The run's selection can number a finding like a different, recorded one (see `createPartialScopeGuard`).
    ambiguousScope = false,
  } = options;
  let existing: ParsedBaseline | null = null;
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8');
    if (raw.trim().length > 0) {
      existing = parseBaselineWithReasons(raw, path);
    }
  }
  const existingReasons = existing?.reasons ?? new Map<string, string>();
  const existingEntries = existing?.entries ?? [];

  if (!replace && evaluation === 'no_sites' && existingEntries.length > 0) {
    return {
      version: BASELINE_VERSION,
      findings: existingEntries,
      preserved: true,
      stats: {
        total: existingEntries.length,
        added: 0,
        kept: existingEntries.length,
        removed: 0,
      },
    };
  }

  const migrations = new Map<string, string>();
  const fresh = serializeBaseline(diagnostics, existingReasons, existingEntries, migrations);
  const previousPositions = indexPositions(existingEntries);
  const nextOccurrence = familyOccurrences(existingEntries);
  const currentPositions = indexPositions(fresh.findings);
  const currentIds = new Set(fresh.findings.map(item => item.id));
  // Scope belongs to each entry because a partial write can retain other suites' entries.
  for (const entry of fresh.findings) {
    const position = editPosition(entry);
    const candidate = nextOccurrence(entry);
    if (!entry.reason && position) {
      const previous = previousPositions.get(position)?.find(old => old.kind !== entry.kind && old.reason && sameFamilyEdit(old, entry));
      if (previous) entry.reason = previous.reason;
    }
    if (!partialInFile && !entry.reason && candidate && candidate.kind !== entry.kind && !currentIds.has(candidate.id)) {
      const previousPosition = editPosition(candidate);
      if (!previousPosition || !currentPositions.get(previousPosition)?.some(item => sameFamilyEdit(candidate, item))) entry.reason = candidate.reason;
    }
    const digest = options.scopeDigest?.(entry.file);
    if (digest) entry.scopeDigest = digest;
  }
  let finalFindings = fresh.findings;

  // A finding that takes the ID of a recorded entry, in a run that cannot tell the occurrences of its code apart,
  // may be another finding than the one recorded. Writing it would drop the recorded one and leave the new one
  // unrecorded under a later full run, so every finding of such a key is left out and the recorded entries stay.
  const unrecorded: Array<{ id: string; file: string; line?: number; baselineLine?: number }> = [];
  const ambiguousKeys = new Set<string>();
  const ambiguousEntryKeys = new Set<string>();
  const ambiguousSources = new Set<string>();
  if (!replace && ambiguousScope && existingEntries.length > 0) {
    const unambiguous = createPartialScopeGuard(existingEntries, options);
    const existingById = new Map(existingEntries.map(entry => [entry.id, entry]));
    for (const [current, source] of migrations) {
      const entry = existingById.get(source);
      if (entry && !existingById.has(current)) existingById.set(current, entry);
    }
    fresh.findings.forEach((item, index) => {
      const entry = existingById.get(item.id);
      if (entry && !unambiguous(entry, diagnostics[index])) {
        ambiguousKeys.add(partialScopeKey(item));
        ambiguousEntryKeys.add(partialScopeKey(entry));
      }
    });
    if (ambiguousKeys.size) {
      finalFindings = fresh.findings.filter(item => {
        if (!ambiguousKeys.has(partialScopeKey(item))) return true;
        const entry = existingById.get(item.id);
        if (entry) ambiguousSources.add(entry.id);
        unrecorded.push({
          id: item.id,
          file: item.file,
          ...(item.line !== undefined ? { line: item.line } : {}),
          ...(entry?.line !== undefined ? { baselineLine: entry.line } : {}),
        });
        return false;
      });
    }
  }

  if (!replace && existingEntries.length > 0 && (scopedFiles !== null || partialInFile || ambiguousKeys.size)) {
    const normalizedScope = scopedFiles
      ? new Set([...scopedFiles].map(normalizePosixPath))
      : null;
    const freshIds = new Set(finalFindings.map(item => item.id));
    for (const item of finalFindings) {
      const source = migrations.get(item.id);
      if (source) freshIds.add(source);
    }
    const freshPositions = indexPositions(finalFindings);
    const preserved = existingEntries.filter(entry => {
      const position = editPosition(entry);
      if (partialInFile && position && freshPositions.get(position)?.some(item => item.kind !== entry.kind && sameFamilyEdit(entry, item))) return false;
      if (freshIds.has(entry.id)) return false;
      if (ambiguousSources.has(entry.id) || ambiguousEntryKeys.has(partialScopeKey(entry)) || ambiguousKeys.has(partialScopeKey(entry))) return true;
      if (partialInFile) return true;
      if (!normalizedScope) return false;
      const entryFile = normalizePosixPath(entry.file);
      return entryFile.length === 0 || !normalizedScope.has(entryFile);
    });
    if (preserved.length > 0) {
      finalFindings = [...preserved, ...finalFindings];
    }
  }

  const prevIds = new Set(existingEntries.map(e => e.id));
  const nextIds = new Set(finalFindings.map(e => e.id));
  let added = 0;
  let kept = 0;
  for (const id of nextIds) {
    if (prevIds.has(id)) kept++;
    else added++;
  }
  let removed = 0;
  for (const id of prevIds) {
    if (!nextIds.has(id)) removed++;
  }

  const payload = {
    version: BASELINE_VERSION,
    findings: finalFindings,
  };
  writeFileSync(path, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return {
    ...payload,
    preserved: false,
    ...(unrecorded.length ? { unrecorded } : {}),
    stats: {
      total: finalFindings.length,
      added,
      kept,
      removed,
    },
  };
}

export function collectAuditedKilledTmtIgnores(fileTexts: Array<[string, string]>, report: BaselineReport): string[] {
  const warnings: string[] = [];
  const mutants = report?.mutants ?? [];
  const auditedKilled = mutants.filter(m => m.status === 'ignored' && m.auditStatus === 'killed' && m[tmtIgnoreLineSymbol] !== undefined);
  if (!auditedKilled.length) return warnings;

  const ts = loadTypeScript();
  const directivesByFile = new Map<string, Map<number, TmtIgnoreDirective[]>>();
  for (const [file, text] of fileTexts ?? []) {
    directivesByFile.set(file, tmtIgnoreDirectives(text, ts, file));
  }

  const grouped = new Map<string, BaselineMutant[]>();
  for (const m of auditedKilled) {
    const file = m.location?.file ?? '';
    const trackedKey = m[tmtIgnoreLineSymbol];
    let sourceLine: number | null = typeof trackedKey === 'number' ? trackedKey : null;
    if (sourceLine === null && typeof trackedKey === 'string') {
      const directives = directivesByFile.get(file);
      if (directives) {
        for (const list of directives.values()) {
          const hit = list.find(entry => entry.key === trackedKey);
          if (hit) {
            sourceLine = hit.sourceLine;
            break;
          }
        }
      }
    }
    if (sourceLine === null) continue;
    const groupKey = `${file}:${sourceLine}`;
    const list = grouped.get(groupKey) ?? [];
    list.push(m);
    grouped.set(groupKey, list);
  }

  for (const [where, list] of grouped) {
    const sample = list.slice(0, 3).map(m => {
      const rule = m.rule ?? m.mutatorName ?? 'mutation';
      return `${rule} (${m.original ?? ''} -> ${m.replacement ?? ''})`;
    }).join(', ');
    const more = list.length > 3 ? `, +${list.length - 3} more` : '';
    warnings.push(`tmt:ignore at ${where} also matched ${list.length} killed mutation(s): ${sample}${more}`);
  }
  return warnings;
}

export const sampledPriorKeysSymbol = Symbol('tmtSampledPriorKeys');

export function priorKilledKeysForMutant(mutant: BaselineMutant): string[] {
  const file = normalizePosixPath(mutant.location?.file ?? '');
  if (!file) return [];
  const rule = String(mutant.rule ?? mutant.mutatorName ?? '').toLowerCase();
  const original = String(mutant.original ?? mutant.operator ?? '');
  const replacement = String(mutant.replacement ?? '');
  const keys: string[] = [];
  const editStart = Array.isArray(mutant.edit) ? mutant.edit[0] : mutant.location?.start;
  const editEnd = Array.isArray(mutant.edit) ? mutant.edit[1] : mutant.location?.end;
  if (editStart !== undefined && editEnd !== undefined) {
    keys.push(`${file}:${editStart}:${editEnd}:${rule}:${original}:${replacement}`);
  }
  if (mutant.location?.start !== undefined && mutant.location?.end !== undefined) {
    const locKey = `${file}:${mutant.location.start}:${mutant.location.end}:${rule}:${original}:${replacement}`;
    if (!keys.includes(locKey)) keys.push(locKey);
  }
  if (Array.isArray(mutant.operatorSwap)) {
    keys.push(`${file}:swap:${mutant.operatorSwap[0]}:${mutant.operatorSwap[1]}`);
  }
  if (rule === 'comparison-boundary/v1' && editStart !== undefined) {
    keys.push(`${file}:swap:${editStart}:${replacement}`);
  }
  return keys;
}

export function isSampledPriorMutant(sampledPriorKeys: Set<string> | null | undefined, mutant: BaselineMutant | null | undefined): boolean {
  if (!sampledPriorKeys?.size || !mutant) return false;
  return priorKilledKeysForMutant(mutant).some(key => sampledPriorKeys.has(key));
}

export function priorProvenance(prior: PriorKilledEntry | null | undefined): { status: 'killed'; tests?: unknown[] } | undefined {
  if (!prior) return undefined;
  return {
    status: 'killed',
    ...(Array.isArray(prior.tests) && prior.tests.length ? { tests: prior.tests } : {}),
  };
}

// Reads the `--skip-killed-from` reports. Yields each report with a check that tells whether a file still has
// the content the report saw (always true without a root).
function* readPriorReports(paths: string[], root: string | null) {
  const currentHashes = new Map<string, string | null>();
  const currentSha = (relFile: string): string | null => {
    if (!root || !relFile) return null;
    if (currentHashes.has(relFile)) return currentHashes.get(relFile)!;
    try {
      const target = resolve(root, relFile);
      const digest = createHash('sha256').update(readFileSync(target)).digest('hex');
      currentHashes.set(relFile, digest);
      return digest;
    } catch {
      currentHashes.set(relFile, null);
      return null;
    }
  };
  for (const filePath of paths) {
    if (!existsSync(filePath)) {
      throw new Error(`Prior report file not found: ${filePath}`);
    }
    let parsed: BaselineReport;
    try {
      parsed = expandCompactReport(JSON.parse(readFileSync(filePath, 'utf8'))) as BaselineReport;
    } catch (err: unknown) {
      throw new Error(`Invalid JSON in --skip-killed-from ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.mutants)) {
      throw new Error(`Invalid report in --skip-killed-from ${filePath}: expected a JSON object with a "mutants" array`);
    }
    const reportHashes = new Map<string, string>();
    if (parsed.sourceDigests && typeof parsed.sourceDigests === 'object') {
      for (const [f, digest] of Object.entries(parsed.sourceDigests)) {
        if (typeof digest === 'string') reportHashes.set(normalizePosixPath(f), digest);
      }
    }
    for (const entry of parsed.extraction ?? []) {
      const digest = entry?.sha256 ?? entry?.digest;
      if (entry?.file && typeof digest === 'string') {
        reportHashes.set(normalizePosixPath(entry.file), digest);
      }
    }
    const unchanged = (relFile: string): boolean => {
      if (!root) return true;
      const priorHash = reportHashes.get(relFile);
      const nowHash = currentSha(relFile);
      return Boolean(priorHash && nowHash && nowHash === priorHash);
    };
    yield { filePath, parsed, unchanged };
  }
}

function addPriorKills(map: Map<string, PriorKilledEntry>, filePath: string, parsed: BaselineReport, unchanged: (file: string) => boolean): void {
  for (const mutant of parsed.mutants!) {
    if (mutant?.status !== 'killed') continue;
    const relFile = normalizePosixPath(mutant.location?.file ?? '');
    if (!unchanged(relFile)) continue;
    const entry: PriorKilledEntry = {
      tests: Array.isArray(mutant.tests) ? mutant.tests : undefined,
      source: filePath,
    };
    for (const key of priorKilledKeysForMutant(mutant)) {
      if (!map.has(key)) map.set(key, entry);
    }
  }
}

export function loadKilledMutantsFromReports(paths: string[] = [], { root = null }: { root?: string | null } = {}): Map<string, PriorKilledEntry> {
  const map = new Map<string, PriorKilledEntry>();
  for (const { filePath, parsed, unchanged } of readPriorReports(paths, root)) {
    addPriorKills(map, filePath, parsed, unchanged);
  }
  return map;
}

// The place an edit or a gap is made at: file and source range of the expression, shared by every edit there.
function editPlaceKey(location: Partial<SourceLocation> | undefined): string | null {
  const file = normalizePosixPath(location?.file ?? '');
  if (!file || location?.start === undefined || location?.end === undefined) return null;
  return `${file}:${location.start}:${location.end}`;
}

function recordsPinnedBoundary(report: BaselineReport, mutant: BaselineMutant): boolean {
  return report.evaluation === 'evaluated' && report.capabilities?.thresholdSynthesis !== false &&
    mutant?.rule === 'comparison-boundary/v1' && mutant.integerBoundaryPinned === true &&
    (mutant.status === 'killed' || mutant.status === 'survived');
}

// Only retire a synthesized edit when the earlier report identified it as a missing input. Observing
// both outcomes cannot establish that any suite asserted the result or killed the edit.
function withoutPinnedInputGaps(prior: PriorSurvivorEntry): PriorSurvivorEntry {
  const retired = new Set<string>();
  const diagnostics: BaselineDiagnostic[] = [];
  for (const gap of prior.diagnostics) {
    if (gap.kind !== 'INPUT GAP' || !gap.mutations?.length) {
      diagnostics.push(gap);
      continue;
    }
    const mutations = gap.mutations.filter((edit) => {
      const rule = edit.rule ?? gap.rule;
      if (rule !== 'comparison-threshold/v1' && rule !== 'comparison-margin/v1' && rule !== 'comparison-value-threshold/v1') return true;
      for (const key of priorKilledKeysForMutant({ ...edit, rule, location: gap.location as SourceLocation })) retired.add(key);
      return false;
    });
    if (mutations.length === gap.mutations.length) diagnostics.push(gap);
    else if (mutations.length) diagnostics.push({ ...gap, rule: mutations[0].rule ?? gap.rule, mutations });
  }
  for (const gap of diagnostics) {
    for (const edit of gap.mutations ?? []) {
      for (const key of priorKilledKeysForMutant({ ...edit, rule: edit.rule ?? gap.rule, location: gap.location as SourceLocation })) retired.delete(key);
    }
  }
  const mutants = prior.mutants.filter((m) => !priorKilledKeysForMutant(m).some(key => retired.has(key)));
  return { ...prior, mutants, diagnostics };
}

// Retire obsolete inputs within each suite before deduplicating edits. Another suite can
// have assertion evidence for the same edit, or a different survivor at the same location.
function mergePinnedSurvivors(entries: PriorSurvivorEntry[]): PriorSurvivorEntry {
  const seen = new Set<string>();
  const mutants: BaselineMutant[] = [];
  const diagnostics: BaselineDiagnostic[] = [];
  const sources = new Map<object, string>();
  for (const entry of entries) {
    const filtered = withoutPinnedInputGaps(entry);
    const fresh = new Set<string>();
    for (const mutant of filtered.mutants) {
      const keys = priorKilledKeysForMutant(mutant);
      if (keys.some(key => seen.has(key))) continue;
      for (const key of keys) fresh.add(key);
      mutants.push(mutant);
      sources.set(mutant, entry.source ?? '');
    }
    if (!fresh.size) continue;
    for (const gap of filtered.diagnostics) {
      const edits = gap.mutations?.filter((edit) => !priorKilledKeysForMutant({
        ...edit, rule: edit.rule ?? gap.rule, location: gap.location as SourceLocation,
      }).some(key => seen.has(key)));
      if (gap.mutations?.length && !edits?.length) continue;
      const kept = edits && gap.mutations && edits.length < gap.mutations.length ? { ...gap, mutations: edits, rule: edits[0].rule ?? gap.rule } : gap;
      diagnostics.push(kept);
      sources.set(kept, entry.source ?? '');
    }
    for (const key of fresh) seen.add(key);
  }
  return { mutants, diagnostics, sources };
}

// Survivors of the `--skip-killed-from` reports, by place: the edits that survived there and the gaps reported
// for them. The first report with survivors at a place wins.
export function loadPriorSurvivorsFromReports(paths: string[] = [], { root = null, killed }: { root?: string | null; killed?: Map<string, PriorKilledEntry> } = {}): Map<string, PriorSurvivorEntry> {
  const map = new Map<string, PriorSurvivorEntry>();
  const pinned = new Set<string>();
  for (const { filePath, parsed, unchanged } of readPriorReports(paths, root)) {
    // Read each input once, including non-seekable process substitutions.
    if (killed) addPriorKills(killed, filePath, parsed, unchanged);
    const found = new Map<string, { source: string; mutants: BaselineMutant[]; diagnostics: BaselineDiagnostic[] }>();
    for (const mutant of parsed.mutants!) {
      const observed = recordsPinnedBoundary(parsed, mutant);
      if (mutant?.status !== 'survived' && !observed) continue;
      const key = editPlaceKey(mutant.location);
      if (!key || !unchanged(normalizePosixPath(mutant.location?.file))) continue;
      if (observed) pinned.add(key);
      if (mutant.status !== 'survived') continue;
      if (!found.has(key)) found.set(key, { source: filePath, mutants: [], diagnostics: [] });
      found.get(key)!.mutants.push(mutant);
    }
    for (const gap of Array.isArray(parsed.diagnostics) ? parsed.diagnostics : []) {
      const key = editPlaceKey(gap?.location);
      if (key && found.has(key)) found.get(key)!.diagnostics.push(gap);
    }
    for (const [key, entry] of found) {
      if (!map.has(key)) map.set(key, { ...entry, entries: [] });
      map.get(key)!.entries!.push(entry);
    }
  }
  for (const key of pinned) {
    if (map.has(key)) map.set(key, mergePinnedSurvivors(map.get(key)!.entries ?? []));
  }
  return map;
}

// A second-stage run (`--skip-killed-from`) evaluates the edits the first stage did not kill. Where the second
// stage decides none of the edits at a place the first stage reached without detecting them, the first stage's
// survivors and gaps stand: no layer detects those edits. The result is the verdict per edit across both runs.
// An edit whose kill is reused from the first stage is not a verdict of this stage, so a survivor beside it is
// carried too. Edits and gaps of a rule in `excludeRules` (this run's `--exclude-rule`) are left out.
export function carryPriorSurvivors<T extends BaselineReport>(result: T, priorSurvivors: Map<string, PriorSurvivorEntry> | null | undefined, { excludeRules = [], killedKeys = null }: { excludeRules?: string[]; killedKeys?: Set<string> | Map<string, unknown> | null } = {}): T {
  const excluded = new Set(excludeRules);
  // A report's edits carry `rule`; a gap names it itself or through its first edit.
  const ruleOf = (entry: BaselineMutant | BaselineDiagnostic) => entry.rule ?? (entry as BaselineDiagnostic).mutations?.[0]?.rule;
  // Before this merge, `prior-report` evidence marks only a kill reused from the first stage. An edit in a file this
  // stage's tests never load is `unevaluated`: no verdict of this stage either.
  const undecidedHere = (mutant: BaselineMutant) => mutant.status === 'unreached' || mutant.status === 'unevaluated' || mutant.evidence === 'prior-report';
  if (!priorSurvivors?.size || !Array.isArray(result?.mutants)) return result;
  const byPlace = new Map<string, BaselineMutant[]>();
  for (const mutant of result.mutants) {
    const key = editPlaceKey(mutant.location);
    if (!key) continue;
    if (!byPlace.has(key)) byPlace.set(key, []);
    byPlace.get(key)!.push(mutant);
  }
  const carried = new Map<string, PriorSurvivorEntry>();
  for (const [key, mutants] of byPlace) {
    const prior = priorSurvivors.get(key);
    if (prior && mutants.every(undecidedHere)) {
      const pinned = mutants.some(mutant => recordsPinnedBoundary(result, mutant));
      carried.set(key, pinned && !prior.sources ? mergePinnedSurvivors(prior.entries ?? [prior]) : prior);
    }
  }
  if (!carried.size) return result;
  const fromPrior = (mutant: BaselineMutant, source: string): BaselineMutant => {
    const { sourceVerdict, reachedTests, statusReason, baselineUnloaded, ...rest } = mutant;
    return { ...rest, status: 'survived', evidence: 'prior-report', priorSurvived: { source } };
  };
  const mutants: BaselineMutant[] = [];
  const placed = new Set<BaselineMutant>();
  // Keys of the first-stage survivors that another report's kill overrides; their gaps are not carried either.
  const detected = new Set<string>();
  // `killedKeys` (the `--skip-killed-from` kills) also covers an edit this run never planned: one report's kill of
  // it stands against another report's survivor.
  const killedElsewhere = (candidate: BaselineMutant): boolean => Boolean(killedKeys) && priorKilledKeysForMutant(candidate).some(key => killedKeys!.has(key));
  for (const mutant of result.mutants) {
    const key = editPlaceKey(mutant.location);
    const prior = key ? carried.get(key) : undefined;
    if (!prior) {
      mutants.push(mutant);
      continue;
    }
    const keys = new Set(priorKilledKeysForMutant(mutant));
    const match = prior.mutants.find((candidate) => priorKilledKeysForMutant(candidate).some(k => keys.has(k)));
    // A kill reused from another report stands: some suite detects that edit, whatever a third one let survive.
    const reusedKill = mutant.status === 'killed';
    mutants.push(match && !reusedKill ? { ...fromPrior(mutant, prior.sources?.get(match) ?? prior.source ?? ''), ...(match.tests ? { tests: match.tests } : {}) } : mutant);
    if (match) placed.add(match);
    if (match && reusedKill) for (const key of priorKilledKeysForMutant(match)) detected.add(key);
    // The first stage may have tried more edits at this place (thresholds it saw values for).
    if (mutant === byPlace.get(key!)!.at(-1)) {
      for (const candidate of prior.mutants) {
        const candidateRule = ruleOf(candidate);
        if (placed.has(candidate) || (candidateRule && excluded.has(candidateRule))) continue;
        if (killedElsewhere(candidate)) {
          for (const key of priorKilledKeysForMutant(candidate)) detected.add(key);
          continue;
        }
        mutants.push(fromPrior(candidate, prior.sources?.get(candidate) ?? prior.source ?? ''));
      }
    }
  }
  const diagnostics: BaselineDiagnostic[] = [...(result.diagnostics ?? [])];
  for (const prior of carried.values()) {
    for (const gap of prior.diagnostics) {
      const gapRule = ruleOf(gap);
      if (gapRule && excluded.has(gapRule)) continue;
      const edits = (gap.mutations ?? []).map((mutation) => ({ ...mutation, location: gap.location as SourceLocation }));
      if (edits.length && edits.every((candidate) => priorKilledKeysForMutant(candidate).some(key => detected.has(key)))) continue;
      // The first report numbered its gaps among its own; here they are numbered again among both stages' gaps,
      // in source order, so two gaps on the same code never share a finding ID.
      const { findingId: _numberedInPriorReport, ...rest } = gap;
      const carriedGap: BaselineDiagnostic = { ...rest, priorSurvived: { source: prior.sources?.get(gap) ?? prior.source } };
      const file = normalizePosixPath(gap.location?.file);
      const sameFile = (other: BaselineDiagnostic) => normalizePosixPath(other.location?.file) === file;
      const later = diagnostics.findIndex(other => sameFile(other) && (other.location?.start ?? 0) > (gap.location?.start ?? 0));
      const lastOfFile = diagnostics.findLastIndex(sameFile);
      diagnostics.splice(later >= 0 ? later : lastOfFile >= 0 ? lastOfFile + 1 : diagnostics.length, 0, carriedGap);
    }
  }
  return { ...result, mutants, diagnostics };
}

export function matchPriorKilled(priorKilledMap: Map<string, PriorKilledEntry> | null | undefined, mutant: BaselineMutant | null | undefined): PriorKilledEntry | null {
  if (!priorKilledMap || !priorKilledMap.size || !mutant) return null;
  for (const key of priorKilledKeysForMutant(mutant)) {
    const found = priorKilledMap.get(key);
    if (found) return found;
  }
  return null;
}

// Deterministically select `sampleCount` IDs from scoped prior-killed matches (`{ id, sortKey }`)
// so the current runner re-evaluates those edits (bypassing both prior skip and checkpoint cache).
export function selectSampledPriorIds<T>(matchedEntries: Array<{ id: T; sortKey: unknown }>, sampleCount: number): Set<T> {
  const count = Number(sampleCount ?? 0);
  if (!Array.isArray(matchedEntries) || !matchedEntries.length || !Number.isFinite(count) || count <= 0) {
    return new Set();
  }
  const ordered = [...matchedEntries].sort((a, b) => String(a.sortKey).localeCompare(String(b.sortKey)));
  return new Set(ordered.slice(0, count).map(entry => entry.id));
}

// Deterministically drop `sampleCount` unique prior-killed entries from `priorKilledMap`
// so the current runner independently re-evaluates a repeatable sample of unit-killed edits.
export function samplePriorKilledMap(priorKilledMap: Map<string, PriorKilledEntry> | null | undefined, sampleCount: number): Map<string, PriorKilledEntry> | null | undefined {
  const count = Number(sampleCount ?? 0);
  if (!priorKilledMap || !priorKilledMap.size || !Number.isFinite(count) || count <= 0) {
    return priorKilledMap;
  }
  const entryCanonicalKey = new Map<PriorKilledEntry, string>();
  for (const [key, entry] of priorKilledMap) {
    const prev = entryCanonicalKey.get(entry);
    if (prev === undefined || key < prev) entryCanonicalKey.set(entry, key);
  }
  const orderedEntries = [...entryCanonicalKey.entries()]
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([entry]) => entry);
  if (count >= orderedEntries.length) return new Map();
  const dropped = new Set(orderedEntries.slice(0, count));
  const out = new Map<string, PriorKilledEntry>();
  for (const [key, entry] of priorKilledMap) {
    if (!dropped.has(entry)) out.set(key, entry);
  }
  return out;
}

// The key an entry was written under, rebuilt from what the baseline file keeps of it.
function baselineEntryKeyBase(entry: BaselineEntry): string {
  const kind = String(entry.kind ?? 'GAP');
  const file = normalizePosixPath(entry.file);
  const rule = String(entry.rule ?? '');
  const code = String(entry.code ?? '');
  const comparison = normalizeComparisonExpression(entry.comparison);
  return comparison ? JSON.stringify([kind, file, rule, code, comparison]) : JSON.stringify([kind, file, rule, code]);
}

function partialScopeKey(entry: BaselineEntry): string {
  return JSON.stringify([baselineEntryKeyBase(entry), normalizeReplacementExpression(entry.replacement)]);
}

function countOccurrences(text: string, snippet: string): number {
  let count = 0;
  for (let at = text.indexOf(snippet); at !== -1; at = text.indexOf(snippet, at + snippet.length)) count++;
  return count;
}

// A finding ID ends in the position of the finding among the findings that share its file, rule and code. A run
// over part of a file's findings (see `partialRunSelection`) does not see the others, so the position it computes
// can be the one of a different, already recorded finding. Such a run may take an entry only when that cannot
// matter: every place the code occurs in the file is recorded. The recorded line is no evidence either way, since
// a new occurrence inserted above an old one takes over its line.
function createPartialScopeGuard(baselineEntries: BaselineEntry[], { readSource, scopeDigest, legacyScopeDigests }: ScopeOptions): (entry: BaselineEntry | undefined, diagnostic: BaselineDiagnostic) => boolean {
  // Recorded places per key: several replacements at one place share a line and count once, and entries
  // without a line count as one place together.
  const recordedPlaces = new Map<string, Set<string | number>>();
  for (const entry of baselineEntries) {
    if (!baselineEntryHasMetadata(entry)) continue;
    const base = partialScopeKey(entry);
    if (!recordedPlaces.has(base)) recordedPlaces.set(base, new Set());
    recordedPlaces.get(base)!.add(entry.line ?? 'unknown');
  }
  const sources = new Map<string, string | null>();
  const collapsedSource = (file: string): string | null => {
    if (!sources.has(file)) {
      let text: string | null = null;
      try {
        const raw = readSource?.(file);
        if (typeof raw === 'string') text = raw.replace(/\s+/g, ' ');
      } catch {
        // An unreadable file leaves nothing to count.
      }
      sources.set(file, text);
    }
    return sources.get(file) ?? null;
  };
  return (entry, diagnostic) => {
    if (!entry || !baselineEntryHasMetadata(entry)) return true;
    const file = normalizePosixPath(diagnostic.location?.file);
    if (entry.scopeDigest && entry.line !== undefined && entry.line === diagnostic.location?.line &&
        entry.column !== undefined && entry.column === diagnostic.location.column &&
        (entry.scopeDigest === scopeDigest?.(file) || legacyScopeDigests?.(file)?.includes(entry.scopeDigest))) return true;
    // The whole comparison where there is one: the replaced token alone (`>=`) occurs all over a file.
    const snippet = String(diagnostic.comparison?.expression ?? entry.comparison ?? diagnostic.expression ?? diagnostic.mutations?.[0]?.original ?? '')
      .replace(/\s+/g, ' ').trim();
    const text = snippet ? collapsedSource(file) : null;
    const occurrences = text ? countOccurrences(text, snippet) : 0;
    // Nothing to count (an `UNTESTED CHANGE` carries no code, the file cannot be read, or the code is not
    // spelled this way in it): the question cannot be put, and the entry is applied as it always was.
    if (occurrences === 0) return true;
    return (recordedPlaces.get(partialScopeKey(entry))?.size ?? 0) >= occurrences;
  };
}

export function applyBaseline(report: BaselineReport, baseline: Set<string> | ParsedBaseline | null | undefined, { partialScope = false, ...scope }: ScopeOptions & { partialScope?: boolean } = {}): BaselineReport {
  const annotated = annotateFindingIds(report.diagnostics ?? []);
  const baselineIds: Set<string> | undefined = baseline instanceof Set ? baseline : baseline?.ids;
  const baselineReasons: Map<string, string> | null | undefined = baseline instanceof Set ? null : baseline?.reasons;
  const baselineEntries: BaselineEntry[] = baseline instanceof Set ? [] : (baseline?.entries ?? []);
  if (!baselineIds || !baselineIds.size) {
    return { ...report, diagnostics: annotated };
  }
  const entriesById = new Map<string, BaselineEntry>(baselineEntries.map(entry => [entry.id, entry]));
  const legacy = legacyFindingLookup(baselineEntries, annotated, baselineIds);
  const kept: AnnotatedBaselineDiagnostic[] = [];
  const suppressedIds: string[] = [];
  const suppressedReasons: Record<string, string> = {};
  const suppressedSites = new Set<string>();
  const suppressedEditKeys = new Set<string>();
  const positions = indexPositions(baselineEntries);
  // A stale duplicate may give a new row a direct ID too. Prefer the direct ID still at its recorded position.
  const anchoredDuplicates = new Set<string>();
  for (const diagnostic of annotated) {
    const entry = entriesById.get(diagnostic.findingId);
    if (!entry) continue;
    const position = editPosition(entry);
    if (!position || position !== editPosition(diagnosticEntry(diagnostic)) || !baselineEntryMatchesDiagnostic(entry, diagnostic)) continue;
    for (const sibling of positions.get(position) ?? []) {
      if (sibling.id !== entry.id && sameFamilyEdit(entry, sibling)) anchoredDuplicates.add(sibling.id);
    }
  }
  const matches = new Map<AnnotatedBaselineDiagnostic, string>();
  const consumedIds = new Set<string>();
  const migrated: Array<{ from: string; to: string; file: string; comparison: string | undefined }> = [];
  const mismatched: ReturnType<typeof mismatchDetails>[] = [];
  function mismatchDetails(id: string, entry: BaselineEntry, diagnostic: AnnotatedBaselineDiagnostic) {
    const replacement = replacementOf(diagnostic);
    return {
      id, findingId: diagnostic.findingId, file: normalizePosixPath(diagnostic.location?.file),
      ...(entry.comparison ? { expectedComparison: entry.comparison } : {}),
      ...(diagnostic.comparison?.expression ? { actualComparison: diagnostic.comparison.expression } : {}),
      ...(entry.replacement !== undefined && replacement !== undefined && entry.replacement !== String(replacement)
        ? { expectedReplacement: entry.replacement, actualReplacement: String(replacement) } : {}),
    };
  }
  const ambiguous: Array<{ id: string; file: string; line?: number; baselineLine?: number }> = [];
  const unambiguous = partialScope ? createPartialScopeGuard(baselineEntries, scope) : () => true;
  function reserve(diagnostic: AnnotatedBaselineDiagnostic, matchedId: string | null): void {
    if (!matchedId) return;
    const entry = entriesById.get(matchedId);
    const matchedPosition = entry && editPosition(entry);
    if (matchedPosition && anchoredDuplicates.has(matchedId) && matchedPosition !== editPosition(diagnosticEntry(diagnostic))) return;
    if (!unambiguous(entry, diagnostic)) {
      ambiguous.push({
        id: matchedId,
        file: normalizePosixPath(diagnostic.location?.file),
        ...(diagnostic.location?.line !== undefined ? { line: diagnostic.location.line } : {}),
        ...(entry?.line !== undefined ? { baselineLine: entry.line } : {}),
      });
      if (migrated.at(-1)?.from === matchedId && migrated.at(-1)?.to === diagnostic.findingId) migrated.pop();
      return;
    }
    consumedIds.add(matchedId);
    matches.set(diagnostic, matchedId);
    if (matchedPosition) {
      for (const sibling of positions.get(matchedPosition) ?? []) {
        if (entry && sibling.kind !== entry.kind && sameFamilyEdit(entry, sibling)) consumedIds.add(sibling.id);
      }
    }
  }

  for (const diagnostic of annotated) {
    let matchedId: string | null = null;
    if (baselineIds.has(diagnostic.findingId) && !consumedIds.has(diagnostic.findingId)) {
      const entry = entriesById.get(diagnostic.findingId);
      if (!entry || baselineEntryMatchesDiagnostic(entry, diagnostic)) {
        matchedId = diagnostic.findingId;
      } else {
        mismatched.push(mismatchDetails(diagnostic.findingId, entry, diagnostic));
      }
    }
    if (!matchedId) {
      matchedId = legacy.find(diagnostic, consumedIds) ?? null;
      const mismatch = legacy.mismatches.get(diagnostic);
      if (matchedId) {
        migrated.push({
          from: matchedId,
          to: diagnostic.findingId,
          file: normalizePosixPath(diagnostic.location?.file),
          comparison: diagnostic.comparison?.expression,
        });
      } else if (mismatch) {
        mismatched.push(mismatchDetails(mismatch.id, mismatch, diagnostic));
      }
    }
    reserve(diagnostic, matchedId);
  }

  // Reserve exact positions across the entire report before pairing moved occurrences.
  // Include direct matches in both ordinal sequences so they never shift a later pair.
  const nextOccurrence = familyOccurrences(baselineEntries.filter(entry => baselineIds.has(entry.id)));
  const pending = new Map<AnnotatedBaselineDiagnostic, BaselineEntry>();
  for (const diagnostic of annotated) {
    const item = diagnosticEntry(diagnostic);
    if (!isSurvivorFamily(item)) continue;
    const candidate = nextOccurrence(item);
    if (matches.has(diagnostic)) continue;
    const position = editPosition(item);
    const exact = position && positions.get(position)?.find(entry =>
      entry.kind !== item.kind && baselineIds.has(entry.id) && !consumedIds.has(entry.id) && sameFamilyEdit(entry, item));
    if (exact) {
      reserve(diagnostic, exact.id);
      continue;
    }
    if (candidate && candidate.kind !== item.kind) pending.set(diagnostic, candidate);
  }
  for (const [diagnostic, candidate] of pending) {
    if (!consumedIds.has(candidate.id)) reserve(diagnostic, candidate.id);
  }

  for (const diagnostic of annotated) {
    const matchedId = matches.get(diagnostic);
    if (matchedId) {
      suppressedIds.push(matchedId);
      if (diagnostic.site) suppressedSites.add(diagnostic.site);
      const file = normalizePosixPath(diagnostic.location?.file);
      for (const m of diagnostic.mutations ?? []) {
        if (Array.isArray(m.edit)) {
          suppressedEditKeys.add(`${file}:${m.edit[0]}:${m.edit[1]}:${String(m.replacement ?? '')}`);
        }
      }
      const reason = baselineReasons?.get?.(matchedId);
      if (typeof reason === 'string' && reason.trim().length > 0) {
        suppressedReasons[matchedId] = reason;
      }
    } else {
      kept.push(diagnostic);
    }
  }
  const keptSites = new Set(kept.map(d => d.site).filter(Boolean));
  const mutants = Array.isArray(report.mutants)
    ? report.mutants.map((mutant) => {
      const mid = mutant.id ?? mutant.site;
      const file = normalizePosixPath(mutant.location?.file);
      const editKey = Array.isArray(mutant.edit)
        ? `${file}:${mutant.edit[0]}:${mutant.edit[1]}:${String(mutant.replacement ?? '')}`
        : null;
      const matchedSuppressed = (editKey && suppressedEditKeys.has(editKey)) ||
        (mid && suppressedSites.has(mid) && !keptSites.has(mid));
      if (!matchedSuppressed) return mutant;
      return { ...mutant, [baselineSuppressedSymbol]: true };
    })
    : report.mutants;
  return {
    ...report,
    ...(mutants !== undefined ? { mutants } : {}),
    diagnostics: kept,
    suppressed: {
      baseline: suppressedIds.length,
      ids: suppressedIds,
      ...(Object.keys(suppressedReasons).length ? { reasons: suppressedReasons } : {}),
      ...(migrated.length ? { migrated } : {}),
      ...(mismatched.length ? { mismatched } : {}),
      ...(ambiguous.length ? { ambiguous } : {}),
    },
  };
}
