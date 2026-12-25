import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadPlaywrightRunner } from './playwright-config.mjs';

// Playwright resolves inherited use options on each project.
interface Project {
  name?: string;
  use?: { channel?: string };
  project?: Project;
}
interface ConfigLoader {
  loadConfig: () => Promise<{ webServers?: unknown; projects?: Project[] }>;
}

const [workspace, config, output] = process.argv.slice(2);
const TestRunner = loadPlaywrightRunner(workspace, config).TestRunner as (new (location: Record<string, unknown>, overrides: Record<string, unknown>) => ConfigLoader) | null;
if (!TestRunner) process.exit(1);
const loaded = await new TestRunner({ resolvedConfigFile: config, configDir: dirname(config) }, {}).loadConfig();
const channels = loaded.projects?.flatMap(entry => {
  const project = entry.project ?? entry;
  return project.use?.channel ? [[project.name, project.use.channel]] : [];
});
writeFileSync(output, JSON.stringify({ webServers: loaded.webServers, channels }));
// A configuration may leave timers or handles open.
process.exit(0);
