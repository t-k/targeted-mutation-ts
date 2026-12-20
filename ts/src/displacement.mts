export function shiftedReplacement(source: Buffer, site: any, adjustment: number): string {
  const operand = source.subarray(site.right[0], site.right[1]).toString();
  const literal = /^-?\s*\d+$/.test(operand) ? Number(operand.replace(/\s+/g, '')) : NaN;
  return Number.isSafeInteger(literal) && Number.isSafeInteger(literal + adjustment)
    ? String(literal + adjustment)
    : `((${operand}) ${adjustment < 0 ? '-' : '+'} ${Math.abs(adjustment)})`;
}

export function tighteningEdit(source: Buffer, site: any) {
  const adjustment = site.operator === '<' ? -1 : 1;
  return { site, edit: site.right, replacement: shiftedReplacement(source, site, adjustment), rule: 'comparison-tighten/v1', adjustment };
}

export function tightenComparison(source: Buffer, site: any, observation: any, enabled: boolean) {
  if (!enabled || !observation.complete || !observation.rows.length || !['<', '>'].includes(site.operator)) return null;
  const trial = tighteningEdit(source, site);
  if (observation.rows.some(({ operands }: { operands: number[] }) => !Number.isSafeInteger(operands[1] + trial.adjustment))) return null;
  return { ...trial, observation };
}
