import { targetedRules } from './targeted-rules.mjs';
import type { DiagnosticRecord, SourceLocation } from './types.mjs';

interface CoveredByLink {
  site?: string;
  rule: string;
  findingId?: string;
}

interface DiagnosticWithSpan extends DiagnosticRecord {
  location: Partial<SourceLocation> & { file: string; start: number; end: number };
  site?: string;
  findingId?: string;
}

interface SuppressibleMutant {
  id?: string;
  site?: string;
  coveredBy?: CoveredByLink;
  status?: string;
  statusReason?: string;
  [key: string]: unknown;
}

function hasSpan(diagnostic: DiagnosticRecord | null | undefined): diagnostic is DiagnosticWithSpan {
  return Boolean(
    diagnostic?.location &&
    typeof diagnostic.location.file === 'string' &&
    typeof diagnostic.location.start === 'number' &&
    typeof diagnostic.location.end === 'number'
  );
}

function strictlyEncloses(outer: DiagnosticWithSpan, inner: DiagnosticWithSpan): boolean {
  return outer.location.file === inner.location.file &&
    outer.location.start <= inner.location.start &&
    inner.location.end <= outer.location.end &&
    (outer.location.start < inner.location.start || inner.location.end < outer.location.end);
}

function isEqualityConstant(diagnostic: DiagnosticRecord | null | undefined): boolean {
  return (diagnostic?.rule ?? diagnostic?.mutations?.[0]?.rule) === targetedRules.constant;
}

function isRedundantOuterGap(diagnostic: DiagnosticRecord | null | undefined): boolean {
  if (diagnostic?.kind !== 'INPUT GAP') return false;
  const rule = diagnostic.rule ?? diagnostic.mutations?.[0]?.rule;
  if (rule !== 'ignored-operand/v1') return false;
  // Legacy diagnostics without operand metadata can only identify a left drop.
  const replacement = String(diagnostic.mutations?.[0]?.replacement ?? '');
  return !replacement.includes('&&') && !replacement.includes('||') && !replacement.includes('??');
}

function inferConstantForm(inner: DiagnosticRecord): 'true' | 'false' | null {
  if (inner.constantForm === 'true' || inner.constantForm === 'false') return inner.constantForm;
  const rep = String(inner.mutations?.[0]?.replacement ?? '').trim();
  if (/,\s*false\)$/.test(rep) || rep === 'false') return 'false';
  if (/,\s*true\)$/.test(rep) || rep === 'true') return 'true';
  return null;
}

function matchesDirectLeftObligation(outer: DiagnosticWithSpan, inner: DiagnosticWithSpan): boolean {
  if (outer === inner || outer.location.file !== inner.location.file) return false;
  if (Array.isArray(outer.leftSpan) && outer.leftSpan.length === 2) {
    if (inner.location.start !== outer.leftSpan[0] || inner.location.end !== outer.leftSpan[1]) return false;
    if (outer.logicalOperator === '||') {
      const form = inferConstantForm(inner);
      return form === null || form === 'false';
    }
    if (outer.logicalOperator === '&&') {
      const form = inferConstantForm(inner);
      return form === null || form === 'true';
    }
    if (outer.logicalOperator === '??') return false;
    return true;
  }
  // Fallback for synthetic diagnostics without AST leftSpan: require left-aligned strict enclosure.
  return strictlyEncloses(outer, inner) && inner.location.start === outer.location.start;
}

// A survivor whose rule had nothing to say about any evaluation (see `inapplicableReason`) is not a gap. A session
// leaves such an edit out before its trials; a runner without that step learns it here, and lists it the same way.
function settleInapplicable<D extends DiagnosticRecord>(diagnostics: D[], mutants: SuppressibleMutant[] | null): D[] {
  const reasons = new Map<unknown, string>();
  for (const { site, inapplicable } of diagnostics) if (typeof inapplicable === 'string') reasons.set(site, inapplicable);
  if (!reasons.size) return diagnostics;
  for (const mutant of mutants ?? []) {
    const reason = reasons.get(mutant.id) ?? reasons.get(mutant.site);
    if (reason !== undefined) Object.assign(mutant, { status: 'ignored', statusReason: reason });
  }
  return diagnostics.filter(diagnostic => typeof diagnostic.inapplicable !== 'string');
}

// The `full` profile holds the condition of an early exit at `false` twice: as `ConditionalExpression` and, with the
// condition still evaluated, as `guard-outcome/v1`. Both ask for the same input or the same assertion.
function isSameGuard(gap: DiagnosticWithSpan, guard: DiagnosticWithSpan): boolean {
  return gap.kind === guard.kind && gap.location.file === guard.location.file &&
    gap.location.start === guard.location.start && gap.location.end === guard.location.end;
}

const isGuardGap = (diagnostic: DiagnosticRecord): boolean => diagnostic.rule === targetedRules.guardOutcome;

// Suppress duplicate outer `ignored-operand/v1` gaps when the dropped operand
// has the same INPUT GAP or ASSERTION GAP as an equality constant. A right
// drop still evaluates the comparison, so loose equality could add coercion.
// Also suppress conditions covered by an equality constant or false guard.
// When `mutants` is passed, records a JSON-serializable `coveredBy` link on the suppressed mutant
// so reports and `explain` remain traceable without exposing a bare `survived` line in default text output.
export function suppressEnclosingDiagnostics<D extends DiagnosticRecord>(reported: D[], mutants: SuppressibleMutant[] | null = null): D[] {
  if (!Array.isArray(reported)) return reported;
  const diagnostics = settleInapplicable(reported, mutants);
  if (diagnostics.length < 2) return diagnostics;
  const constants = diagnostics.filter((d): d is D & DiagnosticWithSpan => isEqualityConstant(d) && hasSpan(d));
  const guardGaps = diagnostics.filter((d): d is D & DiagnosticWithSpan => isGuardGap(d) && hasSpan(d));
  if (!constants.length && !guardGaps.length) return diagnostics;

  const mutantsBySite = Array.isArray(mutants) ? new Map<string, SuppressibleMutant[]>() : null;
  if (mutantsBySite && mutants) {
    for (const m of mutants) {
      for (const key of [m.id, m.site]) {
        if (!key) continue;
        let list = mutantsBySite.get(key);
        if (!list) mutantsBySite.set(key, list = []);
        if (!list.includes(m)) list.push(m);
      }
    }
  }

  return diagnostics.filter(outer => {
    if (!hasSpan(outer)) return true;
    const form = outer.rule === 'ConditionalExpression' ? outer.mutations?.[0]?.replacement : undefined;
    let covering;
    if (outer.rule === 'ignored-operand/v1' && outer.operandForm === 'right') {
      const expected = outer.logicalOperator === '||' ? 'false' : outer.logicalOperator === '&&' ? 'true' : undefined;
      const span = outer.rightSpan;
      if (span && expected) {
        covering = constants.find(inner => inner.strictEquality === true && inner.kind === outer.kind && inner.location.file === outer.location.file &&
          inner.location.start === span[0] && inner.location.end === span[1] &&
          inferConstantForm(inner) === expected);
      }
    } else if (isRedundantOuterGap(outer)) {
      covering = constants.find(inner => inner.kind === 'INPUT GAP' && matchesDirectLeftObligation(outer, inner));
    } else if (form === 'true' || form === 'false') {
      covering = constants.find(inner => inner.pureOperands === true && isSameGuard(outer, inner) && inferConstantForm(inner) === form);
      if (!covering && form === 'false') covering = guardGaps.find(guard => isSameGuard(outer, guard));
    }
    if (!covering) return true;
    const outerSite = typeof outer.site === 'string' ? outer.site : undefined;
    if (mutantsBySite && outerSite) {
      const linked = mutantsBySite.get(outerSite) ?? [];
      const link: CoveredByLink = {
        ...(typeof covering.site === 'string' && covering.site ? { site: covering.site } : {}),
        rule: covering.rule ?? covering.mutations?.[0]?.rule ?? 'equality-constant/v1',
        ...(typeof covering.findingId === 'string' && covering.findingId ? { findingId: covering.findingId } : {}),
      };
      for (const m of linked) {
        m.coveredBy = link;
      }
    }
    return false;
  });
}
