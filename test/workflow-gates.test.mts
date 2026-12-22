import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { validateTlaManifest } from '../scripts/verify-tla.mts';

const ROOT = resolve(import.meta.dirname, '..');

test('release.yml publish.needs includes every reusable verify-*.yml workflow', () => {
  const workflowDir = resolve(ROOT, '.github/workflows');
  const releaseYml = readFileSync(join(workflowDir, 'release.yml'), 'utf8');

  // Extract publish.needs list from release.yml.
  const publishBlock = releaseYml.slice(releaseYml.indexOf('\n  publish:'));
  const needsMatch = publishBlock.match(/^\s+needs:\s*\[([^\]]+)\]/m);
  assert.ok(needsMatch, 'release.yml publish job must declare a needs array');
  const publishNeeds = new Set(needsMatch[1].split(',').map(s => s.trim()).filter(Boolean));

  // Map every job in release.yml that calls a local workflow (`uses: ./.github/workflows/...`).
  const calledByJob = new Map<string, string>();
  const jobMatches = releaseYml.matchAll(/^  ([a-z0-9_-]+):\n((?:    .*\n)*)/gm);
  for (const match of jobMatches) {
    const [, jobId, body] = match;
    const usesMatch = body.match(/^\s+uses:\s*\.\/\.github\/workflows\/([^\s]+)/m);
    if (usesMatch) calledByJob.set(usesMatch[1], jobId);
  }

  // Every verify-*.yml workflow with workflow_call must be called by release.yml and required by publish.needs.
  const verifyWorkflows = readdirSync(workflowDir)
    .filter(f => f.startsWith('verify-') && f.endsWith('.yml'))
    .sort();
  assert.ok(verifyWorkflows.length >= 3, `expected at least 3 verify-*.yml workflows, found ${verifyWorkflows.join(', ')}`);

  for (const wf of verifyWorkflows) {
    const content = readFileSync(join(workflowDir, wf), 'utf8');
    if (!/^\s+workflow_call:/m.test(content)) continue;
    const jobId = calledByJob.get(wf);
    assert.ok(jobId, `release.yml must call ${wf}`);
    assert.ok(publishNeeds.has(jobId), `release.yml publish.needs must include ${jobId} (for ${wf})`);
  }
});

test('verification/tla/manifest.json registers every .cfg file and rejects unregistered configs', () => {
  const result = validateTlaManifest();
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.ok(result.models.length >= 84, `expected at least 84 registered TLA+ models, got ${result.models.length}`);
  assert.ok(result.models.some(m => m.expect === 'violation'), 'manifest must include negative violation configs');

  // Negative check: adding an unregistered .cfg must fail validation.
  const scratch = mkdtempSync(join(tmpdir(), 'tmt-tla-manifest-'));
  try {
    cpSync(resolve(ROOT, 'verification/tla'), scratch, { recursive: true });
    writeFileSync(join(scratch, 'UnregisteredModel.cfg'), 'SPECIFICATION Spec\n');
    const bad = validateTlaManifest(scratch, join(scratch, 'manifest.json'));
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some(e => e.includes('UnregisteredModel.cfg')), bad.errors.join('\n'));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
