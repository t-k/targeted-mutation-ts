import { annotateFindingIds } from './baseline.mjs';

const printable = value => String(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
const singleLine = value => printable(value).replace(/\s+/g, ' ').trim();

function shortRuleName(rule) {
  return String(rule ?? '').replace(/\/v\d+$/, '');
}

function formatComparison(comparison) {
  if (!comparison) return null;
  if (typeof comparison === 'string') return singleLine(comparison);
  if (typeof comparison === 'object' && comparison.expression) return singleLine(comparison.expression);
  return null;
}

function defaultIgnoreSelector(mutant, diagnostic) {
  if (diagnostic?.ignoreSelector) {
    const raw = singleLine(diagnostic.ignoreSelector);
    if (raw.startsWith('// tmt:ignore') || raw.startsWith('/* tmt:ignore')) return raw;
    return `// tmt:ignore[${raw}] <reason>`;
  }
  const rule = shortRuleName(diagnostic?.rule ?? mutant?.rule ?? mutant?.mutatorName);
  const col = diagnostic?.location?.column ?? mutant?.location?.column;
  if (rule && Number.isInteger(col) && col > 0) return `// tmt:ignore[${singleLine(rule)}@${col}] <reason>`;
  if (rule) return `// tmt:ignore[${singleLine(rule)}] <reason>`;
  return '// tmt:ignore <reason>';
}

function locationLabel(loc) {
  if (!loc?.file) return '<unknown>';
  if (loc.line !== undefined && loc.column !== undefined) return `${printable(loc.file)}:${loc.line}:${loc.column}`;
  if (loc.line !== undefined) return `${printable(loc.file)}:${loc.line}`;
  return printable(loc.file);
}

function findLinkedMutant(mutants, diag) {
  if (!diag?.site) return null;
  return mutants.find(m => m.id === diag.site || m.site === diag.site || m.sharedWith === diag.site) ?? null;
}

function collectExplainIndexes(report) {
  const mutants = Array.isArray(report?.mutants) ? report.mutants : [];
  const diagnostics = annotateFindingIds(Array.isArray(report?.diagnostics) ? report.diagnostics : []);

  const findingEntries = diagnostics.map(diag => ({
    kind: 'finding',
    primaryId: String(diag.findingId ?? ''),
    ids: diag.findingId ? [String(diag.findingId)] : [],
    mutant: findLinkedMutant(mutants, diag),
    diagnostics: [{ diag, findingId: diag.findingId }],
  }));

  const mutantEntries = mutants.map(mutant => {
    const linked = diagnostics
      .filter(diag =>
        (mutant.id && diag.site === mutant.id) ||
        (mutant.site && diag.site === mutant.site) ||
        (mutant.sharedWith && diag.site === mutant.sharedWith))
      .map(diag => ({ diag, findingId: diag.findingId }));
    const ids = new Set();
    if (mutant.id) ids.add(String(mutant.id));
    if (mutant.site) ids.add(String(mutant.site));
    return {
      kind: 'mutant',
      primaryId: String(mutant.id ?? mutant.site ?? ''),
      ids: [...ids],
      mutant,
      diagnostics: linked,
    };
  });

  return { findingEntries, mutantEntries };
}

export function resolveExplainTarget(report, query) {
  const trimmed = String(query ?? '').trim();
  if (!trimmed) throw new Error('Expected a mutant ID, site ID, or finding ID to explain.');
  const { findingEntries, mutantEntries } = collectExplainIndexes(report);

  // 1. Exact match on findingId (resolves directly to the diagnostic, even when multiple mutants share a site).
  const exactFinding = findingEntries.filter(entry => entry.ids.includes(trimmed));
  if (exactFinding.length === 1) return exactFinding[0];
  if (exactFinding.length > 1) {
    const preview = exactFinding.slice(0, 5).map(e => printable(e.primaryId)).join(', ');
    throw new Error(`Ambiguous ID "${printable(trimmed)}" matched ${exactFinding.length} findings: ${preview}.`);
  }

  // 2. Exact match on mutant id / site.
  const exactMutant = mutantEntries.filter(entry => entry.ids.includes(trimmed));
  if (exactMutant.length === 1) return exactMutant[0];
  if (exactMutant.length > 1) {
    const preview = exactMutant.slice(0, 5).map(e => printable(e.primaryId)).join(', ');
    throw new Error(`Ambiguous ID "${printable(trimmed)}" matched ${exactMutant.length} mutants: ${preview}.`);
  }

  // 3. Unique prefix match across findingIds and mutant ids.
  const prefixMatches = [
    ...findingEntries.filter(entry => entry.ids.some(id => id.startsWith(trimmed))),
    ...mutantEntries.filter(entry => entry.ids.some(id => id.startsWith(trimmed))),
  ];
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    const preview = prefixMatches.slice(0, 5).map(e => printable(e.primaryId)).join(', ');
    const more = prefixMatches.length > 5 ? `, +${prefixMatches.length - 5} more` : '';
    throw new Error(`Ambiguous prefix "${printable(trimmed)}" matched ${prefixMatches.length} entries: ${preview}${more}. Pass a longer prefix.`);
  }
  throw new Error(`No mutant or finding matched "${printable(trimmed)}".`);
}

function formatTestLabel(test) {
  if (typeof test === 'string') return printable(test);
  if (test?.file && test?.name) return `${printable(test.file)} > ${printable(test.name)}`;
  return printable(test?.name ?? test?.file ?? '');
}

export function renderExplain(report, query) {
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
      lines.push(`Witness operands: (${diag.witness.operands.map(printable).join(', ')})`);
    }
    if (diag.missing) lines.push(`Missing: ${singleLine(diag.missing)}`);
    if (diag.advice) lines.push(`Advice: ${singleLine(diag.advice)}`);
    if (diag.equivalenceHint) lines.push(`Equivalence hint: ${singleLine(diag.equivalenceHint)}`);
    if (Array.isArray(diag.tests) && diag.tests.length) {
      lines.push('Differing tests:');
      for (const test of diag.tests.slice(0, 10)) {
        const name = formatTestLabel(test);
        const obs = test.operands ? ` (operands ${singleLine(JSON.stringify(test.operands))})` : '';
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
  }

  lines.push('');
  lines.push(`Ignore selector: ${defaultIgnoreSelector(mutant, primaryDiag)}`);
  return lines.join('\n');
}

function todoTitleForGap(diag) {
  const line = diag.location?.line !== undefined ? `L${diag.location.line}` : 'L?';
  const kind = singleLine(diag.kind ?? 'TEST GAP');
  const rule = singleLine(shortRuleName(diag.rule ?? diag.mutations?.[0]?.rule ?? 'mutation'));
  const compText = formatComparison(diag.comparison);
  const witnessOps = Array.isArray(diag.witness?.operands)
    ? ` with (${diag.witness.operands.map(printable).join(', ')})`
    : '';
  const detail = diag.suggestedTest
    ? `add ${singleLine(diag.suggestedTest)}`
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
  const raw = `${line} [${kind} ${rule}]: ${detail}`;
  return raw.length > 160 ? raw.slice(0, 157) + '...' : raw;
}

export function renderTodos(report) {
  const diagnostics = Array.isArray(report?.diagnostics) ? report.diagnostics : [];
  const runner = report?.runner ?? 'vitest';
  const lines = ['// Generated by targeted-mutation --emit-todos'];
  if (!diagnostics.length) {
    lines.push('// No test gaps reported.');
    return lines.join('\n') + '\n';
  }

  const byFile = new Map();
  const seen = new Set();
  for (const diag of diagnostics) {
    const file = String(diag.location?.file ?? 'unknown');
    const title = todoTitleForGap(diag);
    const dedupeKey = `${file}\0${title}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(title);
  }

  if (runner === 'playwright') {
    lines.push("import { test } from '@playwright/test';");
    lines.push('');
    for (const [file, titles] of byFile) {
      lines.push(`test.describe(${JSON.stringify(printable(file))}, () => {`);
      for (const title of titles) {
        lines.push(`  test.fixme(${JSON.stringify(title)}, async () => {});`);
      }
      lines.push('});');
      lines.push('');
    }
  } else {
    const importFrom = runner === 'node' ? 'node:test' : 'vitest';
    lines.push(`import { describe, it } from ${JSON.stringify(importFrom)};`);
    lines.push('');
    for (const [file, titles] of byFile) {
      lines.push(`describe(${JSON.stringify(printable(file))}, () => {`);
      for (const title of titles) {
        lines.push(`  it.todo(${JSON.stringify(title)});`);
      }
      lines.push('});');
      lines.push('');
    }
  }
  return lines.join('\n');
}
