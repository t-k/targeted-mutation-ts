import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyEnvironment, inside, runnerPackage } from './vitest.mjs';

const defaultConfigs = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(ext => 'playwright.config.' + ext);
const probeEntry = fileURLToPath(new URL('./playwright-config-probe.mjs', import.meta.url));
const PROBE_TIMEOUT_MS = 30_000;

export function implicitPlaywrightConfig(root: string): string | undefined {
  return defaultConfigs.find(file => existsSync(resolve(root, file)));
}

export function resolvePlaywrightConfig(root: string, name?: string): string {
  const selected = name ?? implicitPlaywrightConfig(root);
  if (!selected) throw new Error('Playwright runs require a project configuration file');
  return inside(root, selected);
}

// Playwright's own runner class, from the version the project installed. It is not part of the public API, so a version
// without it gives null and the caller goes on without it.
export function loadPlaywrightRunner(workspace: string, config?: string): { TestRunner: unknown; library: unknown } {
  const manifest = runnerPackage(workspace, 'playwright', config);
  const requireFromProject = createRequire(manifest);
  try {
    const runner = requireFromProject(resolve(dirname(requireFromProject.resolve('playwright/package.json')), 'lib/runner/index.js'));
    return { TestRunner: runner?.testRunner?.TestRunner ?? null, library: requireFromProject(resolve(dirname(manifest), 'index.js')) };
  } catch {
    return { TestRunner: null, library: null };
  }
}

export interface ConfiguredWebServer {
  command?: unknown;
  url?: unknown;
  port?: unknown;
  cwd?: unknown;
  env?: Record<string, unknown>;
  [key: string]: unknown;
}

// How the `webServer` entries differ between a run with `CI` set and one without, or null when they start the same
// servers. Options that tmt sets itself or that do not select a server (`reuseExistingServer`, `timeout`) are left out.
// Raw command, url and cwd values are omitted so credentials in CLI flags or URLs cannot reach stderr or CI logs.
export function describeCiWebServerDifference(withCi: ConfiguredWebServer[], withoutCi: ConfiguredWebServer[]): string | null {
  if (withCi.length !== withoutCi.length) {
    return `it has ${withCi.length} webServer entries with CI and ${withoutCi.length} without`;
  }
  const differences: string[] = [];
  for (const [index, server] of withCi.entries()) {
    const other = withoutCi[index];
    const label = withCi.length > 1 ? `webServer[${index}]` : 'webServer';
    for (const field of ['command', 'url', 'port', 'cwd'] as const) {
      if (server[field] === other[field]) continue;
      if (field === 'port' && (typeof server[field] === 'number' || server[field] === undefined) &&
          (typeof other[field] === 'number' || other[field] === undefined)) {
        differences.push(`${label}.port is ${server[field] ?? 'not set'} with CI and ${other[field] ?? 'not set'} without`);
      } else {
        differences.push(`${label}.${field} differs with and without CI`);
      }
    }
    const env = server.env ?? {};
    const otherEnv = other.env ?? {};
    const names = [...new Set([...Object.keys(env), ...Object.keys(otherEnv)])]
      .filter(name => name !== 'CI' && env[name] !== otherEnv[name]).sort();
    if (names.length) differences.push(`${label}.env differs in ${names.join(', ')}`);
  }
  return differences.length ? differences.join('; ') : null;
}

// Evaluate the project's configuration in a process of its own. Null when the
// configuration does not load; the run itself then reports why.
function readCiConfig(workspace: string, temp: string, config: string, ci: boolean): Promise<{ webServers: ConfiguredWebServer[]; channels?: [string, string][] } | null> {
  const output = resolve(temp, `playwright-webserver-${ci ? 'ci' : 'local'}-${randomUUID()}.json`);
  const env: NodeJS.ProcessEnv = { ...process.env, ...copyEnvironment(temp), TMT_WORKSPACE: workspace };
  if (ci) env.CI = 'true';
  else delete env.CI;
  return new Promise(settle => {
    const child = spawn(process.execPath, [probeEntry, workspace, config, output], { cwd: workspace, stdio: 'ignore', env, timeout: PROBE_TIMEOUT_MS });
    child.once('error', () => settle(null));
    child.once('close', code => {
      if (code !== 0) return settle(null);
      try {
        const settings = JSON.parse(readFileSync(output, 'utf8'));
        settle(Array.isArray(settings?.webServers) ? settings : null);
      } catch {
        settle(null);
      }
    });
  });
}

const checkedConfigs = new Set<string>();

// tmt always runs Playwright with `CI=true`. Many projects start another server then, often one that serves a finished
// build, which an edit in the copied sources never reaches. Said once per project and configuration.
export async function warnCiDependentWebServer(workspace: string, temp: string, { config, original, onWarning = message => { process.stderr.write(message + '\n'); } }: {
  config?: string;
  original: string;
  onWarning?: (message: string) => void;
}): Promise<void> {
  const key = JSON.stringify([original, config ?? null]);
  if (checkedConfigs.has(key)) return;
  checkedConfigs.add(key);
  let path: string;
  try {
    path = resolvePlaywrightConfig(workspace, config);
  } catch {
    return;
  }
  const [withCi, withoutCi] = await Promise.all([true, false].map(ci => readCiConfig(workspace, temp, path, ci)));
  if (!withCi || !withoutCi) return;
  if (withCi.channels && withoutCi.channels &&
      JSON.stringify(withCi.channels) !== JSON.stringify(withoutCi.channels)) {
    onWarning(`Warning: ${basename(path)} selects a different use.channel with CI=true. Check that the CI browser is installed or pass --config.`);
  }
  const difference = describeCiWebServerDifference(withCi.webServers, withoutCi.webServers);
  if (!difference) return;
  onWarning(`Warning: ${basename(path)} starts a different webServer when CI is set, and tmt always sets CI=true: ${difference}. ` +
    'Edits reach the app only if the server used with CI serves or rebuilds the copied sources; one that serves a finished build does not. ' +
    'If so, pass --config with a configuration whose webServer runs the sources.');
}
