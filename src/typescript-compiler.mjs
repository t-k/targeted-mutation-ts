import { existsSync, readFileSync } from 'node:fs';
import { createRequire, enableCompileCache, getCompileCacheDir } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const cacheRoot = new URL('../build/typescript-cache/', import.meta.url);
const bytecode = fileURLToPath(new URL('bytecode/', cacheRoot));
const syntaxPath = fileURLToPath(new URL('../build/typescript-syntax/typescript-syntax.cjs', import.meta.url));
const [major, minor] = process.versions.node.split('.', 2).map(Number);
export const supportsPortableCompileCache = major >= 25 || (major === 24 && minor >= 12);
const preload = /^(?:-r.*|--(?:require|import|loader|experimental-loader|experimental-config-file|experimental-default-config-file)(?:=.*)?)$/;
let prepareOnLoad = false;
let compilerPath;
let projected;

export function enablePreparedTypeScript() {
  const environment = (process.env.NODE_OPTIONS ?? '').split(/\s+/).map(flag => flag.replace(/^["']|["']$/g, ''));
  prepareOnLoad = supportsPortableCompileCache && !Object.hasOwn(process.env, 'NODE_DISABLE_COMPILE_CACHE') &&
    !process.env.NODE_V8_COVERAGE && !process.permission && !getCompileCacheDir() &&
    ![...process.execArgv, ...environment].some(flag => preload.test(flag.replaceAll('_', '-')));
}

function activateCompileCache() {
  if (!existsSync(bytecode) || getCompileCacheDir() || require.cache[require.resolve('typescript')]) return;
  let metadata;
  try {
    metadata = JSON.parse(readFileSync(new URL('engine.json', cacheRoot), 'utf8'));
  } catch {
    return;
  }
  if (metadata?.node !== process.version) return;
  enableCompileCache({ directory: bytecode, portable: true });
}

// TypeScript 7 publishes `typescript` without the JavaScript compiler API: the package root exports only `version`. An
// override that forces one TypeScript release on every package can hand it to the tool, which then fails far from the
// cause. Explain the cause where the package is loaded.
function requireCompilerApi() {
  const ts = require('typescript');
  if (typeof ts?.createSourceFile === 'function') return ts;
  let found = `version ${typeof ts?.version === 'string' ? ts.version : 'unknown'}`;
  let location = require.resolve('typescript');
  try {
    const manifestPath = require.resolve('typescript/package.json');
    found = String(JSON.parse(readFileSync(manifestPath, 'utf8')).version);
    location = dirname(manifestPath);
  } catch {
    // The version that `typescript` exports is the best remaining description.
  }
  throw new Error(`targeted-mutation needs the JavaScript API of TypeScript 5.9 or 6, but its \`typescript\` dependency ` +
    `resolved to typescript@${found} at ${location}, which does not provide that API. Your project can keep ` +
    'TypeScript 7: targeted-mutation installs its own TypeScript 6 unless an override replaces it. Exempt targeted-mutation ' +
    'from any override of `typescript` (see "TypeScript 7" in the README).');
}

export function loadTypeScript() {
  if (prepareOnLoad) {
    prepareOnLoad = false;
    activateCompileCache();
  }
  return requireCompilerApi();
}

export function withTypeScriptSyntax(read) {
  compilerPath ??= require.resolve('typescript');
  if (!require.cache[compilerPath]) {
    try {
      if (projected === undefined) {
        const parser = existsSync(syntaxPath) ? require(syntaxPath) : null;
        projected = parser?.version === require('typescript/package.json').version ? parser : null;
      }
      if (projected) return read(projected);
    } catch (error) {
      if (error instanceof RangeError && error.message === 'Maximum call stack size exceeded') throw error;
      // The full compiler owns error recovery when the optional parser cannot complete.
      projected = null;
    }
  }
  return read(loadTypeScript());
}
