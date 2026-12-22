import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { evaluateTlcOutcome, validateTlaManifest } from '../scripts/verify-tla.mts';

const ROOT = resolve(import.meta.dirname, '..');

function parseReleaseJobs(releaseYml: string): Map<string, string> {
  const jobsIdx = releaseYml.indexOf('\njobs:\n');
  assert.ok(jobsIdx >= 0, 'release.yml must declare a jobs: section');
  const jobsSection = releaseYml.slice(jobsIdx + '\njobs:\n'.length);
  const lines = jobsSection.split(/\r?\n/);
  const jobs = new Map<string, string>();
  let currentJob: string | null = null;
  let currentLines: string[] = [];

  for (const line of lines) {
    const header = line.match(/^  ([a-z0-9_-]+):\s*(?:#.*)?$/);
    if (header) {
      if (currentJob) jobs.set(currentJob, currentLines.join('\n'));
      currentJob = header[1];
      currentLines = [];
    } else if (/^\S/.test(line)) {
      if (currentJob) jobs.set(currentJob, currentLines.join('\n'));
      currentJob = null;
      currentLines = [];
    } else if (currentJob) {
      currentLines.push(line);
    }
  }
  if (currentJob) jobs.set(currentJob, currentLines.join('\n'));
  return jobs;
}

function parseJobNeeds(jobBody: string): Set<string> {
  const flowMatch = jobBody.match(/^\s+needs:\s*\[([^\]]+)\]/m);
  if (flowMatch) {
    return new Set(flowMatch[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean));
  }
  const blockMatch = jobBody.match(/^\s+needs:\s*(?:#.*)?\n((?:\s+-\s+[^\n]+\n?)+)/m);
  if (blockMatch) {
    const items = blockMatch[1]
      .split(/\r?\n/)
      .map(line => line.match(/^\s+-\s+([^\s#]+)/)?.[1]?.replace(/^['"]|['"]$/g, ''))
      .filter((x): x is string => Boolean(x));
    return new Set(items);
  }
  return new Set();
}

test('release.yml publish.needs includes every verify-*.yml/.yaml workflow (no silent skip on missing workflow_call)', () => {
  const workflowDir = resolve(ROOT, '.github/workflows');
  const releaseYml = readFileSync(join(workflowDir, 'release.yml'), 'utf8');
  const jobs = parseReleaseJobs(releaseYml);

  const publishBody = jobs.get('publish');
  assert.ok(publishBody, 'release.yml must define a publish job');
  const publishNeeds = parseJobNeeds(publishBody);
  assert.ok(publishNeeds.size > 0, 'publish job must declare needs');

  const calledByJobs = new Map<string, string[]>();
  for (const [jobId, body] of jobs) {
    const usesMatch = body.match(/^\s+uses:\s*['"]?\.\/\.github\/workflows\/([^\s'"#]+)['"]?/m);
    if (usesMatch) {
      const list = calledByJobs.get(usesMatch[1]) ?? [];
      list.push(jobId);
      calledByJobs.set(usesMatch[1], list);
    }
  }

  const verifyWorkflows = readdirSync(workflowDir)
    .filter(f => f.startsWith('verify-') && (f.endsWith('.yml') || f.endsWith('.yaml')))
    .sort();
  assert.ok(verifyWorkflows.length >= 3, `expected at least 3 verify-* workflows, found ${verifyWorkflows.join(', ')}`);

  for (const wf of verifyWorkflows) {
    const content = readFileSync(join(workflowDir, wf), 'utf8');
    assert.match(content, /^\s+workflow_call:/m, `${wf} must support workflow_call so release.yml can gate on it`);
    const callers = calledByJobs.get(wf) ?? [];
    assert.ok(callers.length > 0, `release.yml must call ${wf}`);
    assert.ok(
      callers.some(jobId => publishNeeds.has(jobId)),
      `release.yml publish.needs must include a job calling ${wf} (found callers: ${callers.join(', ')})`,
    );
  }
});

test('verification/tla/manifest.json registers every .cfg accurately and rejects drift, CHECK_DEADLOCK mismatches, and wrong violations', () => {
  const result = validateTlaManifest();
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.ok(result.models.length >= 84, `expected at least 84 registered TLA+ models, got ${result.models.length}`);
  assert.ok(result.models.filter(m => m.expect === 'violation').length >= 6, 'manifest must include negative violation configs');

  // Negative check 1: unregistered .cfg fails validation.
  const scratch = mkdtempSync(join(tmpdir(), 'tmt-tla-manifest-'));
  try {
    cpSync(resolve(ROOT, 'verification/tla'), scratch, { recursive: true });
    writeFileSync(join(scratch, 'UnregisteredModel.cfg'), 'SPECIFICATION Spec\n');
    const bad = validateTlaManifest(scratch, join(scratch, 'manifest.json'));
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some(e => e.includes('UnregisteredModel.cfg')), bad.errors.join('\n'));
    rmSync(join(scratch, 'UnregisteredModel.cfg'));

    // Negative check 2: manifest deadlock: true when .cfg sets CHECK_DEADLOCK FALSE must fail.
    const manifest = JSON.parse(readFileSync(join(scratch, 'manifest.json'), 'utf8'));
    const entry = manifest.models.find((m: any) => m.cfg === 'ArrayAssignmentTarget.cfg');
    assert.ok(entry);
    entry.deadlock = true;
    delete entry.reason;
    writeFileSync(join(scratch, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const mismatch = validateTlaManifest(scratch, join(scratch, 'manifest.json'));
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.errors.some(e => e.includes('CHECK_DEADLOCK FALSE')), mismatch.errors.join('\n'));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // Negative check 3: evaluateTlcOutcome rejects wrong invariant or unexpected deadlock on a violation model.
  const negEntry = {
    cfg: 'ParallelAbortBeforeGuard.cfg',
    module: 'ParallelAbort.tla',
    expect: 'violation' as const,
    deadlock: true,
    violates: 'NoTrialAfterAbort',
  };
  assert.equal(evaluateTlcOutcome(negEntry, 12, 'Error: Invariant NoTrialAfterAbort is violated.').ok, true);
  assert.equal(evaluateTlcOutcome(negEntry, 12, 'Error: Invariant TypeOK is violated.').ok, false);
  assert.equal(evaluateTlcOutcome(negEntry, 11, 'Error: Deadlock reached.').ok, false);
});

test('publish-packages.mts loads on a clean checkout without built src/ or node_modules/', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'tmt-clean-publish-'));
  try {
    mkdirSync(join(scratch, 'scripts'), { recursive: true });
    mkdirSync(join(scratch, 'ts/src'), { recursive: true });
    mkdirSync(join(scratch, 'empty-packages'), { recursive: true });
    cpSync(resolve(ROOT, 'package.json'), join(scratch, 'package.json'));
    cpSync(resolve(ROOT, 'scripts/publish-packages.mts'), join(scratch, 'scripts/publish-packages.mts'));
    cpSync(resolve(ROOT, 'scripts/release-manifests.mts'), join(scratch, 'scripts/release-manifests.mts'));
    cpSync(resolve(ROOT, 'ts/src/runtime-binaries.mts'), join(scratch, 'ts/src/runtime-binaries.mts'));

    const res = spawnSync(process.execPath, [join(scratch, 'scripts/publish-packages.mts'), join(scratch, 'empty-packages')], {
      cwd: scratch,
      encoding: 'utf8',
    });
    // With 0 tarballs it should fail with publishOrder's domain error, NOT ERR_MODULE_NOT_FOUND.
    assert.notEqual(res.status, 0);
    assert.doesNotMatch(res.stderr, /ERR_MODULE_NOT_FOUND/);
    assert.match(res.stderr, /Expected one main package, found 0/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
