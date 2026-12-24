// Environment variables given per temporary copy (`--worker-env NAME=VALUE`, `"workerEnv"` in the config).
// `{worker}` in VALUE stands for the copy's worker index, `{worker*STEP+BASE}` for STEP * index + BASE
// (`*STEP` and `+BASE` are each optional), and `{tmpdir}` for the copy's own temporary directory, so that suites
// which bind fixed ports or shared resources can give each concurrently running copy its own.

import { ENV_NAME, shownEnvName } from './config-schema.mjs';

const PLACEHOLDER = /\{worker(?:\*(\d{1,6}))?(?:\+(\d{1,9}))?\}/g;
const PLACEHOLDER_START = /\{worker/g;
const TMPDIR_PLACEHOLDER = /\{tmpdir\}/g;

// Parses `NAME=VALUE` entries into [name, template] pairs. A later entry for the same name wins.
export function parseWorkerEnv(entries: Iterable<unknown> = []): Array<[string, string]> {
  const parsed = new Map<string, string>();
  let position = 0;
  for (const entry of entries) {
    position++;
    const text = String(entry);
    const at = text.indexOf('=');
    const name = at < 0 ? '' : text.slice(0, at);
    const value = at < 0 ? '' : text.slice(at + 1);
    if (!ENV_NAME.test(name)) {
      // Nothing of the entry is printed: without NAME= it is a value, which may be a secret, and may have a "=" as well.
      throw new Error(`Expected --worker-env NAME=VALUE, where NAME has only letters, digits and "_" and does not start with a digit (entry ${position})`);
    }
    if (name.toUpperCase().startsWith('TMT_')) {
      throw new Error(`--worker-env cannot set ${name}: names starting with TMT_ are reserved for targeted-mutation`);
    }
    if (/[\u0000]/.test(value)) throw new Error(`--worker-env ${name} must not contain a NUL character`);
    const valid = value.match(PLACEHOLDER)?.length ?? 0;
    const started = value.match(PLACEHOLDER_START)?.length ?? 0;
    if (valid !== started) {
      throw new Error(`--worker-env ${name}: expected placeholders of the form {worker} or {worker*STEP+BASE}`);
    }
    parsed.set(name, value);
  }
  return [...parsed];
}

// The variables for the copy with worker index `index` and temporary directory `tmp`.
export function expandWorkerEnv(templates: Iterable<[string, string]>, index: number, tmp = ''): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, template] of templates) {
    env[name] = template.replace(PLACEHOLDER, (_: string, step?: string, base?: string) =>
      String(index * (step === undefined ? 1 : Number(step)) + (base === undefined ? 0 : Number(base))))
      .replace(TMPDIR_PLACEHOLDER, () => tmp);
  }
  return env;
}

// `"workerEnv"` in the config is an object of NAME: VALUE strings; it becomes the CLI form.
export function workerEnvFromConfig(value: unknown, sourceName = 'project config'): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid "workerEnv" in ${sourceName}: expected an object of NAME: VALUE strings`);
  }
  return Object.entries(value).map(([name, template]) => {
    if (typeof template !== 'string' && typeof template !== 'number') {
      throw new Error(`Invalid "workerEnv.${shownEnvName(name)}" in ${sourceName}: expected a string`);
    }
    // The entry is read again as NAME=VALUE, where a "=" in the name would end it early.
    if (!ENV_NAME.test(name)) {
      throw new Error(`Invalid "workerEnv.${shownEnvName(name)}" in ${sourceName}: expected the name of an environment variable`);
    }
    return `${name}=${template}`;
  });
}
