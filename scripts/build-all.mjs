import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliTasks = process.argv.slice(2);
const preTasks = [
  resolve(root, 'scripts/build-ts.mjs'),
];
const defaultTasks = [
  resolve(root, 'scripts/build-native.mjs'),
  resolve(root, 'scripts/build-typescript-syntax.mjs'),
  resolve(root, 'scripts/build-lean.mjs'),
];

function runScript(scriptPath) {
  return new Promise((resolveTask, rejectTask) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(process.execPath, [scriptPath], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));
    child.on('error', rejectTask);
    child.on('close', (code, signal) => {
      resolveTask({
        scriptPath,
        code: code ?? (signal ? 1 : 0),
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

function flushResults(results) {
  for (const result of results) {
    if (result.stdout.length) process.stdout.write(result.stdout);
    if (result.stderr.length) process.stderr.write(result.stderr);
  }
  return results.find(result => result.code !== 0)?.code ?? 0;
}

if (!cliTasks.length) {
  const preResults = await Promise.all(preTasks.map(runScript));
  const preExit = flushResults(preResults);
  if (preExit !== 0) {
    process.exitCode = preExit;
  } else {
    const results = await Promise.all(defaultTasks.map(runScript));
    process.exitCode = flushResults(results);
  }
} else {
  const results = await Promise.all(cliTasks.map(script => resolve(script)).map(runScript));
  process.exitCode = flushResults(results);
}
