import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { detectHttp1xxStatusBoundaryNote } from '../src/analysis.mjs';
import { isLikelyEquivalentDiagnostic, renderMarkdown, renderText } from '../src/cli-output.mjs';
import { renderExplain } from '../src/explain.mjs';
import { resolveAnalyzePositionals } from '../src/project-config.mjs';
import { renderSarif } from '../src/sarif.mjs';
import { settleInThread } from '../src/standard-plan.mjs';

const CLI = resolve('bin/tmt.mjs');

function runCli(args, cwd) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-cross-lang-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Cross-language dogfooding improvements', () => {
  describe('HTTP 1xx status boundary note (PICT 31-case matrix + rendering)', () => {
    const RULE_MAP = {
      boundary: 'comparison-boundary/v1',
      threshold: 'comparison-threshold/v1',
      margin: 'comparison-margin/v1',
      other: 'equality-always/v1',
    };
    const LHS_MAP = {
      res_status: 'res.status',
      resp_statusCode: 'resp.statusCode',
      statusCode_ident: 'statusCode',
      bare_status: 'status',
      non_http_count: 'count',
    };
    // Generated from docs.local/coverage-ledger/models/http1xx_boundary.pict with seed.tsv
    const PICT_CASES = [
      ['boundary', 200, 199, 'res_status', 'none'],
      ['threshold', 200, 199, 'resp_statusCode', 'none'],
      ['boundary', 200, 199, 'statusCode_ident', 'none'],
      ['boundary', 200, 199, 'bare_status', 'sibling_300'],
      ['boundary', 200, 199, 'bare_status', 'none'],
      ['boundary', 200, 199, 'non_http_count', 'none'],
      ['boundary', 300, 200, 'res_status', 'none'],
      ['margin', 200, 199, 'res_status', 'none'],
      ['threshold', 199, 200, 'bare_status', 'sibling_300'],
      ['margin', 0, 100, 'statusCode_ident', 'sibling_300'],
      ['other', 300, 198, 'non_http_count', 'sibling_300'],
      ['margin', 199, 99, 'resp_statusCode', 'sibling_300'],
      ['other', 0, 99, 'bare_status', 'none'],
      ['threshold', 300, 99, 'statusCode_ident', 'none'],
      ['other', 199, 100, 'bare_status', 'none'],
      ['boundary', 199, 198, 'statusCode_ident', 'none'],
      ['boundary', 0, 198, 'resp_statusCode', 'none'],
      ['threshold', 0, 99, 'non_http_count', 'sibling_300'],
      ['threshold', 300, 100, 'res_status', 'sibling_300'],
      ['other', 200, 200, 'statusCode_ident', 'none'],
      ['margin', 199, 100, 'non_http_count', 'sibling_300'],
      ['margin', 300, 199, 'bare_status', 'none'],
      ['boundary', 200, 100, 'resp_statusCode', 'none'],
      ['other', 0, 199, 'res_status', 'sibling_300'],
      ['boundary', 199, 99, 'res_status', 'none'],
      ['margin', 300, 200, 'resp_statusCode', 'none'],
      ['other', 200, 99, 'resp_statusCode', 'sibling_300'],
      ['other', 0, 200, 'non_http_count', 'none'],
      ['margin', 200, 198, 'bare_status', 'none'],
      ['threshold', 300, 198, 'res_status', 'sibling_300'],
      ['threshold', 199, 199, 'res_status', 'none'],
    ];

    it('matches HTTP 1xx status boundaries without false positives across all 31 PICT combinations', () => {
      for (const [ruleKey, rhsValue, witnessLhs, lhsKey, httpCtx] of PICT_CASES) {
        const rule = RULE_MAP[ruleKey];
        const lhsExpr = LHS_MAP[lhsKey];
        const sourceText = httpCtx === 'sibling_300'
          ? `export function ok(status: number) {\n  return ${lhsExpr} < ${rhsValue} || ${lhsExpr} >= 300;\n}\n`
          : `export function ok(status: number) {\n  return ${lhsExpr} < ${rhsValue};\n}\n`;
        const res = detectHttp1xxStatusBoundaryNote({
          rule,
          lhsExpr,
          rhsValue,
          witnessLhs,
          sourceText,
          location: { file: 'src/http.ts', line: 2, column: 20 },
        } as any);

        const expectMatch =
          ['boundary', 'threshold', 'margin'].includes(ruleKey as any) &&
          rhsValue === 200 &&
          (witnessLhs as number) >= 100 && (witnessLhs as number) < 200 &&
          (['res_status', 'resp_statusCode', 'statusCode_ident'].includes(lhsKey as any) ||
            (lhsKey === 'bare_status' && httpCtx === 'sibling_300'));

        if (expectMatch) {
          assert.ok(res, `Expected note for ${JSON.stringify([ruleKey, rhsValue, witnessLhs, lhsKey, httpCtx])}`);
          assert.match(res.note, /HTTP 1xx status/);
          assert.match(res.note, /RFC 9110/);
          assert.equal(res.ignoreSelector, `comparison-${ruleKey}@20`);
        } else {
          assert.equal(res, null, `Unexpected note for ${JSON.stringify([ruleKey, rhsValue, witnessLhs, lhsKey, httpCtx])}`);
        }
      }
    });

    it('renders note and ignoreSelector in text, markdown, explain, and SARIF without treating as likely-equivalent', () => {
      const gap = {
        kind: 'INPUT GAP',
        site: 's1',
        rule: 'comparison-boundary/v1',
        location: { file: 'src/http.ts', line: 3, column: 18 },
        comparison: { expression: 'res.status < 200', left: 'res.status', right: '200' },
        witness: { operands: [199, 200], original: true, mutant: false },
        note: 'HTTP 1xx status (199) is handled internally by standard HTTP clients (RFC 9110) and is typically unreachable in real HTTP tests',
        ignoreSelector: 'comparison-boundary@18',
        mutations: [{ rule: 'comparison-boundary/v1', edit: [20, 21], replacement: '<=' }],
      };
      assert.equal(isLikelyEquivalentDiagnostic(gap), false);

      const report = {
        schemaVersion: 1,
        runner: 'node',
        evaluation: 'evaluated',
        baseline: { status: 'passed', tests: 1 },
        mutants: [{ id: 's1', site: 's1', rule: 'comparison-boundary/v1', location: gap.location, operator: '<', replacement: '<=', status: 'survived' }],
        diagnostics: [gap],
      };

      const text = renderText(report);
      assert.match(text, /note: HTTP 1xx status \(199\).*RFC 9110/);
      assert.match(text, /to ignore: \/\/ tmt:ignore\[comparison-boundary@18\] <reason>/);

      const md = renderMarkdown(report);
      assert.match(md, /note: HTTP 1xx status \(199\).*RFC 9110/);
      assert.match(md, /to ignore: \/\/ tmt:ignore\[comparison-boundary@18\] <reason>/);

      const explained = renderExplain(report, 's1');
      assert.match(explained, /Note: HTTP 1xx status \(199\).*RFC 9110/);

      const sarif = renderSarif(report, { version: '0.11.2' });
      const sarifResult = sarif.runs[0].results[0];
      assert.match(sarifResult.message.text, /Note: HTTP 1xx status \(199\)/);
      assert.equal(sarifResult.properties.note, gap.note);
    });

    it('annotates real HTTP 1xx threshold INPUT GAP end-to-end with --runner node', () => {
      withTempDir(dir => {
        mkdirSync(join(dir, 'src'), { recursive: true });
        mkdirSync(join(dir, 'test'), { recursive: true });
        writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
        writeFileSync(join(dir, 'src', 'http.mjs'), [
          'export function isOk(res) {',
          '  if (res.status < 200 || res.status >= 300) return false;',
          '  return true;',
          '}',
          '',
        ].join('\n'));
        writeFileSync(join(dir, 'test', 'http.test.mjs'), [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { isOk } from '../src/http.mjs';",
          "test('accepts 200 and rejects 300', () => {",
          '  assert.equal(isOk({ status: 200 }), true);',
          '  assert.equal(isOk({ status: 299 }), true);',
          '  assert.equal(isOk({ status: 300 }), false);',
          '});',
          '',
        ].join('\n'));

        const res = runCli([
          'analyze', dir, 'src/http.mjs',
          '--runner', 'node',
          '--test', 'test/http.test.mjs',
          '--format', 'text',
        ], dir);
        assert.equal(res.status, 2, res.stderr);
        assert.match(res.stdout, /INPUT GAP src\/http\.mjs:2:/);
        assert.match(res.stdout, /note: HTTP 1xx status \(199\).*RFC 9110/);
        assert.match(res.stdout, /to ignore: \/\/ tmt:ignore\[comparison-threshold@\d+\] <reason>/);
      });
    });

    it('rejects non-HTTP job.status and bare status with unrelated 300 on an adjacent line', () => {
      const jobRes = detectHttp1xxStatusBoundaryNote({
        rule: 'comparison-boundary/v1',
        lhsExpr: 'job.status',
        rhsValue: 200,
        witnessLhs: 199,
        sourceText: 'export function check(job) {\n  return job.status < 200;\n}\n',
        location: { file: 'src/job.ts', line: 2, column: 21 },
      });
      assert.equal(jobRes, null);

      const adjacentLineRes = detectHttp1xxStatusBoundaryNote({
        rule: 'comparison-boundary/v1',
        lhsExpr: 'status',
        rhsValue: 200,
        witnessLhs: 199,
        sourceText: 'const retryMs = 300;\nexport function check(status) {\n  return status < 200;\n}\n',
        location: { file: 'src/job.ts', line: 3, column: 17 },
      });
      assert.equal(adjacentLineRes, null);

      const unrelatedSameLineRes = detectHttp1xxStatusBoundaryNote({
        rule: 'comparison-boundary/v1',
        lhsExpr: 'job.status',
        rhsValue: 200,
        witnessLhs: 199,
        sourceText: 'export function check(job, retryMs) {\n  return job.status < 200 && retryMs >= 300;\n}\n',
        location: { file: 'src/job.ts', line: 2, column: 21 },
      });
      assert.equal(unrelatedSameLineRes, null);
    });
  });

  describe('Positional resolution for absolute subdirectories inside cwd (PICT 13-case matrix)', () => {
    const PICT_CASES = [
      ['absolute', 'non_project_subdir', 'yes', 'none'],
      ['absolute', 'non_project_subdir', 'yes', 'inside_first'],
      ['absolute', 'project_subdir', 'yes', 'none'],
      ['absolute', 'external_dir', 'yes', 'none'],
      ['relative', 'non_project_subdir', 'yes', 'none'],
      ['absolute', 'file', 'yes', 'none'],
      ['relative', 'project_subdir', 'no', 'inside_first'],
      ['absolute', 'external_dir', 'no', 'inside_first'],
      ['relative', 'non_project_subdir', 'no', 'other'],
      ['absolute', 'project_subdir', 'yes', 'other'],
      ['relative', 'file', 'no', 'other'],
      ['absolute', 'external_dir', 'no', 'other'],
      ['relative', 'project_subdir', 'no', 'none'],
    ];

    it('resolves all 13 PICT combinations symmetrically between relative and absolute paths', () => {
      withTempDir(base => {
        const externalDir = join(base, 'external-proj');
        mkdirSync(join(externalDir, 'src'), { recursive: true });
        writeFileSync(join(externalDir, 'package.json'), '{"name":"ext"}\n');
        writeFileSync(join(externalDir, 'src', 'ext.js'), 'export const x = 1;\n');

        for (const [pathStyle, targetKind, cwdMarkers, restKind] of PICT_CASES) {
          const work = join(base, `case-${pathStyle}-${targetKind}-${cwdMarkers}-${restKind}`);
          mkdirSync(join(work, 'sub'), { recursive: true });
          mkdirSync(join(work, 'nested-proj', 'src'), { recursive: true });
          writeFileSync(join(work, 'sub', 'a.js'), 'export const a = 1;\n');
          writeFileSync(join(work, 'nested-proj', 'package.json'), '{"name":"nested"}\n');
          writeFileSync(join(work, 'nested-proj', 'src', 'b.js'), 'export const b = 2;\n');
          if (cwdMarkers === 'yes') {
            writeFileSync(join(work, 'package.json'), '{"name":"root"}\n');
          }

          let first;
          if (targetKind === 'file') first = pathStyle === 'absolute' ? join(work, 'sub', 'a.js') : join('sub', 'a.js');
          else if (targetKind === 'non_project_subdir') first = pathStyle === 'absolute' ? join(work, 'sub') : 'sub';
          else if (targetKind === 'project_subdir') first = pathStyle === 'absolute' ? join(work, 'nested-proj') : 'nested-proj';
          else first = externalDir;

          const rest = restKind === 'none'
            ? []
            : restKind === 'inside_first'
              ? (targetKind === 'non_project_subdir' ? ['a.js'] : [join('src', targetKind === 'external_dir' ? 'ext.js' : 'b.js')])
              : ['nonexistent-other.js'];

          const resolved = resolveAnalyzePositionals([first, ...rest], work);
          const expectDefaultDot =
            targetKind === 'file' ||
            (targetKind === 'non_project_subdir' && cwdMarkers === 'yes' && restKind !== 'inside_first');

          if (expectDefaultDot) {
            assert.equal(resolved.project, '.', `Expected project "." for ${JSON.stringify([pathStyle, targetKind, cwdMarkers, restKind])}`);
            assert.equal(resolved.files.length, 1 + rest.length);
            assert.equal(resolved.files[0].startsWith('/'), false);
          } else {
            assert.equal(resolved.project, first, `Expected project "${first}" for ${JSON.stringify([pathStyle, targetKind, cwdMarkers, restKind])}`);
            assert.deepEqual(resolved.files, rest);
          }
        }
      });
    });

    it('keeps relative symlink pointing outside cwd routed under "." so inside() rejects traversal', () => {
      withTempDir(base => {
        const outside = join(base, 'outside-dir');
        const project = join(base, 'proj');
        mkdirSync(outside, { recursive: true });
        mkdirSync(project, { recursive: true });
        writeFileSync(join(outside, 'a.js'), 'export const a = 1;\n');
        writeFileSync(join(project, 'package.json'), '{"name":"proj"}\n');
        symlinkSync(outside, join(project, 'vendor-src'), 'dir');

        const resolved = resolveAnalyzePositionals(['vendor-src'], project);
        assert.equal(resolved.project, '.');
        assert.deepEqual(resolved.files, ['vendor-src']);
      });
    });
  });

  describe('no_sites diagnostics for zero JS/TS source files vs zero edit candidates', () => {
    it('explains when a project directory contains no JS/TS source files (e.g., Java-only)', () => {
      withTempDir(dir => {
        mkdirSync(join(dir, 'src', 'main', 'java'), { recursive: true });
        writeFileSync(join(dir, 'src', 'main', 'java', 'App.java'), 'class App {}\n');
        const listRes = runCli(['analyze', dir, '--list', '--format', 'text'], dir);
        assert.equal(listRes.status, 0, listRes.stderr);
        assert.match(listRes.stdout, /No edit sites in the selected scope \(no JavaScript\/TypeScript source files matched\)\./);

        const mdRes = runCli(['analyze', dir, '--list', '--format', 'markdown'], dir);
        assert.equal(mdRes.status, 0, mdRes.stderr);
        assert.match(mdRes.stdout, /no JavaScript\/TypeScript source files matched/);
      });
    });

    it('reports scanned file count when JS/TS files exist but contain no edit sites (list, node, text, markdown)', () => {
      withTempDir(dir => {
        mkdirSync(join(dir, 'src'), { recursive: true });
        mkdirSync(join(dir, 'test'), { recursive: true });
        writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
        writeFileSync(join(dir, 'src', 'const.mjs'), 'export const NAME = "demo";\n');
        writeFileSync(join(dir, 'test', 'const.test.mjs'), [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { NAME } from '../src/const.mjs';",
          "test('exports name', () => { assert.equal(NAME, 'demo'); });",
          '',
        ].join('\n'));

        const listText = runCli(['analyze', dir, '--list', '--format', 'text'], dir);
        assert.equal(listText.status, 0, listText.stderr);
        assert.match(listText.stdout, /No edit sites in the selected scope \(scanned 1 file\)\./);

        const listMd = runCli(['analyze', dir, '--list', '--format', 'markdown'], dir);
        assert.equal(listMd.status, 0, listMd.stderr);
        assert.match(listMd.stdout, /No edit sites in the selected scope \(scanned 1 file\)\./);

        const nodeText = runCli(['analyze', dir, 'src/const.mjs', '--runner', 'node', '--test', 'test/const.test.mjs', '--format', 'text'], dir);
        assert.equal(nodeText.status, 0, nodeText.stderr);
        assert.match(nodeText.stdout, /No edit sites in the selected scope \(scanned 1 file\)\./);
      });
    });
  });

  describe('Multi-module in-worker timeout settlement (TLA+ verified contract)', () => {
    const names = new Map([['t1', { id: 't1', name: 'first', file: 'a.test.ts', project: '' }]]);
    const entry = { id: 'm', hits: 1, hitLimit: 100, static: false, total: 1, tests: ['t1'] };
    const baseEvent = { module: 'a', id: 'm', expected: 1, passed: 1, failed: [], errors: [], timeout: false, unhandled: 0, hits: 1 };

    it('settles as timeout when one module timed out and another module is open, avoiding fresh fallback', () => {
      const settled = settleInThread(
        { a: [entry], b: [entry] },
        [{ ...baseEvent, passed: 0, timeout: true }],
        names,
      );
      assert.deepEqual(settled.get('m'), { status: 'timeout', statusReason: 'Vitest test timeout' });

      const stuckSettled = settleInThread(
        { a: [entry], b: [entry] },
        [{ module: 'a', id: 'm', stuck: true }],
        names,
      );
      assert.deepEqual(stuckSettled.get('m'), { status: 'timeout', statusReason: 'The worker stopped answering' });
    });

    it('keeps killed highest priority over timeout and leaves survived+open unsettled', () => {
      const killedWins = settleInThread(
        { a: [entry], b: [entry] },
        [{ ...baseEvent, passed: 0, timeout: true }, { ...baseEvent, module: 'b', passed: 0, failed: ['t1'] }],
        names,
      );
      assert.equal(killedWins.get('m')?.status, 'killed');

      const survivedAndOpen = settleInThread(
        { a: [entry], b: [entry] },
        [baseEvent],
        names,
      );
      assert.equal(survivedAndOpen.has('m'), false);
    });
  });

  describe('Timeout mutants in --require-exercised and file summary', () => {
    it('counts timeout mutants as exercised under --require-exercised', () => {
      withTempDir(dir => {
        mkdirSync(join(dir, 'src'), { recursive: true });
        mkdirSync(join(dir, 'test'), { recursive: true });
        writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
        // Mutating line 3 `n > 0` to `n >= 0` makes `countdown(0)` loop forever (timeout)
        // because the inner `if (n > 0)` prevents `n` from decrementing below 0.
        writeFileSync(join(dir, 'src', 'loop.mjs'), [
          'export function countdown(n) {',
          '  let count = 0;',
          '  while (n > 0) {',
          '    if (n > 0) n -= 1;',
          '    count += 1;',
          '  }',
          '  return count;',
          '}',
          '',
        ].join('\n'));
        writeFileSync(join(dir, 'test', 'loop.test.mjs'), [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { countdown } from '../src/loop.mjs';",
          "test('countdown stops at 0', () => {",
          '  assert.equal(countdown(0), 0);',
          '});',
          '',
        ].join('\n'));

        const res = runCli([
          'analyze', dir, 'src/loop.mjs',
          '--runner', 'node',
          '--test', 'test/loop.test.mjs',
          '--lines', 'src/loop.mjs:3',
          '--timeout', '2',
          '--require-exercised',
          '--format', 'json',
        ], dir);
        assert.equal(res.status, 2, `Expected exit 2 when timeout mutant is exercised, got ${res.status}: ${res.stderr}`);
        const report = JSON.parse(res.stdout);
        assert.equal(report.evaluation, 'evaluated');
        assert.ok(report.mutants.some(m => m.status === 'timeout'), 'Expected at least one timeout mutant');
      });
    });

    it('reports timeout count separately from other in multi-file text and markdown summaries', () => {
      const report = {
        runner: 'vitest',
        evaluation: 'evaluated',
        baseline: { status: 'passed', tests: 2 },
        mutants: [
          { location: { file: 'src/a.ts', line: 1, column: 1 }, operator: '<', replacement: '<=', status: 'timeout', statusReason: 'Vitest test timeout' },
          { location: { file: 'src/b.ts', line: 1, column: 1 }, operator: '<', replacement: '<=', status: 'killed' },
        ],
        diagnostics: [],
      };
      const text = renderText(report);
      assert.match(text, /src\/a\.ts\s+1 edits \(0 killed, 1 timeout\)/);
      assert.doesNotMatch(text, /1 other/);

      const md = renderMarkdown(report);
      assert.match(md, /\| File \| Edits \| Killed \| Gaps \| Timeout \| Unreached \|/);
      assert.match(md, /\| `src\/a\.ts` \| 1 \| 0 \| 0 \| 1 \| 0 \|/);
    });
  });
});
