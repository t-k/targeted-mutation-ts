function hasSpan(diagnostic: any): boolean {
  return Boolean(
    diagnostic?.location &&
    typeof diagnostic.location.file === 'string' &&
    typeof diagnostic.location.start === 'number' &&
    typeof diagnostic.location.end === 'number'
  );
}

function strictlyEncloses(outer: any, inner: any): boolean {
  return outer.location.file === inner.location.file &&
    outer.location.start <= inner.location.start &&
    inner.location.end <= outer.location.end &&
    (outer.location.start < inner.location.start || inner.location.end < outer.location.end);
}

function isConstantInnerGap(diagnostic: any): boolean {
  if (diagnostic?.kind !== 'INPUT GAP') return false;
  const rule = diagnostic.rule ?? diagnostic.mutations?.[0]?.rule;
  return rule === 'equality-constant/v1';
}

function isRedundantOuterGap(diagnostic: any): boolean {
  if (diagnostic?.kind !== 'INPUT GAP') return false;
  const rule = diagnostic.rule ?? diagnostic.mutations?.[0]?.rule;
  if (rule !== 'ignored-operand/v1') return false;
  // Only suppress left-operand drop `(a, b)` when the direct left operand is already reported as always-constant.
  // Never suppress right-operand drop `a && (b, true)` since that represents an independent test obligation.
  const replacement = String(diagnostic.mutations?.[0]?.replacement ?? '');
  return !replacement.includes('&&') && !replacement.includes('||') && !replacement.includes('??');
}

function inferConstantForm(inner: any): 'true' | 'false' | null {
  if (inner.constantForm === 'true' || inner.constantForm === 'false') return inner.constantForm;
  const rep = String(inner.mutations?.[0]?.replacement ?? '').trim();
  if (/,\s*false\)$/.test(rep) || rep === 'false') return 'false';
  if (/,\s*true\)$/.test(rep) || rep === 'true') return 'true';
  return null;
}

function matchesDirectLeftObligation(outer: any, inner: any): boolean {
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

// Suppress duplicate outer `ignored-operand/v1` (left-drop) INPUT GAP when its direct left operand
// is already reported as an `equality-constant/v1` INPUT GAP with the same input obligation.
// When `mutants` is passed, records a JSON-serializable `coveredBy` link on the suppressed mutant
// so reports and `explain` remain traceable without exposing a bare `survived` line in default text output.
export function suppressEnclosingDiagnostics(diagnostics: any[], mutants: any[] | null = null): any[] {
  if (!Array.isArray(diagnostics) || diagnostics.length < 2) return diagnostics;
  const innerConstantGaps = diagnostics.filter(d => isConstantInnerGap(d) && hasSpan(d));
  if (!innerConstantGaps.length) return diagnostics;

  const mutantsBySite = Array.isArray(mutants) ? new Map<any, any[]>() : null;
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
    if (!isRedundantOuterGap(outer) || !hasSpan(outer)) return true;
    const covering = innerConstantGaps.find(inner => matchesDirectLeftObligation(outer, inner));
    if (!covering) return true;
    if (mutantsBySite && outer.site) {
      const linked = mutantsBySite.get(outer.site) ?? [];
      const link = {
        ...(covering.site ? { site: covering.site } : {}),
        rule: covering.rule ?? covering.mutations?.[0]?.rule ?? 'equality-constant/v1',
        ...(covering.findingId ? { findingId: covering.findingId } : {}),
      };
      for (const m of linked) {
        m.coveredBy = link;
      }
    }
    return false;
  });
}
