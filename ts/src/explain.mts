import { expandCompactReport } from './json-compact.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { annotateFindingIds } from './baseline.mjs';
import type { RenderableReport, ReportedGap, ReportedMutant, ReportedMutation, ReportedTest } from './cli-output.mjs';
import type { SourceLocation } from './types.mjs';

type AnnotatableGaps = Parameters<typeof annotateFindingIds>[0];

interface LinkedDiagnostic {
  diag: ReportedGap;
  findingId?: string;
}

// One thing `explain` can show: a finding with its mutant, or a mutant with its findings.
interface ExplainEntry {
  kind: string;
  primaryId: string;
  ids: string[];
  mutantId?: string | null;
  siteId?: string | null;
  mutant: ReportedMutant | null;
  diagnostics: LinkedDiagnostic[];
}

interface LocationQuery {
  file: string;
  line: number;
  column: number | null;
}

const printable = (value: unknown): string => stripVTControlCharacters(String(value)).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
const singleLine = (value: unknown): string => printable(value).replace(/\s+/g, ' ').trim();

function shortRuleName(rule: unknown): string {
  return String(rule ?? '').replace(/\/v\d+$/, '');
}

function formatComparison(comparison: string | { expression?: unknown } | null | undefined): string | null {
  if (!comparison) return null;
  if (typeof comparison === 'string') return singleLine(comparison);
  if (typeof comparison === 'object' && comparison.expression) return singleLine(comparison.expression);
  return null;
}

function defaultIgnoreSelector(mutant: ReportedMutant | null, diagnostic: ReportedGap | null): string {
  if (diagnostic?.ignoreSelector) {
    const raw = singleLine(diagnostic.ignoreSelector);
    if (raw.startsWith('// tmt:ignore') || raw.startsWith('/* tmt:ignore')) return raw;
    return `// tmt:ignore[${raw}] <reason>`;
  }
  const rule = shortRuleName(diagnostic?.rule ?? mutant?.rule ?? mutant?.mutatorName);
  if (rule === 'change-undone') {
    return 'not supported via tmt:ignore (use --baseline to suppress diff-reversion findings)';
  }
  const col = diagnostic?.location?.column ?? mutant?.location?.column;
  if (rule && Number.isInteger(col) && col! > 0) return `// tmt:ignore[${singleLine(rule)}@${col}] <reason>`;
  if (rule) return `// tmt:ignore[${singleLine(rule)}] <reason>`;
  return '// tmt:ignore <reason>';
}

function locationLabel(loc: Partial<SourceLocation> | null | undefined): string {
  if (!loc?.file) return '<unknown>';
  const file = printable(loc.file);
  if (!Number.isSafeInteger(loc.line) || loc.line! < 1) return file;
  if (!Number.isSafeInteger(loc.column) || loc.column! < 1) return `${file}:${loc.line}`;
  return `${file}:${loc.line}:${loc.column}`;
}

function matchesDiagMutation(mutant: ReportedMutant | null | undefined, diagMut: ReportedMutation | null | undefined): boolean {
  if (!mutant || !diagMut) return false;
  const mRule = mutant.rule ?? mutant.mutatorName;
  if (diagMut.rule && mRule && diagMut.rule !== mRule) return false;
  if (Array.isArray(diagMut.edit) && Array.isArray(mutant.edit)) {
    if (diagMut.edit[0] !== mutant.edit[0] || diagMut.edit[1] !== mutant.edit[1]) return false;
  }
  if (diagMut.replacement !== undefined && mutant.replacement !== undefined && diagMut.replacement !== mutant.replacement) {
    return false;
  }
  return true;
}

function findLinkedMutant(mutants: ReportedMutant[], diag: ReportedGap): ReportedMutant | null {
  const siteCandidates = diag?.site
    ? mutants.filter(m => m.id === diag.site || m.site === diag.site || m.sharedWith === diag.site)
    : mutants;
  if (Array.isArray(diag?.mutations) && diag.mutations.length === 1) {
    const exact = siteCandidates.find(m => matchesDiagMutation(m, diag.mutations![0]));
    if (exact) return exact;
  }
  if (Array.isArray(diag?.mutations) && diag.mutations.length > 1) {
    // Multi-mutant diagnostic: prefer diagnostic-level metadata instead of picking one arbitrary mutant.
    return null;
  }
  if (!diag?.site) return null;
  const ruleMatched = diag.rule
    ? siteCandidates.find(m => (m.rule ?? m.mutatorName) === diag.rule && m.status === 'survived')
      ?? siteCandidates.find(m => (m.rule ?? m.mutatorName) === diag.rule)
    : null;
  return ruleMatched
    ?? siteCandidates.find(m => m.status === 'survived')
    ?? siteCandidates.find(m => m.id === diag.site)
    ?? siteCandidates[0]
    ?? null;
}

function collectExplainIndexes(report: RenderableReport | null | undefined): { findingEntries: ExplainEntry[]; mutantEntries: ExplainEntry[] } {
  const mutants: ReportedMutant[] = Array.isArray(report?.mutants) ? report!.mutants : [];
  const diagnostics = annotateFindingIds((Array.isArray(report?.diagnostics) ? report!.diagnostics : []) as AnnotatableGaps) as ReportedGap[];

  const findingEntries = diagnostics.map(diag => ({
    kind: 'finding',
    primaryId: String(diag.findingId ?? ''),
    ids: diag.findingId ? [String(diag.findingId)] : [],
    mutant: findLinkedMutant(mutants, diag),
    diagnostics: [{ diag, findingId: diag.findingId }],
  }));

  const mutantEntries = mutants.map(mutant => {
    const linked = diagnostics
      .filter(diag => {
        const sameSite = (mutant.id && diag.site === mutant.id) ||
          (mutant.site && diag.site === mutant.site) ||
          (mutant.sharedWith && diag.site === mutant.sharedWith);
        if (!sameSite) return false;
        if (Array.isArray(diag.mutations) && diag.mutations.length) {
          return diag.mutations.some(dm => matchesDiagMutation(mutant, dm));
        }
        if (diag.rule && (mutant.rule ?? mutant.mutatorName)) {
          return diag.rule === (mutant.rule ?? mutant.mutatorName);
        }
        return true;
      })
      .map(diag => ({ diag, findingId: diag.findingId }));
    const ids = new Set<string>();
    if (mutant.id) ids.add(String(mutant.id));
    if (mutant.site) ids.add(String(mutant.site));
    return {
      kind: 'mutant',
      primaryId: String(mutant.id ?? mutant.site ?? ''),
      mutantId: mutant.id ? String(mutant.id) : null,
      siteId: mutant.site ? String(mutant.site) : null,
      ids: [...ids],
      mutant,
      diagnostics: linked,
    };
  });

  return { findingEntries, mutantEntries };
}

function describeCandidateEntry(entry: ExplainEntry): string {
  const diag = entry.diagnostics?.[0]?.diag;
  const fid = entry.diagnostics?.[0]?.findingId;
  const location = locationLabel(entry.mutant?.location ?? diag?.location);
  const rule = diag?.rule ?? entry.mutant?.rule ?? entry.mutant?.mutatorName ?? 'unknown';
  if (entry.kind === 'mutant' && entry.mutantId) {
    const idLabel = fid && fid !== entry.mutantId ? `${printable(entry.mutantId)} / ${printable(fid)}` : printable(entry.mutantId);
    return `${idLabel} (${printable(rule)}) ${location}`;
  }
  const idLabel = fid ?? entry.primaryId;
  return `${printable(idLabel)} (${printable(rule)}) ${location}`;
}

function parseLocationQuery(query: string): LocationQuery | null {
  const match = /^(.+?):(\d+)(?::(\d+))?$/.exec(query);
  if (!match) return null;
  const file = match[1].replaceAll('\\', '/').replace(/^\.\//, '');
  const line = Number(match[2]);
  const column = match[3] !== undefined ? Number(match[3]) : null;
  if (!file || !Number.isInteger(line) || line < 1) return null;
  if (column !== null && (!Number.isInteger(column) || column < 1)) return null;
  return { file, line, column };
}

function normalizeExplainFile(file: unknown): string {
  return String(file).replaceAll('\\', '/').replace(/^\.\//, '');
}

function entryFile(entry: ExplainEntry): string | null {
  const file = entry.mutant?.location?.file ?? entry.diagnostics?.[0]?.diag?.location?.file;
  return file ? normalizeExplainFile(file) : null;
}

function entryLine(entry: ExplainEntry): number | null {
  const line = entry.mutant?.location?.line ?? entry.diagnostics?.[0]?.diag?.location?.line;
  return Number.isSafeInteger(line) && Number(line) >= 1 ? Number(line) : null;
}

function fileMatchesQuery(normFile: string, queryFile: string, suffixMode: boolean): boolean {
  if (!suffixMode) return normFile === queryFile;
  return normFile === queryFile || normFile.endsWith('/' + queryFile);
}

function entryMatchesLocation(entry: ExplainEntry, locQuery: LocationQuery, suffixMode = false): boolean {
  const loc = entry.mutant?.location ?? entry.diagnostics?.[0]?.diag?.location;
  if (!loc?.file) return false;
  const normFile = normalizeExplainFile(loc.file);
  if (!fileMatchesQuery(normFile, locQuery.file, suffixMode)) return false;
  if (Number(loc.line) !== locQuery.line) return false;
  if (locQuery.column !== null && Number(loc.column) !== locQuery.column) return false;
  return true;
}

function findNearestEntries(entries: ExplainEntry[], locQuery: LocationQuery, limit = 3): ExplainEntry[] {
  const exactFileEntries = entries.filter(entry => {
    const file = entryFile(entry);
    return file !== null && fileMatchesQuery(file, locQuery.file, false) && entryLine(entry) !== null;
  });
  const candidates = exactFileEntries.length
    ? exactFileEntries
    : entries.filter(entry => {
      const file = entryFile(entry);
      return file !== null && fileMatchesQuery(file, locQuery.file, true) && entryLine(entry) !== null;
    });
  if (!candidates.length) return [];
  const sorted = [...candidates].sort((a, b) => {
    const lineA = entryLine(a)!;
    const lineB = entryLine(b)!;
    const distDiff = Math.abs(lineA - locQuery.line) - Math.abs(lineB - locQuery.line);
    if (distDiff !== 0) return distDiff;
    if (lineA !== lineB) return lineA - lineB;
    const fileDiff = (entryFile(a) ?? '').localeCompare(entryFile(b) ?? '');
    if (fileDiff !== 0) return fileDiff;
    return a.primaryId.localeCompare(b.primaryId);
  });
  const seenLines = new Set<string>();
  const nearest: ExplainEntry[] = [];
  for (const entry of sorted) {
    const key = `${entryFile(entry)}:${entryLine(entry)}`;
    if (seenLines.has(key)) continue;
    seenLines.add(key);
    nearest.push(entry);
    if (nearest.length >= limit) break;
  }
  return nearest;
}

export function resolveExplainTarget(report: RenderableReport | null | undefined, query: unknown): ExplainEntry {
  report = expandCompactReport(report);
  const trimmed = String(query ?? '').trim();
  if (!trimmed) throw new Error('Expected a mutant ID, site ID, finding ID, or file:line[:col] location to explain.');
  const { findingEntries, mutantEntries } = collectExplainIndexes(report);

  // 1. Exact match on findingId (resolves directly to the diagnostic, even when multiple mutants share a site).
  const exactFinding = findingEntries.filter(entry => entry.ids.includes(trimmed));
  if (exactFinding.length === 1) return exactFinding[0];
  if (exactFinding.length > 1) {
    const preview = exactFinding.slice(0, 5).map(describeCandidateEntry).join(', ');
    throw new Error(`Ambiguous ID "${printable(trimmed)}" matched ${exactFinding.length} findings: ${preview}.`);
  }

  // 2. Exact match on mutant.id (takes precedence over mutant.site so boundary id === site.id never collides with derived threshold mutants).
  const exactMutantId = mutantEntries.filter(entry => entry.mutantId === trimmed);
  if (exactMutantId.length === 1) return exactMutantId[0];
  if (exactMutantId.length > 1) {
    const preview = exactMutantId.slice(0, 5).map(describeCandidateEntry).join(', ');
    throw new Error(`Ambiguous ID "${printable(trimmed)}" matched ${exactMutantId.length} mutants: ${preview}.`);
  }

  // 3. Exact match on mutant.site.
  const exactMutantSite = mutantEntries.filter(entry => entry.siteId === trimmed);
  if (exactMutantSite.length === 1) return exactMutantSite[0];
  if (exactMutantSite.length > 1) {
    const preview = exactMutantSite.slice(0, 5).map(describeCandidateEntry).join(', ');
    throw new Error(`Ambiguous ID "${printable(trimmed)}" matched ${exactMutantSite.length} mutants: ${preview}.`);
  }

  // 4. Unique prefix match across findingIds and mutant ids. A finding also answers to its hash without `tmt-`.
  const prefixMatches = [
    ...findingEntries.filter(entry => entry.ids.some(id => id.startsWith(trimmed) || id.startsWith(`tmt-${trimmed}`))),
    ...mutantEntries.filter(entry => entry.ids.some(id => id.startsWith(trimmed))),
  ];
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    const preview = prefixMatches.slice(0, 5).map(describeCandidateEntry).join(', ');
    const more = prefixMatches.length > 5 ? `, +${prefixMatches.length - 5} more` : '';
    const advice = prefixMatches.some(entry => entry.diagnostics.some(d => d.findingId?.startsWith('tmt-')))
      ? 'Pass a longer prefix or a finding ID (tmt-...).'
      : 'Pass a longer prefix.';
    throw new Error(`Ambiguous prefix "${printable(trimmed)}" matched ${prefixMatches.length} entries: ${preview}${more}. ${advice}`);
  }
  // 5. Location lookup (`file:line` or `file:line:col`), with `/` boundary suffix fallback and nearby line guidance.
  const locQuery = parseLocationQuery(trimmed);
  if (locQuery) {
    const locMutants = mutantEntries.filter(entry => entryMatchesLocation(entry, locQuery, false));
    const locFindings = findingEntries.filter(entry => entryMatchesLocation(entry, locQuery, false));
    const pool = locMutants.length ? locMutants : locFindings;
    if (pool.length === 1) return pool[0];
    if (pool.length > 1) {
      const preview = pool.slice(0, 8).map(describeCandidateEntry).join(', ');
      const more = pool.length > 8 ? `, +${pool.length - 8} more` : '';
      throw new Error(`Multiple entries at ${printable(trimmed)}: ${preview}${more}. Pass a specific finding ID or mutant ID.`);
    }

    const hasExactFile = mutantEntries.some(e => entryFile(e) === locQuery.file) ||
      findingEntries.some(e => entryFile(e) === locQuery.file);
    if (!hasExactFile) {
      const suffixMutants = mutantEntries.filter(entry => entryMatchesLocation(entry, locQuery, true));
      const suffixFindings = findingEntries.filter(entry => entryMatchesLocation(entry, locQuery, true));
      const suffixPool = suffixMutants.length ? suffixMutants : suffixFindings;
      if (suffixPool.length === 1) return suffixPool[0];
      if (suffixPool.length > 1) {
        const preview = suffixPool.slice(0, 8).map(describeCandidateEntry).join(', ');
        const more = suffixPool.length > 8 ? `, +${suffixPool.length - 8} more` : '';
        throw new Error(`Multiple entries matched ${printable(trimmed)}: ${preview}${more}. Pass a full path, finding ID, or mutant ID.`);
      }
    }

    const allEntries = [...mutantEntries, ...findingEntries];
    const nearest = findNearestEntries(allEntries, locQuery, 3);
    if (nearest.length) {
      const preview = nearest.map(describeCandidateEntry).join(', ');
      throw new Error(`No mutant or finding matched "${printable(trimmed)}". Nearest entries: ${preview}.`);
    }
  }
  if (trimmed.startsWith('tmt-') && trimmed.length > 4 && mutantEntries.some(entry => entry.mutantId?.startsWith(trimmed.slice(4)))) {
    throw new Error(`No finding matched "${printable(trimmed)}". Did you mean mutant ID "${printable(trimmed.slice(4))}" (without the "tmt-" prefix)?`);
  }

  throw new Error(`No mutant or finding matched "${printable(trimmed)}".`);
}

function formatTestLabel(test: ReportedTest | null | undefined): string {
  if (typeof test === 'string') return printable(test);
  if (test?.file && test?.name) return `${printable(test.file)} > ${printable(test.name)}`;
  return printable(test?.name ?? test?.file ?? '');
}

export function renderExplain(report: RenderableReport | null | undefined, query: unknown): string {
  const target = resolveExplainTarget(report, query);
  const { mutant, diagnostics } = target;
  const primaryDiag = diagnostics[0]?.diag ?? null;
  const primaryFindingId = diagnostics[0]?.findingId ?? null;
  const loc = mutant?.location ?? primaryDiag?.location;
  const rule = mutant?.rule ?? mutant?.mutatorName ?? primaryDiag?.rule ?? 'unknown';

  const lines = [];
  if (mutant?.id) lines.push(`Mutant: ${printable(mutant.id)}`);
  if (primaryFindingId) lines.push(`Finding ID: ${printable(primaryFindingId)}`);
  lines.push(`Location: ${locationLabel(loc)}`);
  lines.push(`Rule: ${printable(rule)}`);
  if (mutant?.status) {
    const extras = [];
    if (mutant.evidence) extras.push(`evidence: ${printable(mutant.evidence)}`);
    if (mutant.statusReason) extras.push(singleLine(mutant.statusReason));
    if (mutant.coveredBy?.rule) {
      const ref = mutant.coveredBy.findingId ?? mutant.coveredBy.site;
      extras.push(`covered by ${printable(mutant.coveredBy.rule)}${ref ? ` (${printable(ref)})` : ''}`);
    }
    lines.push(`Status: ${printable(mutant.status)}${extras.length ? ` (${extras.join('; ')})` : ''}`);
  }
  if (mutant?.original !== undefined && mutant?.replacement !== undefined) {
    lines.push(`Edit: ${singleLine(mutant.original)} -> ${singleLine(mutant.replacement)}`);
  } else if (primaryDiag?.expression && primaryDiag?.replacement) {
    lines.push(`Edit: ${singleLine(primaryDiag.expression)} -> ${singleLine(primaryDiag.replacement)}`);
  } else if (mutant?.replacement !== undefined) {
    lines.push(`Replacement: ${singleLine(mutant.replacement)}`);
  }

  for (const { diag } of diagnostics) {
    lines.push('');
    lines.push(`Gap: ${printable(diag.kind ?? 'GAP')}`);
    const compText = formatComparison(diag.comparison);
    if (compText) lines.push(`Comparison: ${compText}`);
    if (diag.witness?.operands) {
      const orig = diag.witness.original !== undefined ? `, original ${printable(diag.witness.original)}` : '';
      const mut = diag.witness.mutant !== undefined ? `, edited ${printable(diag.witness.mutant)}` : '';
      lines.push(`Witness operands: (${diag.witness.operands.map(printable).join(', ')})${orig}${mut}`);
    }
    if (Array.isArray(diag.observedInputs) && diag.observedInputs.length) {
      lines.push(`Observed inputs: ${diag.observedInputs.slice(0, 12).map(printable).join(', ')}${diag.observedInputs.length > 12 ? `, +${diag.observedInputs.length - 12} more` : ''}`);
    }
    if (Array.isArray(diag.feasibleThresholds) && diag.feasibleThresholds.length === 2) {
      lines.push(`Feasible thresholds: [${printable(diag.feasibleThresholds[0])}, ${printable(diag.feasibleThresholds[1])}]`);
    }
    if (diag.untestedInputs) lines.push(`Untested inputs: ${singleLine(diag.untestedInputs.text)}`);
    if (diag.example) {
      const exOps = Array.isArray(diag.example.operands) ? `(${diag.example.operands.map(printable).join(', ')})` : singleLine(JSON.stringify(diag.example));
      lines.push(`Observed example: ${exOps}`);
    }
    if (diag.returnValue?.status === 'changed') {
      lines.push(`Returned${diag.returnValue.function === undefined ? '' : ` by ${singleLine(diag.returnValue.function)}`}: ` +
        `${singleLine(diag.returnValue.edited)} instead of ${singleLine(diag.returnValue.original)}`);
    }
    if (diag.confidence) lines.push(`Confidence: ${printable(diag.confidence)}${diag.confidenceReason ? ` (${singleLine(diag.confidenceReason)})` : ''}`);
    if (diag.missing) lines.push(`Missing: ${singleLine(diag.missing)}`);
    if (diag.advice) lines.push(`Advice: ${singleLine(diag.advice)}`);
    if (diag.equivalenceReason || diag.equivalenceHint) {
      lines.push(`Equivalence hint: ${singleLine(diag.equivalenceReason ?? diag.equivalenceHint)}`);
    } else if (diag.note) {
      lines.push(`Note: ${singleLine(diag.note)}`);
    }
    if (Array.isArray(diag.tests) && diag.tests.length) {
      lines.push(diag.confidence === 'low' ? 'Evaluating tests:' : 'Differing tests:');
      for (const test of diag.tests.slice(0, 10)) {
        const name = formatTestLabel(test);
        const obs = (test as Exclude<ReportedTest, string>).operands ? ` (operands ${singleLine(JSON.stringify((test as Exclude<ReportedTest, string>).operands))})` : '';
        lines.push(`  - ${name}${obs}`);
      }
      if (diag.tests.length > 10) lines.push(`  - ... +${diag.tests.length - 10} more`);
    }
    if (diag.suggestedTest) lines.push(`Suggested test: ${singleLine(diag.suggestedTest)}`);
    else if (diag.exampleCall) lines.push(`Example call: ${singleLine(diag.exampleCall)}`);
  }

  const killingTests = Array.isArray(mutant?.killedBy) && mutant.killedBy.length
    ? mutant.killedBy
    : (mutant?.status === 'killed' && Array.isArray(mutant?.tests) && mutant.tests.length ? mutant.tests : []);
  if (killingTests.length) {
    lines.push('');
    lines.push('Killed by:');
    for (const test of killingTests.slice(0, 10)) {
      lines.push(`  - ${formatTestLabel(test)}`);
    }
    if (killingTests.length > 10) lines.push(`  - ... +${killingTests.length - 10} more`);
  } else if (Array.isArray(mutant?.reachedTests) && mutant.reachedTests.length) {
    lines.push('');
    lines.push('Reached by:');
    for (const test of mutant.reachedTests.slice(0, 10)) {
      lines.push(`  - ${formatTestLabel(test)}`);
    }
    if (mutant.reachedTests.length > 10) lines.push(`  - ... +${mutant.reachedTests.length - 10} more`);
  } else if (typeof primaryDiag?.reachedBy === 'number' && primaryDiag.reachedBy > 0) {
    lines.push('');
    lines.push(`Reached by: ${primaryDiag.reachedBy} test${primaryDiag.reachedBy === 1 ? '' : 's'}`);
  } else if (Array.isArray(primaryDiag?.reachedBy) && primaryDiag.reachedBy.length) {
    lines.push('');
    lines.push('Reached by:');
    for (const test of primaryDiag.reachedBy.slice(0, 10)) {
      lines.push(`  - ${formatTestLabel(test)}`);
    }
    if (primaryDiag.reachedBy.length > 10) lines.push(`  - ... +${primaryDiag.reachedBy.length - 10} more`);
  }

  lines.push('');
  lines.push(`Ignore selector: ${defaultIgnoreSelector(mutant, primaryDiag)}`);
  return lines.join('\n');
}

function formatSuggestedForRunner(diag: ReportedGap, runner: string): string | null {
  if (runner === 'node') {
    if (diag.witness?.call && diag.witness?.original !== undefined) {
      const expected = Object.is(diag.witness.original, -0) ? '-0' : JSON.stringify(diag.witness.original);
      return `assert.equal(${singleLine(diag.witness.call)}, ${expected})`;
    }
    if (typeof diag.suggestedTest === 'string') {
      const match = /^expect\((.+)\)\.toBe\((.+)\)$/.exec(singleLine(diag.suggestedTest));
      if (match) return `assert.equal(${match[1]}, ${match[2]})`;
    }
  }
  return diag.suggestedTest ? singleLine(diag.suggestedTest) : null;
}

function sourceTestLabel(diag: ReportedGap): string | null {
  if (diag.strengthens?.file && diag.strengthens?.test) {
    return `${printable(diag.strengthens.file)} > ${singleLine(diag.strengthens.test)}`;
  }
  if (diag.seed?.file && diag.seed?.test) {
    return `${printable(diag.seed.file)} > ${singleLine(diag.seed.test)}`;
  }
  const firstTest = diag.tests?.[0] ?? diag.reachedTests?.[0];
  if (firstTest) {
    if (typeof firstTest === 'string') return singleLine(firstTest);
    if (firstTest.file && firstTest.name) return `${printable(firstTest.file)} > ${singleLine(firstTest.name)}`;
    if (firstTest.name) return singleLine(firstTest.name);
  }
  return null;
}

function todoTitleForGap(diag: ReportedGap, runner = 'vitest'): string {
  const line = diag.location?.line !== undefined ? `L${diag.location.line}` : 'L?';
  const kind = singleLine(diag.kind ?? 'TEST GAP');
  const rule = singleLine(shortRuleName(diag.rule ?? diag.mutations?.[0]?.rule ?? 'mutation'));
  const idTag = diag.findingId ? ` [${singleLine(diag.findingId)}]` : '';
  const compText = formatComparison(diag.comparison);
  const witnessOps = Array.isArray(diag.witness?.operands)
    ? ` with (${diag.witness.operands.map(printable).join(', ')})`
    : '';
  const suggested = formatSuggestedForRunner(diag, runner);
  const detail = suggested
    ? `add ${suggested}`
    : diag.exampleCall
      ? `test ${singleLine(diag.exampleCall)}`
      : diag.missing
        ? singleLine(diag.missing)
        : compText
          ? `cover ${compText}${witnessOps}`
          : diag.expression
            ? `cover ${singleLine(diag.expression)}`
            : diag.advice
              ? singleLine(diag.advice)
              : 'cover surviving edit';
  const raw = `${line} [${kind} ${rule}]${idTag}: ${detail}`;
  return raw.length > 180 ? raw.slice(0, 177) + '...' : raw;
}

function commonJsTodo(output: string, project: string): boolean {
  if (output.endsWith('.cjs')) return true;
  if (!output.endsWith('.js')) return false;
  let dir = output ? dirname(resolve(project, output)) : resolve(project);
  while (true) {
    const manifest = resolve(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        const text = readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(text);
        return !(parsed && typeof parsed === 'object' && parsed.type === 'module');
      } catch {
        return true;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
}

export function renderTodos(report: RenderableReport | null | undefined, output = '', project = process.cwd()): string {
  const diagnostics = annotateFindingIds((Array.isArray(report?.diagnostics) ? report!.diagnostics : []) as AnnotatableGaps) as ReportedGap[];
  const runner: string = report?.runner ?? 'vitest';
  const lines = ['// Generated by targeted-mutation --emit-todos'];
  if (!diagnostics.length) {
    lines.push('// No test gaps reported.');
    return lines.join('\n') + '\n';
  }

  const byFile = new Map<string, Array<{ title: string; sourceTest: string | null }>>();
  const seen = new Set<string>();
  for (const diag of diagnostics) {
    const file = String(diag.location?.file ?? 'unknown');
    const title = todoTitleForGap(diag, runner);
    const dedupeKey = `${file}\0${title}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file)!.push({ title, sourceTest: sourceTestLabel(diag) });
  }

  if (runner === 'e2e') {
    lines.push('// e2e: add deterministic checks to the corresponding .e2e test files.');
    for (const [file, items] of byFile) {
      for (const { title } of items) lines.push(`// TODO ${printable(file)}: ${printable(title)}`);
    }
  } else if (runner === 'playwright') {
    lines.push("import { test } from '@playwright/test';");
    lines.push('');
    for (const [file, items] of byFile) {
      lines.push(`test.describe(${JSON.stringify(printable(file))}, () => {`);
      for (const { title, sourceTest } of items) {
        if (sourceTest) lines.push(`  // source test: ${sourceTest}`);
        lines.push(`  test.fixme(${JSON.stringify(title)}, async () => {});`);
      }
      lines.push('});');
      lines.push('');
    }
  } else {
    const importFrom = runner === 'node' ? 'node:test' : 'vitest';
    if (runner === 'node' && commonJsTodo(output, project)) {
      lines.push("const test = require('node:test');", 'const { describe, it } = test;', "// Use: const assert = require('node:assert/strict');");
    } else {
      lines.push(`import { describe, it } from ${JSON.stringify(importFrom)};`);
      if (runner === 'node') lines.push('// Use: import assert from "node:assert/strict";');
    }
    lines.push('');
    for (const [file, items] of byFile) {
      lines.push(`describe(${JSON.stringify(printable(file))}, () => {`);
      for (const { title, sourceTest } of items) {
        if (sourceTest) lines.push(`  // source test: ${sourceTest}`);
        lines.push(`  it.todo(${JSON.stringify(title)});`);
      }
      lines.push('});');
      lines.push('');
    }
  }
  return lines.join('\n');
}
