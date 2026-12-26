// The targeted rules, in the order they are listed. `--help` prints this table, and the documentation is checked
// against it (`test/rule-documentation.test.mts`), so a new rule is added here first.
export interface TargetedRule {
  id: string;
  // The edit in a few words, for `--help`.
  summary: string;
}

const table = {
  constant: { id: 'equality-constant/v1', summary: 'an equality that is always true or always false' },
  nullish: { id: 'nullish-equality/v1', summary: '== null for === null, null for undefined' },
  ignored: { id: 'ignored-operand/v1', summary: 'an operand of && || ?? that never decides' },
  fallback: { id: 'nullish-fallback/v1', summary: '?? for ||, and || for ??' },
  arithmetic: { id: 'arithmetic-swap/v1', summary: 'another arithmetic operator' },
  extreme: { id: 'extreme-swap/v1', summary: 'Math.min for Math.max' },
  rounding: { id: 'rounding-swap/v1', summary: 'another rounding function' },
  ends: { id: 'sequence-end/v1', summary: 'the other end of a list, or the last match for the first' },
  order: { id: 'sort-order/v1', summary: 'a numeric sort without its comparison' },
  awaited: { id: 'await-dropped/v1', summary: 'a call that is no longer awaited' },
  copy: { id: 'copy-dropped/v1', summary: 'the original in place of its copy' },
  spreadDrop: { id: 'spread-property-drop/v1', summary: 'an object spread update without one of its properties' },
  prefixSubstring: { id: 'prefix-to-substring/v1', summary: 'includes for startsWith and endsWith' },
  replaceMultiplicity: { id: 'replace-multiplicity/v1', summary: 'replace one match instead of all, or all instead of one' },
  clampBound: { id: 'clamp-bound/v1', summary: 'a Math.min/Math.max clamp without one bound' },
  literalSetPrune: { id: 'literal-set-prune/v1', summary: '[...].includes(x) without one literal' },
  mergePrecedence: { id: 'merge-precedence/v1', summary: '{ ...b, ...a } for { ...a, ...b }' },
  quantifierSwap: { id: 'quantifier-swap/v1', summary: 'some for every' },
  regexAnchor: { id: 'regex-anchor-slack/v1', summary: 'a tested regular expression without ^ or $' },
  cleanupDropped: { id: 'cleanup-dropped/v1', summary: 'a finally block without its cleanup call' },
  guardOutcome: { id: 'guard-outcome/v1', summary: 'an early return, throw or continue that never runs' },
  catchPath: { id: 'catch-path/v1', summary: 'an error passed on in place of its fallback' },
  valueThreshold: { id: 'comparison-value-threshold/v1', summary: 'another fraction, BigInt, text or Date threshold' },
  optionDrop: { id: 'option-drop/v1', summary: 'a call without one of its optional options' },
  ownKey: { id: 'own-key/v1', summary: 'Object.hasOwn for in, map.has(k) for a truthy map.get(k)' },
} satisfies Record<string, TargetedRule>;

export const targetedRuleList: readonly TargetedRule[] = Object.values(table);

export const targetedRules = Object.fromEntries(
  Object.entries(table).map(([key, rule]) => [key, rule.id]),
) as Record<keyof typeof table, string>;
