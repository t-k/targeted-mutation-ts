import { randomUUID } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';

export function writeAtomicJson(filePath: string, payload: unknown): void {
  const json = JSON.stringify(payload);
  const part = `${filePath}.${randomUUID()}.part`;
  try {
    writeFileSync(part, json, { flag: 'wx' });
    renameSync(part, filePath);
  } catch (error) {
    try {
      unlinkSync(part);
    } catch {
      // Preserve the original write or rename error.
    }
    throw error;
  }
}

