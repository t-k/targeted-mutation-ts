import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const rows = readFileSync(new URL('../verification/pict/sql-template-scope.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);

test('--since identifies unassessed SQL predicates even when no JavaScript edit was listed', t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-sql-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const put = op => writeFileSync(join(root, 'query.mjs'), [
    'export const query = `(',
    '  SELECT count(*) FROM private_source',
    "  WHERE stage IN ('first', 'second')",
    '  AND depth ' + op + ' minimum',
    ')`;',
    'export const valid = n => n >= 18;',
  ].join('\n'));
  put('>');
  git('add', 'query.mjs');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  put('>=');
  const run = (...flags) => {
    const result = spawnSync(process.execPath, [cli, 'analyze', root, 'query.mjs', '--format', 'json', ...flags], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return { report: JSON.parse(result.stdout), stderr: result.stderr };
  };
  for (const flags of [['--list'], ['--list', '--mutators', 'full'], ['--runner', 'node']]) {
    const { report, stderr } = run('--since', 'HEAD', ...flags);
    assert.deepEqual(report.uncheckedSql, [{ file: 'query.mjs', line: 4 }]);
    assert.equal(stderr.match(/query\.mjs:4.*SQL/g)?.length, 1);
    assert.doesNotMatch(stderr, /private_source/);
    assert.deepEqual(report.diagnostics, []);
    if (flags.length === 1) assert.equal(report.mutants.length, 0);
  }
  for (const flags of [[], ['--since', 'HEAD', '--lines', 'query.mjs:6']]) {
    const { report, stderr } = run('--list', ...flags);
    assert.equal(report.uncheckedSql, undefined);
    assert.doesNotMatch(stderr, /SQL/);
  }
});

for (const row of rows) {
  const [query, shape, change, dialect] = row.split('\t');
  test(`SQL template selection: ${row.replaceAll('\t', ' ')}`, async () => {
    const { uncheckedSqlLines } = await import('../src/sql-templates.mjs');
    const head = {
      Select: 'select id from items where label = ',
      Update: 'UPDATE items SET live = 1 WHERE label = ',
      Where: 'WHERE label = ', Other: 'Please select your color or update the setting ',
    }[query];
    const body = shape === 'Interpolated' ? '${label}' : '?';
    const file = 'data.' + dialect.toLowerCase();
    const text = 'const q = ' + (shape === 'Tagged' ? 'database.sql' : '') + '`' + head + body + '\n AND count >= 3`;\nconst ok = true;';
    const line = { Head: 1, Tail: 2, Outside: 3 }[change];
    assert.deepEqual(uncheckedSqlLines(file, text, n => n === line), query !== 'Other' && line < 3 ? [line] : []);
  });
}

test('SQL notices skip interpolation expressions, type syntax, comments and ordinary text', async () => {
  const { uncheckedSqlLines } = await import('../src/sql-templates.mjs');
  const code = [
    'const query = sql`SELECT x FROM t WHERE id = ${',
    '  id + offset',
    '}`;',
    '// `select * from comments`',
    'type Marker = `SELECT * FROM items`;',
    'const help = "SELECT count(*) FROM example";',
    'const label = `Select a value from the menu`;',
    'const drop = `DELETE FROM t WHERE id = ?`;',
    'const view = <span>SELECT count(*) FROM t</span>;',
  ].join('\r\n');
  assert.deepEqual(uncheckedSqlLines('query.tsx', code, () => true), [1, 8]);
  assert.deepEqual(uncheckedSqlLines('query.tsx', code, n => n === 2), []);
});
