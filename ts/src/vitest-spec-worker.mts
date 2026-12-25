import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import TmtReporter from './vitest-reporter.mjs';
import {
  disableProjectFsModuleCache, inside, runnerPackage, selectVitestSpecs, vitestDisableFsCachePlugin,
  vitestServerCacheOptions, vitestVersionString,
} from './vitest.mjs';

// A fresh process runs the project's configured pool and setup. Only the exact --related pairs start tests.
const { workspace, config, testSpecs, workers, bail } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const manifest = runnerPackage(workspace, 'vitest', config);
const version = vitestVersionString(manifest);
const cache = process.env.VITEST_FS_MODULE_CACHE_PATH;
const { createVitest } = await import(pathToFileURL(createRequire(manifest).resolve('vitest/node')).href);
const reporter = new TmtReporter();
const vitest = await createVitest('test', {
  root: workspace, config: config === undefined ? undefined : inside(workspace, config),
  watch: false, api: false, ui: false, maxWorkers: workers, maxConcurrency: 1,
  ...(bail ? { bail: 1 } : {}),
  ...(workers === 1 ? { fileParallelism: false } : {}),
  ...vitestServerCacheOptions(version, cache),
  // `runTestSpecifications` skips the setup that creates the coverage directory, so a project's coverage would fail here.
  coverage: { enabled: false },
  reporters: [{ onTestRunEnd(modules: Iterable<unknown>, errors: Iterable<unknown>, reason: string) {
    reporter.onTestRunEnd(modules, errors, reason);
    // A run that bails ends as `interrupted`.
    if (reason === 'failed' || (bail && reason === 'interrupted')) process.exitCode = 1;
  } }],
}, { plugins: [vitestDisableFsCachePlugin(version, cache)] });
try {
  disableProjectFsModuleCache(version, null, vitest);
  for (const project of vitest.projects) disableProjectFsModuleCache(version, project.config, vitest);
  const files = [...new Set(testSpecs.map((spec: { file: string }) => spec.file))];
  const specs = selectVitestSpecs(workspace, await vitest.globTestSpecifications(files), testSpecs);
  await vitest.runTestSpecifications(specs);
} finally {
  await vitest.close();
}
