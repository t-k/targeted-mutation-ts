import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const turbopackWarning = 'Turbopack may fail to resolve Next.js through the temporary copy’s symlinked node_modules.';
export const turbopackWorkaround = "Try next dev --webpack where supported, or set turbopack: { root: '/' } in next.config.";

function devCommands(text: string) {
  return text.match(/\bnext[ \t]+dev\b[^\n;&|"'\x60]*/g) ?? [];
}

export function usesTurbopack(next: unknown, scripts: string, config = '', errorEvidence = false): boolean {
  const major = Number(String(next).match(/\d+/)?.[0]);
  const configured = devCommands(config);
  const commands = configured.length ? configured : devCommands(scripts);
  const byDefault = major >= 16 || errorEvidence;
  if (!commands.length) return byDefault;
  return commands.some(command => !/\s--webpack\b/.test(command) &&
    (byDefault || /\s--turbo(?:pack)?\b/.test(command)));
}

type Selection = { runner?: 'playwright' | 'e2e'; config?: string };

function runnerConfig(root: string, project: string, { runner, config }: Selection) {
  const paths = config ? [resolve(root, config)] : (runner ? [runner] : ['playwright', 'e2e']).flatMap(name =>
    ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(ext => resolve(project, name + '.config.' + ext)));
  const path = paths.find(file => existsSync(file));
  try {
    return path ? readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(?<![:'"\x60])\/\/[^\n]*/g, '') : '';
  } catch {
    return '';
  }
}

export function browserStartupHints(root: string, project: string, output: string, startupTimeout = false, selection: Selection = {}): string[] {
  if (/No tests found|Project\(s\)\s+"[^"]+"\s+not found/i.test(output)) return [];
  const errorEvidence = /Turbopack (?:build (?:encountered|failed|error)|failed|error)|Could not find the Next\.js package|Filesystem root used for resolution/i.test(output);
  if (!startupTimeout && !errorEvidence) return [];
  const hint = [`${turbopackWarning} ${turbopackWorkaround}`];
  let next;
  const scripts: string[] = [];
  for (const dir of new Set([project, root])) {
    try {
      const manifest = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
      next ??= manifest.dependencies?.next ?? manifest.devDependencies?.next;
      scripts.push(...Object.values(manifest.scripts ?? {}).filter(value => typeof value === 'string'));
    } catch {
      // A workspace package may rely on the root manifest.
    }
  }
  return usesTurbopack(next, scripts.join('\n'), runnerConfig(root, project, selection), errorEvidence) ? hint : [];
}
