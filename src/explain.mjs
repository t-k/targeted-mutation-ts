import { findingId as computeFindingId } from './baseline.mjs';

const printable = value => String(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
const singleLine = value => printable(value).replace(/\s+/g, ' ').trim();

function shortRuleName(rule) {
  return String(rule ?? '').replace(/\/v\d+$/, '');
}

function defaultIgnoreSelector(mutant, diagnostic) {
  if (diagnostic?.ignoreSelector) return diagnostic.ignoreSelector;
  const rule = shortRuleName(diagnostic?.rule ?? mutant?.rule ?? mutant?.mutatorName);
  const col = diagnostic?.location?.column ?? mutant?.location?.column;
  if (rule && Number.isInteger(col) && col > 0) return `// tmt:ignore[${rule}@${col}] <reason>`;
  if (rule) return `// tmt:ignore[${rule}] <reason>`;
  return '// tmt:ignore <reason>';
}

function locationLabel(loc) {
  if (!loc?.file) return '<unknown>';
  if (loc.line !== undefined && loc.column !== undefined) return `${printable(loc.file)}:${loc.line}:${loc.column}`;
  if (loc.line !== undefined) return `${printable(loc.file)}:${loc.line}`;
  return printable(loc.file);
}

function collectExplainEntries(report) {
  const mutants = Array.isArray(report?.mutants) ? report.mutants : [];
  const diagnostics = Array.isArray(report?.diagnostics) ? report.diagnostics : [];
  const seenFindingCounts = new Map();
  const diagEntries = diagnostics.map(diag => {
    const id = diag.findingId ?? computeFindingId(diag, seenFindingCounts);
    return { diag, findingId: id };
  });

  const entries = [];
  const matchedDiags = new Set();
  for (const mutant of mutants) {
    const linked = diagEntries.filter(entry =>
      (mutant.id && entry.diag.site === mutant.id) ||
      (mutant.site && entry.diag.site === mutant.site) ||
      (mutant.sharedWith && entry.diag.site === mutant.sharedWith));
    for (const entry of linked) matchedDiags.add(entry);
    const ids = new Set();
    if (mutant.id) ids.add(String(mutant.id));
    if (mutant.site) ids.add(String(mutant.site));
    for (const entry of linked) {
      if (entry.findingId) ids.add(String(entry.findingId));
    }
    entries.push({
      primaryId: String(mutant.id ?? mutant.site ?? linked[0]?.findingId ?? ''),
      ids: [...ids],
      mutant,
      diagnostics: linked,
    });
  }
  for (const entry of diagEntries) {
    if (matchedDiags.has(entry)) continue;
    const ids = [];
    if (entry.findingId) ids.push(String(entry.findingId));
    if (entry.diag.site && !ids.includes(String(entry.diag.site))) ids.push(String(entry.diag.site));
    entries.push({
      primaryId: String(entry.findingId ?? entry.diag.site ?? ''),
      ids,
      mutant: null,
      diagnostics: [entry],
    });
  }
  return entries;
}

export function resolveExplainTarget(report, query) {
  const trimmed = String(query ?? '').trim();
  if (!trimmed) throw new Error('Expected a mutant ID, site ID, or finding ID to explain.');
  const entries = collectExplainEntries(report);
  const exact = entries.filter(entry => entry.ids.includes(trimmed));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    const preview = exact.slice(0, 5).map(e => e.primaryId).join(', ');
    throw new Error(`Ambiguous ID "${printable(trimmed)}" matched ${exact.length} entries: ${preview}.`);
  }
  const prefix = entries.filter(entry => entry.ids.some(id => id.startsWith(trimmed)));
  if (prefix.length === 1) return prefix[0];
  if (prefix.length > 1) {
    const preview = prefix.slice(0, 5).map(e => e.primaryId).join(', ');
    const more = prefix.length > 5 ? `, +${prefix.length - 5} more` : '';
    throw new Error(`Ambiguous prefix "${printable(trimmed)}" matched ${prefix.length} entries: ${preview}${more}. Pass a longer prefix.`);
  }
  throw new Error(`No mutant or finding matched "${printable(trimmed)}".`);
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
    if (diag.comparison) lines.push(`Comparison: ${singleLine(diag.comparison)}`);
    if (diag.missing) lines.push(`Missing: ${singleLine(diag.missing)}`);
    if (diag.advice) lines.push(`Advice: ${singleLine(diag.advice)}`);
    if (diag.equivalenceHint) lines.push(`Equivalence hint: ${singleLine(diag.equivalenceHint)}`);
    if (Array.isArray(diag.tests) && diag.tests.length) {
      lines.push('Differing tests:');
      for (const test of diag.tests.slice(0, 10)) {
        const name = test.file && test.name ? `${printable(test.file)} > ${printable(test.name)}` : printable(test.name ?? test.file ?? test);
        const obs = test.operands ? ` (operands ${singleLine(JSON.stringify(test.operands))})` : '';
        lines.push(`  - ${name}${obs}`);
      }
      if (diag.tests.length > 10) lines.push(`  - ... +${diag.tests.length - 10} more`);
    }
    if (diag.suggestedTest) lines.push(`Suggested test: ${singleLine(diag.suggestedTest)}`);
    else if (diag.exampleCall) lines.push(`Example call: ${singleLine(diag.exampleCall)}`);
  }

  if (Array.isArray(mutant?.killedBy) && mutant.killedBy.length) {
    lines.push('');
    lines.push('Killed by:');
    for (const test of mutant.killedBy.slice(0, 10)) {
      const label = typeof test === 'string'
        ? printable(test)
        : test.file && test.name ? `${printable(test.file)} > ${printable(test.name)}` : printable(test.name ?? test.file ?? '');
      lines.push(`  - ${label}`);
    }
  } else if (Array.isArray(mutant?.reachedTests) && mutant.reachedTests.length) {
    lines.push('');
    lines.push('Reached by:');
    for (const test of mutant.reachedTests.slice(0, 10)) {
      const label = typeof test === 'string'
        ? printable(test)
        : test.file && test.name ? `${printable(test.file)} > ${printable(test.name)}` : printable(test.name ?? test.file ?? '');
      lines.push(`  - ${label}`);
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
  const rule = singleLine(shortRuleName(diag.rule ?? 'mutation'));
  const detail = diag.suggestedTest
    ? `add ${singleLine(diag.suggestedTest)}`
    : diag.exampleCall
      ? `test ${singleLine(diag.exampleCall)}`
      : diag.missing
        ? singleLine(diag.missing)
        : diag.comparison
          ? `cover ${singleLine(diag.comparison)}`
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
