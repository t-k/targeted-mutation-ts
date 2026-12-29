import { closeSync, constants, existsSync, lstatSync, openSync, readlinkSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';

export const PROTECTED_OUTPUT_NAME_RE = /^(?:tmt\.toml|package\.json|package-lock\.json|tsconfig(?:\.[^.]+)?\.json|targeted-mutation\.config\.(?:json|mjs)|vitest\.workspace\.(?:[cm]?[jt]s|json)|(?:vite|vitest|playwright|e2e)(?:\.[^.]+)*\.config\.[cm]?[jt]s)$/i;
export const SOURCE_OR_TEST_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
export const pathKey = (path: string): string => process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
// Let the OS follow directory links before "..". Keep the final entry distinct for baseline refresh.
export const canonicalEntry = (filePath: string): string => {
  const tail = [basename(filePath)];
  let cursor = dirname(filePath);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return resolve(filePath);
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  return resolve(realpathSync.native(cursor), ...tail);
};

// Follow final links even when the destination does not exist yet. Keep each entry
// so the checkpoint excludes the same links before and after creating the output.
function outputTarget(filePath: string, keys?: Set<string>): string {
  let entry = canonicalEntry(filePath);
  for (let depth = 0; ; depth++) {
    keys?.add(`path:${pathKey(entry)}`);
    if (!lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) return entry;
    if (depth >= 40) throw new Error(`Too many symbolic links: ${filePath}`);
    const target = readlinkSync(entry);
    entry = canonicalEntry(isAbsolute(target) ? target : dirname(entry) + sep + target);
  }
}

export function canonicalOutputKeys(filePath: string): Set<string> {
  const st = statSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (st && !st.isFile()) {
    // Linux process substitution can stat /dev/fd/N but cannot resolve pipe:[N].
    let path = filePath;
    try {
      path = realpathSync.native(filePath);
    } catch (error) {
      if (st.isDirectory()) throw error;
    }
    return new Set([`path:${pathKey(path)}`]);
  }
  const keys = new Set<string>();
  outputTarget(filePath, keys);
  if (st) keys.add(`ino:${st.dev}:${st.ino}`);
  return keys;
}

// Throws if the file at `path` cannot be written, and changes nothing. Asked for every output before the first one is
// written, it keeps a run that fails for the second output from leaving the first one behind.
export function assertWritable(path: string): void {
  const target = statSync(path, { throwIfNoEntry: false });
  if (target?.isDirectory()) throw new Error(`EISDIR: illegal operation on a directory, open '${path}'`);
  if (target) {
    // Opening a pipe or a device can wait or have an effect, so only writing tells there.
    if (target.isFile()) closeSync(openSync(path, constants.O_WRONLY));
  } else if (lstatSync(path, { throwIfNoEntry: false })) {
    // Dangling symlink: probe the resolved target exclusively so a concurrently created file is never deleted.
    const linkTarget = outputTarget(path);
    closeSync(openSync(linkTarget, 'wx'));
    unlinkSync(linkTarget);
  } else {
    closeSync(openSync(path, 'wx'));
    unlinkSync(path);
  }
}
