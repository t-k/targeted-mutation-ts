import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyEnvironment, inside, runnerPackage } from './vitest.mjs';

const defaultConfigs = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(ext => 'playwright.config.' + ext);
const probeEntry = fileURLToPath(new URL('./playwright-config-probe.mjs', import.meta.url));
const PROBE_TIMEOUT_MS = 30_000;

export function resolvePlaywrightConfig(root: string, name?: string): string {
  const selected = name ?? defaultConfigs.find(file => existsSync(resolve(root, file)));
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

// The `webServer` entries as the project's configuration gives them, evaluated in a process of its own. Null when the
// configuration does not load; the run itself then reports why.
function readWebServers(workspace: string, temp: string, config: string, ci: boolean): Promise<ConfiguredWebServer[] | null> {
  const output = resolve(temp, `playwright-webserver-${ci ? 'ci' : 'local'}.json`);
  const env: NodeJS.ProcessEnv = { ...process.env, ...copyEnvironment(temp), TMT_WORKSPACE: workspace };
  if (ci) env.CI = 'true';
  else delete env.CI;
  return new Promise(settle => {
    const child = spawn(process.execPath, [probeEntry, workspace, config, output], { cwd: workspace, stdio: 'ignore', env, timeout: PROBE_TIMEOUT_MS });
    child.once('error', () => settle(null));
    child.once('close', () => {
      try {
        const servers = JSON.parse(readFileSync(output, 'utf8'));
        settle(Array.isArray(servers) ? servers : null);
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
  const [withCi, withoutCi] = await Promise.all([true, false].map(ci => readWebServers(workspace, temp, path, ci)));
  const difference = withCi && withoutCi && describeCiWebServerDifference(withCi, withoutCi);
  if (!difference) return;
  onWarning(`Warning: ${basename(path)} starts a different webServer when CI is set, and tmt always sets CI=true: ${difference}. ` +
    'Edits reach the app only if the server used with CI serves or rebuilds the copied sources; one that serves a finished build does not. ' +
    'If so, pass --config with a configuration whose webServer runs the sources.');
}
