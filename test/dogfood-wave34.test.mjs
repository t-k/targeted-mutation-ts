import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findingId, loadKilledMutantsFromReports } from '../src/baseline.mjs';
import { renderText } from '../src/cli-output.mjs';
import { renderExplain, renderTodos } from '../src/explain.mjs';
import { listCandidates } from '../src/shard.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = resolve(ROOT, 'bin/tmt.mjs');
const PICT_PATH = resolve(ROOT, 'verification/pict/dogfood-wave34.tsv');

function loadPictRows(path) {
  const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/);
  const headers = lines[0].split('\t');
  return lines.slice(1).map(line => {
    const cols = line.split('\t');
    const row = {};
    headers.forEach((h, i) => { row[h] = cols[i]; });
    return row;
  });
}

function buildPictFixture({ GapKind, HasEquivHint, Runner }) {
  const mutantId = 'src/pricing.ts:12:18:rounding-swap/v1:ceil';
  const baseLoc = { file: 'src/pricing.ts', line: 12, column: 18, start: 120, end: 135 };
  const hasEquiv = HasEquivHint === 'yes';

  let mutant;
  let diagnostics = [];
  if (GapKind === 'killed_only') {
    mutant = {
      id: mutantId,
      site: mutantId,
      rule: 'rounding-swap/v1',
      location: baseLoc,
      original: 'Math.round(n / 2)',
      replacement: 'Math.ceil(n / 2)',
      status: 'killed',
      evidence: 'reexecuted',
      killedBy: [{ file: 'test/pricing.test.ts', name: 'rounds half' }],
    };
  } else if (GapKind === 'input_comparison') {
    mutant = {
      id: mutantId,
      site: mutantId,
      rule: 'comparison-boundary/v1',
      location: baseLoc,
      original: '>=',
      replacement: '>',
      status: 'survived',
      evidence: 'reexecuted',
      reachedTests: [{ file: 'test/pricing.test.ts', name: 'checks threshold' }],
    };
    diagnostics = [{
      kind: 'INPUT GAP',
      site: mutantId,
      rule: 'comparison-boundary/v1',
      location: baseLoc,
      comparison: 'age >= 18 -> age > 18',
      missing: 'operands (18, 18)',
      suggestedTest: 'expect(isAdult(18)).toBe(true)',
      ...(hasEquiv ? { equivalenceHint: 'likely-equivalent: integer clamp', ignoreSelector: '// tmt:ignore[comparison-boundary@18] <reason>' } : {}),
    }];
  } else if (GapKind === 'assertion_targeted') {
    mutant = {
      id: mutantId,
      site: mutantId,
      rule: 'rounding-swap/v1',
      location: baseLoc,
      original: 'Math.round(n / 2)',
      replacement: 'Math.ceil(n / 2)',
      status: 'survived',
      evidence: 'reexecuted',
    };
    diagnostics = [{
      kind: 'ASSERTION GAP',
      site: mutantId,
      rule: 'rounding-swap/v1',
      location: baseLoc,
      expression: 'Math.round(n / 2)',
      replacement: 'Math.ceil(n / 2)',
      advice: 'add an assertion on the rounded half',
      tests: [{ file: 'test/pricing.test.ts', name: 'computes half', operands: [1.5] }],
      ...(hasEquiv ? { equivalenceHint: 'likely-equivalent: non-negative half', ignoreSelector: '// tmt:ignore[rounding-swap:Math.ceil] <reason>' } : {}),
    }];
  } else {
    mutant = {
      id: mutantId,
      site: mutantId,
      rule: 'change-undone/v1',
      location: baseLoc,
      original: 'if (!valid) return;',
      replacement: '',
      status: 'survived',
      evidence: 'reexecuted',
    };
    diagnostics = [{
      kind: 'UNTESTED CHANGE',
      site: mutantId,
      rule: 'change-undone/v1',
      location: baseLoc,
      expression: 'if (!valid) return;',
      advice: 'add a test that fails without the change',
      ...(hasEquiv ? { equivalenceHint: 'likely-equivalent: defensive guard' } : {}),
    }];
  }

  const computedFindingId = diagnostics.length ? findingId(diagnostics[0], new Map()) : null;
  if (diagnostics.length) diagnostics[0].findingId = computedFindingId;

  return {
    report: {
      schemaVersion: 1,
      runner: Runner,
      evaluation: 'evaluated',
      mutants: [mutant],
      diagnostics,
    },
    mutantId,
    findingId: computedFindingId,
  };
}

test('PICT matrix: explain & emit-todos across all 15 combinations', () => {
  const rows = loadPictRows(PICT_PATH);
  assert.equal(rows.length, 15);
  for (const row of rows) {
    const { report, mutantId, findingId: fId } = buildPictFixture(row);

    // 1. Verify renderTodos for every runner & gap kind.
    const todos = renderTodos(report);
    if (row.GapKind === 'killed_only') {
      assert.match(todos, /No test gaps reported/);
    } else if (row.Runner === 'playwright') {
      assert.match(todos, /@playwright\/test/);
      assert.match(todos, /test\.describe\("src\/pricing\.ts"/);
      assert.match(todos, /test\.fixme\(/);
    } else if (row.Runner === 'node') {
      assert.match(todos, /node:test/);
      assert.match(todos, /describe\("src\/pricing\.ts"/);
      assert.match(todos, /it\.todo\(/);
    } else {
      assert.match(todos, /from "vitest"/);
      assert.match(todos, /describe\("src\/pricing\.ts"/);
      assert.match(todos, /it\.todo\(/);
    }

    // 2. Verify renderExplain for the lookup mode.
    if (row.LookupBy === 'missing_id') {
      assert.throws(() => renderExplain(report, 'nonexistent-id-999'), /No mutant or finding matched/);
      continue;
    }
    const query = row.LookupBy === 'full_id'
      ? mutantId
      : row.LookupBy === 'prefix_id'
        ? mutantId.slice(0, 14)
        : fId ?? mutantId;
    const out = renderExplain(report, query);
    assert.match(out, /Mutant: src\/pricing\.ts:12:18/);
    assert.match(out, /Location: src\/pricing\.ts:12:18/);
    assert.match(out, /Ignore selector: \/\/ tmt:ignore/);
    if (row.GapKind === 'killed_only') {
      assert.match(out, /Killed by:/);
    } else {
      assert.match(out, /Gap: /);
      if (row.HasEquivHint === 'yes') {
        assert.match(out, /Equivalence hint:/);
      }
    }
  }
});

test('explain rejects ambiguous prefix and works via CLI --from and stdin', () => {
  const report = {
    schemaVersion: 1,
    runner: 'vitest',
    evaluation: 'evaluated',
    mutants: [
      { id: 'src/a.ts:1:1:rule-a', site: 'src/a.ts:1:1:rule-a', rule: 'arithmetic-swap/v1', location: { file: 'src/a.ts', line: 1, column: 1 }, status: 'survived', original: 'a + b', replacement: 'a - b' },
      { id: 'src/a.ts:2:1:rule-b', site: 'src/a.ts:2:1:rule-b', rule: 'arithmetic-swap/v1', location: { file: 'src/a.ts', line: 2, column: 1 }, status: 'survived', original: 'c * d', replacement: 'c / d' },
    ],
    diagnostics: [],
  };
  assert.throws(() => renderExplain(report, 'src/a.ts:'), /Ambiguous prefix/);

  const dir = mkdtempSync(join(tmpdir(), 'tmt-w4-explain-'));
  try {
    const reportPath = join(dir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(report), 'utf8');

    const viaFrom = execFileSync(process.execPath, [BIN, 'explain', 'src/a.ts:1:1', '--from', reportPath], { encoding: 'utf8' });
    assert.match(viaFrom, /Mutant: src\/a\.ts:1:1:rule-a/);
    assert.match(viaFrom, /\/\/ tmt:ignore\[arithmetic-swap@1\]/);

    const viaStdin = execFileSync(process.execPath, [BIN, 'explain', 'src/a.ts:2:1'], {
      encoding: 'utf8',
      input: JSON.stringify(report),
    });
    assert.match(viaStdin, /Mutant: src\/a\.ts:2:1:rule-b/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --emit-todos writes scaffold and rejects unsafe output targets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-w4-todos-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tmp-todos', type: 'module' }));
    writeFileSync(join(dir, 'src.mjs'), 'export const ok = (x) => x >= 10;\n');
    writeFileSync(join(dir, 'src.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { ok } from './src.mjs'; test('hi', () => { assert.equal(ok(20), true); });\n");

    const outTodos = join(dir, 'tmt-todos.test.mjs');
    execFileSync(process.execPath, [
      BIN, 'analyze', dir, 'src.mjs', '--runner', 'node', '--test', 'src.test.mjs', '--emit-todos', outTodos,
    ], { encoding: 'utf8' });
    const content = readFileSync(outTodos, 'utf8');
    assert.match(content, /Generated by targeted-mutation --emit-todos/);
    assert.match(content, /import \{ describe, it \} from "node:test"/);

    // Must refuse overwriting an analyzed source file.
    assert.throws(() => execFileSync(process.execPath, [
      BIN, 'analyze', dir, 'src.mjs', '--runner', 'node', '--test', 'src.test.mjs', '--emit-todos', join(dir, 'src.mjs'),
    ], { encoding: 'utf8', stdio: 'pipe' }), /Refusing to overwrite analyzed source file/);

    // Must refuse combining --emit-todos with --list.
    assert.throws(() => execFileSync(process.execPath, [
      BIN, 'analyze', dir, 'src.mjs', '--list', '--emit-todos', outTodos,
    ], { encoding: 'utf8', stdio: 'pipe' }), /--emit-todos cannot be combined with --list/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listCandidates with skipKilledMap preserves shard order and annotates priorKilled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-w3-list-'));
  try {
    const src = 'export const calc = (a: number, b: number) => a >= 10 ? a + b : a - b;\n';
    writeFileSync(join(dir, 'calc.ts'), src, 'utf8');

    const baseList = listCandidates(dir, ['calc.ts'], { mutators: 'targeted' });
    assert.ok(baseList.mutants.length >= 2);
    const first = baseList.mutants[0];

    const priorReportPath = join(dir, 'prior.json');
    writeFileSync(priorReportPath, JSON.stringify({
      schemaVersion: 1,
      mutants: [{ ...first, status: 'killed' }],
    }), 'utf8');
    const skipKilledMap = loadKilledMutantsFromReports([priorReportPath], { root: dir });

    const withPrior = listCandidates(dir, ['calc.ts'], { mutators: 'targeted', skipKilledMap });
    // Order and total count must match exactly so sharding stays deterministic.
    assert.deepEqual(withPrior.mutants.map(m => m.id), baseList.mutants.map(m => m.id));
    assert.equal(withPrior.mutants[0].priorKilled, true);
    assert.equal(withPrior.mutants[1].priorKilled, undefined);

    const rendered = renderText(withPrior);
    assert.match(rendered, /\(prior report\)/);
    assert.match(rendered, /Prior report: 1 already killed \(skipped\), \d+ remaining candidate\(s\) to evaluate\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
