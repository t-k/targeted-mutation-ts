import { existsSync, readFileSync } from 'node:fs';
import { createRequire, enableCompileCache, getCompileCacheDir } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type ts from 'typescript';

export type TypeScriptApi = typeof ts;

const require = createRequire(import.meta.url);
const bundled = fileURLToPath(new URL('../build/typescript/', import.meta.url));
const compiler = existsSync(bundled + 'package.json') ? bundled : 'typescript';
const compilerManifest = compiler === bundled ? bundled + 'package.json' : 'typescript/package.json';
const cacheRoot = new URL('../build/typescript-cache/', import.meta.url);
const bytecode = fileURLToPath(new URL('bytecode/', cacheRoot));
const syntaxPath = fileURLToPath(new URL('../build/typescript-syntax/typescript-syntax.cjs', import.meta.url));
const [major, minor] = process.versions.node.split('.', 2).map(Number);
export const supportsPortableCompileCache = major >= 25 || (major === 24 && minor >= 12);
const preload = /^(?:-r.*|--(?:require|import|loader|experimental-loader|experimental-config-file|experimental-default-config-file)(?:=.*)?)$/;
let prepareOnLoad = false;
let compilerPath: string | undefined;
let projected: unknown;

export function enablePreparedTypeScript() {
  const environment = (process.env.NODE_OPTIONS ?? '').split(/\s+/).map(flag => flag.replace(/^["']|["']$/g, ''));
  prepareOnLoad = supportsPortableCompileCache && !Object.hasOwn(process.env, 'NODE_DISABLE_COMPILE_CACHE') &&
    !process.env.NODE_V8_COVERAGE && !process.permission && !getCompileCacheDir() &&
    ![...process.execArgv, ...environment].some(flag => preload.test(flag.replaceAll('_', '-')));
}

function activateCompileCache() {
  if (!existsSync(bytecode) || getCompileCacheDir() || require.cache[require.resolve(compiler)]) return;
  let metadata: { node?: string } | undefined;
  try {
    metadata = JSON.parse(readFileSync(new URL('engine.json', cacheRoot), 'utf8'));
  } catch {
    return;
  }
  if (metadata?.node !== process.version) return;
  enableCompileCache({ directory: bytecode, portable: true });
}

// An unbundled installation can resolve the project's TypeScript 7 package root, which only exports its version.
function requireCompilerApi() {
  const ts = require(compiler);
  if (typeof ts.createSourceFile === 'function') return ts;
  // Every TypeScript release, 7 included, exports its package.json.
  const { version } = require(compilerManifest);
  const location = dirname(require.resolve(compilerManifest));
  throw new Error(`targeted-mutation needs the JavaScript API of TypeScript 5.9 or 6, but its \`typescript\` dependency ` +
    `resolved to typescript@${version} at ${location}, which does not provide that API. Your project can keep ` +
    'TypeScript 7. Reinstall the npm package to restore the bundled TypeScript 6 compiler. ' +
    'Alternatively, install typescript@6 in the tool environment without changing your project.');
}

export function loadTypeScript() {
  if (prepareOnLoad) {
    prepareOnLoad = false;
    activateCompileCache();
  }
  return requireCompilerApi();
}

// A caller can declare its own structural view of the compiler as `Api`.
export function withTypeScriptSyntax<T, Api = TypeScriptApi>(read: (ts: Api) => T): T {
  compilerPath ??= require.resolve(compiler);
  if (!require.cache[compilerPath]) {
    try {
      if (projected === undefined) {
        const parser = existsSync(syntaxPath) ? require(syntaxPath) : null;
        projected = parser?.version === require(compilerManifest).version ? parser : null;
      }
      if (projected) return read(projected as Api);
    } catch (error) {
      if (error instanceof RangeError && error.message === 'Maximum call stack size exceeded') throw error;
      // The full compiler owns error recovery when the optional parser cannot complete.
      projected = null;
    }
  }
  return read(loadTypeScript());
}
