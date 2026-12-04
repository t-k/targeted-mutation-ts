import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cliTasks = process.argv.slice(2);
const defaultTasks = [
  resolve(root, 'scripts/build-native.mjs'),
  resolve(root, 'scripts/build-compiler.mjs'),
  resolve(root, 'scripts/build-typescript-syntax.mjs'),
  resolve(root, 'scripts/build-lean.mjs'),
];
const tasks = cliTasks.length ? cliTasks.map(script => resolve(script)) : defaultTasks;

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

const results = await Promise.all(tasks.map(runScript));
for (const result of results) {
  if (result.stdout.length) process.stdout.write(result.stdout);
  if (result.stderr.length) process.stderr.write(result.stderr);
}
process.exitCode = results.find(result => result.code !== 0)?.code ?? 0;
