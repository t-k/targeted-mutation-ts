import { spawnSync } from 'node:child_process';
import { annotateFindingIds } from './baseline.mjs';
import type { RenderableReport, ReportedGap, ReportedMutant } from './cli-output.mjs';

type AnnotatableGaps = Parameters<typeof annotateFindingIds>[0];

interface SarifResult {
  ruleId: string;
  level: string;
  message: { text: string };
  partialFingerprints: { tmtFindingId?: string };
  properties: Record<string, unknown>;
  locations?: Array<{
    physicalLocation: {
      artifactLocation: { uri: string; uriBaseId: string };
      region: { startLine: number; startColumn?: number };
    };
  }>;
}

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const SARIF_VERSION = '2.1.0';
// GitHub code scanning resolves a relative `uri` against the repository root, so results carry the path from there.
const SRCROOT = '%SRCROOT%';

const RULES = [
  {
    id: 'input-gap',
    name: 'InputGap',
    shortDescription: { text: 'Missing test input distinguishing a targeted mutation' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'assertion-gap',
    name: 'AssertionGap',
    shortDescription: { text: 'Tests execute changed behavior without asserting on it' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'untested-change',
    name: 'UntestedChange',
    shortDescription: { text: 'Test suite still passes when a recent change is reverted' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'weakened-test',
    name: 'WeakenedTest',
    shortDescription: { text: 'A recent test change allowed a previously caught mutation to survive' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'witness-gap',
    name: 'WitnessGap',
    shortDescription: { text: 'Confirmed distinguishing witness reveals a test gap' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'survived-mutation',
    name: 'SurvivedMutation',
    shortDescription: { text: 'Test suite passed with this mutation applied (cause not classified)' },
    defaultConfiguration: { level: 'warning' },
  },
];

function toArtifactUri(file: unknown): string | null {
  const raw = String(file ?? '');
  if (!raw || raw.includes('\0')) return null;
  // Reject absolute POSIX paths, UNC paths, Windows drive-letter paths, and Windows root-relative paths (`\foo`).
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(raw)) return null;
  const normalized = raw.replaceAll('\\', '/');
  if (normalized.startsWith('/')) return null;
  const rawSegments = normalized.split('/');
  const resolved: string[] = [];
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!resolved.length) return null;
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  if (!resolved.length) return null;
  return resolved.map(segment => encodeURIComponent(segment)).join('/');
}

// The path of the project root inside its Git repository (`packages/app/`), or '' at the top or outside Git.
export function sarifUriPrefix(root: string): string {
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--show-prefix'], { encoding: 'utf8', timeout: 10_000 });
  // Only the line break is dropped: a directory name may end in a space.
  return result.status === 0 ? result.stdout.replace(/\r?\n$/, '') : '';
}

// Git writes the prefix with `/` separators and without `.` or `..` segments.
function prefixedUri(prefix: string, uri: string): string {
  return [...prefix.split('/').filter(Boolean).map(segment => encodeURIComponent(segment)), uri].join('/');
}

function isConfirmedWitness(diagnostic: ReportedGap | null | undefined): boolean {
  const v = diagnostic?.verification;
  if (!v || typeof v !== 'object') return false;
  return v.status === 'confirmed' || (v.baselineWithWitness === 'passed' && v.rewriteWithWitness === 'failed');
}

function ruleIdFor(diagnostic: ReportedGap): string {
  if (diagnostic.weakened) return 'weakened-test';
  switch (diagnostic.kind) {
    case 'INPUT GAP': return 'input-gap';
    case 'ASSERTION GAP': return 'assertion-gap';
    case 'UNTESTED CHANGE': return 'untested-change';
    default: return isConfirmedWitness(diagnostic) ? 'witness-gap' : 'survived-mutation';
  }
}

function formatWitnessSummary(diagnostic: ReportedGap): string {
  const w = diagnostic.witness;
  if (!w) return '';
  const lhs = diagnostic.comparison?.left;
  const target = w.input !== undefined
    ? (lhs ? `${lhs} = ${JSON.stringify(w.input)}` : JSON.stringify(w.input))
    : Array.isArray(w.operands)
      ? `[${w.operands.map(v => JSON.stringify(v)).join(', ')}]`
      : Array.isArray(w.arguments)
        ? `(${w.arguments.map(v => JSON.stringify(v)).join(', ')})`
        : w.expression ?? '';
  if (!target) return '';
  if (w.original !== undefined && w.mutant !== undefined) {
    return `${target} (original ${JSON.stringify(w.original)}, edited ${JSON.stringify(w.mutant)})`;
  }
  return target;
}

function messageFor(diagnostic: ReportedGap): string {
  const parts: string[] = [];
  const kind = diagnostic.kind ?? 'GAP';
  const ruleName = diagnostic.rule ?? diagnostic.mutations?.[0]?.rule;
  const rule = ruleName ? ` (${ruleName})` : '';
  if (diagnostic.expression !== undefined) {
    const edit = diagnostic.mutations?.[0]?.replacement;
    parts.push(`${kind}${rule}: \`${String(diagnostic.expression).trim()}\` passes every test as \`${String(edit ?? '').trim()}\`.`);
  } else if (diagnostic.comparison?.expression) {
    const expr = String(diagnostic.comparison.expression).trim();
    if (kind === 'INPUT GAP') {
      const witnessSummary = formatWitnessSummary(diagnostic);
      parts.push(witnessSummary
        ? `${kind}${rule}: \`${expr}\` never saw ${witnessSummary}.`
        : `${kind}${rule}: \`${expr}\`.`);
    } else if (kind === 'ASSERTION GAP') {
      const ex = diagnostic.example;
      const exText = ex?.operands
        ? `[${ex.operands.map(v => JSON.stringify(v)).join(', ')}] (original ${JSON.stringify(ex.original)}, edited ${JSON.stringify(ex.mutant)})`
        : '';
      const testNames = (diagnostic.tests ?? []).map(t => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
      const testText = testNames.length ? ` in ${testNames.slice(0, 2).join(', ')}` : '';
      parts.push(exText
        ? `${kind}${rule}: \`${expr}\` saw ${exText}${testText}, but no assertion failed.`
        : `${kind}${rule}: \`${expr}\`${testText}.`);
    } else {
      parts.push(`${kind}${rule}: \`${expr}\`.`);
    }
  } else if (diagnostic.kind === 'UNTESTED CHANGE') {
    parts.push(`UNTESTED CHANGE: tests pass with this change reverted to ${String(diagnostic.since ?? '').slice(0, 12)}.`);
  } else {
    const witnessSummary = formatWitnessSummary(diagnostic);
    parts.push(witnessSummary ? `${kind}${rule}: ${witnessSummary}.` : `${kind}${rule}.`);
  }
  if (diagnostic.untestedInputs) parts.push(`${diagnostic.untestedInputs.text[0].toUpperCase()}${diagnostic.untestedInputs.text.slice(1)}.`);
  if (diagnostic.missing) parts.push(`Add ${diagnostic.missing}.`);
  else if (diagnostic.advice) parts.push(diagnostic.advice);
  if (diagnostic.returnValue?.status === 'changed') {
    parts.push(`${diagnostic.returnValue.function ?? 'The callback'} returns a different value.`);
  }
  if (diagnostic.note) parts.push(`Note: ${diagnostic.note}.`);
  if (diagnostic.suggestedTest) parts.push(`Suggested test: ${diagnostic.suggestedTest}`);
  else if (diagnostic.exampleCall) parts.push(`Example call: ${diagnostic.exampleCall}`);
  if (diagnostic.weakened) {
    parts.push(`Weakened test: tests as they were at ${String(diagnostic.weakened.since).slice(0, 12)} caught this.`);
  }
  return parts.join(' ');
}

export function renderSarif(report: RenderableReport, { version = '0.0.0', uriPrefix = '' }: { version?: string; uriPrefix?: string } = {}) {
  const annotated = annotateFindingIds((report.diagnostics ?? []) as AnnotatableGaps) as ReportedGap[];
  const results = annotated.map(diagnostic => {
    const ruleId = ruleIdFor(diagnostic);
    const ruleName = diagnostic.rule ?? diagnostic.mutations?.[0]?.rule;
    const location = diagnostic.location ?? {};
    const result: SarifResult = {
      ruleId,
      level: ruleId === 'weakened-test' ? 'error' : 'warning',
      message: { text: messageFor(diagnostic) },
      partialFingerprints: {
        tmtFindingId: diagnostic.findingId,
      },
      properties: {
        kind: diagnostic.kind ?? 'GAP',
        ...(diagnostic.findingId ? { findingId: diagnostic.findingId } : {}),
        ...(ruleName ? { rule: ruleName } : {}),
        ...(diagnostic.comparison ? { comparison: diagnostic.comparison } : {}),
        ...(diagnostic.witness ? { witness: diagnostic.witness } : {}),
        ...(diagnostic.example ? { example: diagnostic.example } : {}),
        ...(diagnostic.missing ? { missing: diagnostic.missing } : {}),
        ...(diagnostic.advice ? { advice: diagnostic.advice } : {}),
        ...(diagnostic.exampleCall ? { exampleCall: diagnostic.exampleCall } : {}),
        ...(diagnostic.tests?.length ? { tests: diagnostic.tests } : {}),
        ...(diagnostic.mutations?.length ? { mutations: diagnostic.mutations } : {}),
        ...(diagnostic.feasibleThresholds ? { feasibleThresholds: diagnostic.feasibleThresholds } : {}),
        ...(diagnostic.untestedInputs ? { untestedInputs: diagnostic.untestedInputs } : {}),
        ...(diagnostic.feasibleMargins ? { feasibleMargins: diagnostic.feasibleMargins } : {}),
        ...(diagnostic.observedInputs ? { observedInputs: diagnostic.observedInputs } : {}),
        ...(diagnostic.ignoreSelector ? { ignoreSelector: diagnostic.ignoreSelector } : {}),
        ...(diagnostic.verification ? { verification: diagnostic.verification } : {}),
        ...(diagnostic.equivalenceHint ? { equivalenceHint: diagnostic.equivalenceHint } : {}),
        ...(diagnostic.note ? { note: diagnostic.note } : {}),
        ...(diagnostic.suggestedTest ? { suggestedTest: diagnostic.suggestedTest } : {}),
        ...(diagnostic.returnValue ? { returnValue: { status: diagnostic.returnValue.status, ...(diagnostic.returnValue.function ? { function: diagnostic.returnValue.function } : {}) } } : {}),
        ...(diagnostic.confidence ? { confidence: diagnostic.confidence, confidenceReason: diagnostic.confidenceReason } : {}),
        ...(diagnostic.weakened ? { weakened: diagnostic.weakened } : {}),
      },
    };
    const projectUri = location.file ? toArtifactUri(location.file) : null;
    const artifactUri = projectUri ? prefixedUri(uriPrefix, projectUri) : null;
    if (artifactUri) {
      const region: { startLine: number; startColumn?: number } = {
        startLine: Math.max(1, Number(location.line) || 1),
      };
      if (Number.isInteger(location.column) && location.column! >= 1) {
        region.startColumn = location.column;
      }
      result.locations = [{
        physicalLocation: {
          artifactLocation: { uri: artifactUri, uriBaseId: SRCROOT },
          region,
        },
      }];
    }
    return result;
  });

  const executionSuccessful = report.evaluation !== 'baseline_error' && report.evaluation !== 'incomplete' &&
    !(report.extraction ?? []).some(entry => entry.path === 'diagnostic');

  return {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [{
      tool: {
        driver: {
          name: 'targeted-mutation',
          version,
          informationUri: 'https://github.com/t-k/targeted-mutation-ts',
          rules: RULES,
        },
      },
      // No local absolute path is written: the consumer supplies the checkout it analyzes.
      originalUriBaseIds: {
        [SRCROOT]: {
          description: { text: 'The root of the Git repository that contains the project, or the project root outside Git.' },
        },
      },
      invocations: [{
        executionSuccessful,
      }],
      results,
      properties: {
        analysis: {
          runner: report.runner,
          mutators: report.mutators,
          evaluation: report.evaluation,
          ...(report.suppressed ? { suppressed: report.suppressed } : {}),
          ...(report.shard ? { shard: report.shard } : {}),
          ...(report.weakened ? { weakened: report.weakened } : {}),
        },
      },
    }],
  };
}

export function renderJsonl(report: RenderableReport): string {
  const lines = [];
  const { mutants = [] as ReportedMutant[], diagnostics = [] as ReportedGap[], ...summary } = report;
  lines.push(JSON.stringify({ event: 'summary', ...summary }));
  for (const mutant of mutants) {
    lines.push(JSON.stringify({ event: 'mutant', ...mutant }));
  }
  for (const diagnostic of annotateFindingIds(diagnostics as AnnotatableGaps)) {
    lines.push(JSON.stringify({ event: 'diagnostic', ...diagnostic }));
  }
  lines.push(JSON.stringify({
    event: 'complete',
    evaluation: report.evaluation,
    mutants: mutants.length,
    diagnostics: diagnostics.length,
  }));
  return lines.join('\n');
}
