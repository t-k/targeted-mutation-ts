import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { KNOWN_MUTATION_RULES, targetedRules } from '../src/builtin-mutations.mjs';
import { targetedRuleList } from '../src/targeted-rules.mjs';

const ids = targetedRuleList.map(rule => rule.id);
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const section = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  assert.notEqual(start, -1, from);
  const end = text.indexOf(to, start + from.length);
  assert.notEqual(end, -1, to);
  return text.slice(start, end);
};
// Every place that says how many value-aware rules there are.
const counts = (text: string) => [...text.matchAll(/\b(\d+|[a-z-]+) value-aware (?:semantic |targeted )?rules/g)].map(match => match[1]);

test('the rule table is the set of targeted rules', () => {
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, Object.values(targetedRules));
  for (const { id, summary } of targetedRuleList) {
    assert.ok(KNOWN_MUTATION_RULES.has(id), id);
    assert.match(id, /^[a-z-]+\/v\d+$/);
    assert.ok(summary.length > 0 && summary.length <= 70, id);
  }
});

test('--help lists every targeted rule with its count', () => {
  const { stdout, status } = spawnSync(process.execPath, ['bin/tmt.mjs', '--help'], { encoding: 'utf8' });
  assert.equal(status, 0);
  const listed = section(stdout, 'Targeted rules', '\n\n');
  assert.deepEqual([...listed.matchAll(/^ {2}([a-z-]+\/v\d+) /gm)].map(match => match[1]), ids);
  assert.deepEqual(counts(stdout), [String(ids.length)]);
});

test('docs/analysis.md describes every targeted rule and states their number', () => {
  const text = section(read('docs/analysis.md'), '### Targeted edits (default)', '\nWith Vitest 4 and 5');
  assert.deepEqual([...text.matchAll(/^\| `([a-z-]+\/v\d+)` \|/gm)].map(match => match[1]).sort(), [...ids].sort());
  assert.deepEqual(counts(text), [String(ids.length)]);
});

test('README.md lists every targeted rule and states their number', () => {
  const text = read('README.md');
  const stated = counts(text);
  assert.ok(stated.length >= 3, 'the README states the number of rules');
  assert.deepEqual([...new Set(stated)], [String(ids.length)]);
  const row = text.split('\n').find(line => line.startsWith('| (default) `--mutators targeted`'))!;
  for (const id of ids) assert.ok(row.includes(`\`${id.replace(/\/v\d+$/, '')}\``), id);
});
