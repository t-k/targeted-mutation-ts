import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadPlaywrightRunner } from './playwright-config.mjs';

// Writes the `webServer` entries of a Playwright configuration as this process's environment makes them.
interface ConfigLoader {
  loadConfig: () => Promise<{ webServers?: unknown }>;
}

const [workspace, config, output] = process.argv.slice(2);
const TestRunner = loadPlaywrightRunner(workspace, config).TestRunner as (new (location: Record<string, unknown>, overrides: Record<string, unknown>) => ConfigLoader) | null;
if (!TestRunner) process.exit(1);
const loaded = await new TestRunner({ resolvedConfigFile: config, configDir: dirname(config) }, {}).loadConfig();
writeFileSync(output, JSON.stringify(loaded.webServers ?? null));
// A configuration may leave timers or handles open.
process.exit(0);
