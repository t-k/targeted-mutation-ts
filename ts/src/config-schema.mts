import { types } from 'node:util';

type ConfigRecord = Record<string, unknown>;

// Names and values come from the project's files and are printed to a terminal.
export const sanitizeText = (value: unknown): string => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

// The names that `workerEnv` and `--worker-env` can set.
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// A key of `workerEnv` for a message. In a key such as "API_TOKEN=secret", what follows the "=" may be a value.
export const shownEnvName = (name: string): string => sanitizeText(name.replace(/=[^]*$/, '=...'));

interface ValueKind {
  expected: string;
  accepts: (value: unknown) => boolean;
  // The kind of each entry of an object whose values must not be printed.
  secretEntries?: ValueKind;
}

// A configuration written as code can hold a Promise, a Map or a Date. They have no keys of their own to check, so taking
// one for an object would drop the settings in it without a word.
export function isPlainObject(value: unknown): value is ConfigRecord {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const BUILT_INS: Array<[string, (value: unknown) => boolean]> = [
  ['Promise', types.isPromise], ['Map', types.isMap], ['Set', types.isSet], ['Date', types.isDate],
];

// What a value is, without anything of what it holds. `Symbol.toStringTag` and the name of a class are part of that:
// the configuration chooses them.
export function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value !== 'object' || isPlainObject(value)) return typeof value;
  return BUILT_INS.find(([, matches]) => matches(value))?.[0] ?? 'class instance';
}

const BOOLEAN: ValueKind = { expected: 'true or false', accepts: value => typeof value === 'boolean' };
const STRING: ValueKind = { expected: 'a string', accepts: value => typeof value === 'string' };
const STRINGS: ValueKind = {
  expected: 'an array of strings',
  // Unlike `every`, `findIndex` also visits the empty slots of an array.
  accepts: value => Array.isArray(value) && value.findIndex(entry => typeof entry !== 'string') === -1,
};
// Digits in a string have always worked. The range of each option is checked with its command-line flag.
const COUNT: ValueKind = {
  expected: 'a whole number',
  accepts: value => typeof value === 'number' ? Number.isSafeInteger(value) && value >= 0 : typeof value === 'string' && /^\d+$/.test(value),
};
const WORKER_ENV: ValueKind = {
  expected: 'an object of NAME: VALUE strings',
  accepts: isPlainObject,
  secretEntries: { expected: 'a string or number', accepts: value => typeof value === 'string' || typeof value === 'number' },
};
const oneOf = (...choices: string[]): ValueKind => ({
  expected: choices.map(choice => `"${choice}"`).join(' or '),
  accepts: value => (choices as unknown[]).includes(value),
});

// Keys that may stand at the top level and in a runner section.
const SHARED_KEYS = new Map<string, ValueKind>([
  ['files', STRINGS], ['exclude', STRINGS], ['tests', STRINGS], ['projects', STRINGS],
  ['mutators', oneOf('targeted', 'full')],
  ['timeout', COUNT], ['baselineTimeout', COUNT], ['baselineWorkers', COUNT], ['concurrency', COUNT],
  ['config', STRING], ['tsconfig', STRING], ['spec', STRING], ['baseline', STRING],
  ['related', BOOLEAN],
  ['copyExclude', STRINGS], ['copyInclude', STRINGS], ['copyExcludeGitignore', BOOLEAN],
  ['excludeRules', STRINGS], ['typeCheck', BOOLEAN], ['deterministic', BOOLEAN], ['displaceThresholds', BOOLEAN],
  ['isolatedTrials', BOOLEAN], ['verifyTrials', COUNT], ['progress', BOOLEAN],
  ['failOnGaps', BOOLEAN], ['requireExercised', BOOLEAN], ['compactJson', BOOLEAN], ['verbose', BOOLEAN], ['onlyGaps', BOOLEAN],
  ['afterFailedTrial', STRING], ['auditIgnores', BOOLEAN], ['skipKilledFrom', STRINGS],
  ['checkpointFiles', STRINGS], ['checkpointEnv', STRINGS], ['workerEnv', WORKER_ENV],
]);

const TOP_LEVEL_KEYS = new Map<string, ValueKind>([
  ['runner', oneOf('vitest', 'playwright', 'node', 'e2e')],
  // Names the schema for editors, which complete and check the file with it. It changes nothing here.
  ['$schema', STRING],
]);

export const RUNNER_SECTION_KEYS: ReadonlySet<string> = new Set(['vitest', 'playwright', 'node', 'e2e']);

const CONFIG_KEY_HINTS = new Map<string, string>([
  ['test', 'tests'], ['include', 'files'], ['excludes', 'exclude'], ['project', 'projects'],
  ['excludeRule', 'excludeRules'], ['copyIncludes', 'copyInclude'],
]);

const MAX_SHOWN = 80;

const isPrimitive = (value: unknown): boolean => value === null || (typeof value !== 'object' && typeof value !== 'function');
const describePrimitive = (value: unknown): string => typeof value === 'string' ? JSON.stringify(value) : String(value);

// Objects are named by their type only: a `workerEnv` in the wrong place would print its values otherwise.
function describeValue(value: unknown): string {
  let text: string;
  if (isPrimitive(value)) {
    text = describePrimitive(value);
  } else if (Array.isArray(value)) {
    const entries: string[] = [];
    // Every entry takes at least two characters, so no more of them can be shown. The length may be anything.
    for (let index = 0; index < Math.min(value.length, MAX_SHOWN / 2); index++) {
      if (!isPrimitive(value[index])) return typeName(value);
      entries.push(index in value ? describePrimitive(value[index]) : '<empty>');
    }
    text = `[${entries.join(',')}]`;
  } else {
    return typeName(value);
  }
  const shown = sanitizeText(text);
  return shown.length > MAX_SHOWN ? `${shown.slice(0, MAX_SHOWN - 3)}...` : shown;
}

function configProblems(config: ConfigRecord, section?: string): string[] {
  const problems: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    const name = sanitizeText(section ? `${section}.${key}` : key);
    if (!section && RUNNER_SECTION_KEYS.has(key)) {
      if (value === undefined) continue;
      if (isPlainObject(value)) problems.push(...configProblems(value, key));
      else problems.push(`"${name}" section: expected an object, got ${describeValue(value)}`);
      continue;
    }
    const kind = (section ? undefined : TOP_LEVEL_KEYS.get(key)) ?? SHARED_KEYS.get(key);
    if (!kind) {
      const hint = CONFIG_KEY_HINTS.get(key);
      problems.push(`unknown key "${name}"${hint ? ` (did you mean "${hint}"?)` : ''}`);
    } else if (value === undefined) {
      // A key left out, as in `{ timeout: process.env.CI ? 60 : undefined }`.
    } else if (!kind.accepts(value)) {
      problems.push(`"${name}": expected ${kind.expected}, got ${kind.secretEntries ? typeName(value) : describeValue(value)}`);
    } else if (kind.secretEntries) {
      for (const [entryName, entry] of Object.entries(value as ConfigRecord)) {
        if (!kind.secretEntries.accepts(entry)) {
          problems.push(`"${name}.${shownEnvName(entryName)}": expected ${kind.secretEntries.expected}, got ${typeName(entry)}`);
        } else if (!ENV_NAME.test(entryName)) {
          problems.push(`"${name}.${shownEnvName(entryName)}": expected the name of an environment variable`);
        }
      }
    }
  }
  return problems;
}

// Every key counts, also in the section of a runner that is not active: a setting that is dropped without an error
// makes a run look configured when it is not.
export function assertValidConfig(config: ConfigRecord, sourceName: string, version = ''): void {
  const problems = configProblems(config);
  if (!problems.length) return;
  const versionNote = version ? ` (targeted-mutation ${sanitizeText(version)})` : '';
  throw new Error(`Invalid configuration in ${sanitizeText(sourceName)}${versionNote}:\n${problems.map(problem => `  - ${problem}`).join('\n')}`);
}
