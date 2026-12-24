import { closeSync, constants, lstatSync, openSync, readlinkSync, statSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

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
    const linkTarget = resolve(dirname(path), readlinkSync(path));
    closeSync(openSync(linkTarget, 'wx'));
    unlinkSync(linkTarget);
  } else {
    closeSync(openSync(path, 'wx'));
    unlinkSync(path);
  }
}
