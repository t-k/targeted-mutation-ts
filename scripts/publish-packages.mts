import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { publishAll, publishOrder, type PackageManifest, type PublishedEntry } from './release-manifests.mts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'dry-run': { type: 'boolean' }, tag: { type: 'string' },
} });
const directory = resolve(positionals[0] ?? 'build/packages');
// Node starts a .cmd file only through a shell (CVE-2024-27980), which joins the arguments unquoted.
// Package names, versions and flags need no quoting; a tarball path may hold spaces.
const windows = process.platform === 'win32';
function npm(args: string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string>;
function npm(args: string[], options: { stdio: 'inherit'; timeout: number }): SpawnSyncReturns<Buffer | string | null>;
function npm(args: string[], options: SpawnSyncOptionsWithStringEncoding | { stdio: 'inherit'; timeout: number }): SpawnSyncReturns<string> | SpawnSyncReturns<Buffer | string | null> {
  if (!windows) return spawnSync('npm', args, options);
  return spawnSync('npm.cmd', args.map(arg => /[\s&|<>^"]/.test(arg) ? `"${arg}"` : arg), { ...options, shell: true });
}

const archives: PublishedEntry[] = readdirSync(directory).filter(file => file.endsWith('.tgz')).map(file => {
  const tarball = join(directory, file);
  const read = spawnSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  if (read.status !== 0) throw new Error(`Cannot read ${file}: ${read.error?.message ?? read.stderr}`);
  return { tarball, manifest: JSON.parse(read.stdout) as PackageManifest };
});
const ordered: PublishedEntry[] = publishOrder(archives.map(archive => archive.manifest))
  .map(manifest => archives.find(archive => archive.manifest === manifest)!);
const version = ordered.at(-1)!.manifest.version;
if (values.tag !== undefined && values.tag !== `v${version}`) {
  throw new Error(`Tag ${values.tag} does not match package version ${version}`);
}

function isPublished({ name, version }: PackageManifest): boolean {
  const view = npm(['view', `${name}@${version}`, 'version', '--json'], { encoding: 'utf8', timeout: 60_000 });
  if (view.status === 0) return view.stdout.trim() !== '';
  if (/E404/.test(view.stderr + view.stdout)) return false;
  throw new Error(`Cannot read the registry state of ${name}@${version}: ${view.error?.message ?? view.stderr}`);
}

function publish({ tarball, manifest }: PublishedEntry): void {
  const args = ['publish', tarball, '--access', 'public'];
  if (process.env.GITHUB_ACTIONS === 'true') args.push('--provenance');
  if (values['dry-run']) args.push('--dry-run');
  const sent = npm(args, { stdio: 'inherit', timeout: 600_000 });
  if (sent.status !== 0) throw new Error(`npm publish failed for ${manifest.name}@${manifest.version}`);
}

publishAll(ordered, { isPublished, publish, log: console.log });
