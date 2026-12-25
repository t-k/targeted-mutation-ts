import { loadTypeScript } from './typescript-compiler.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const turbopackWarning = 'Turbopack may fail to resolve Next.js through the temporary copy’s symlinked node_modules.';
export const turbopackWorkaround = "Try next dev --webpack where supported, or set turbopack: { root: '/' } in next.config.";

function devCommands(text: string) {
  return text.match(/\bnext[ \t]+dev\b[^\n;&|"'\x60]*/g) ?? [];
}

function hasTurbopackRoot(dir: string) {
  for (const ext of ['js', 'mjs', 'cjs', 'ts']) {
    const file = resolve(dir, 'next.config.' + ext);
    if (!existsSync(file)) continue;
    let source;
    try { source = readFileSync(file, 'utf8'); } catch { continue; }
    const ts: typeof import('typescript') = loadTypeScript();
    function property(value: import('typescript').Expression | undefined, key: string) {
      if (!value || !ts.isObjectLiteralExpression(value)) return;
      for (const member of [...value.properties].reverse()) {
        if (!member.name || ts.isComputedPropertyName(member.name)) return;
        if (member.name.getText().replace(/['"]/g, '') === key) {
          return ts.isPropertyAssignment(member) ? member.initializer : undefined;
        }
      }
    }
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const constants = new Map<string, import('typescript').Expression>();
    function unwrap(value: import('typescript').Expression | undefined) {
      while (value && (ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value))) value = value.expression;
      return value;
    }
    function invalidateWrites(node: import('typescript').Node): void {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        let target = unwrap(node.left);
        while (target && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) {
          target = unwrap(target.expression);
        }
        if (target && ts.isIdentifier(target)) constants.delete(target.text);
      }
      ts.forEachChild(node, invalidateWrites);
    }
    for (const statement of parsed.statements) {
      if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
        for (const { name, initializer } of statement.declarationList.declarations) {
          if (ts.isIdentifier(name) && initializer) constants.set(name.text, initializer);
        }
      }
    }
    if (constants.size) invalidateWrites(parsed);
    for (const statement of parsed.statements) {
      const expr = ts.isExpressionStatement(statement) ? statement.expression : undefined;
      const config = ts.isExportAssignment(statement) ? statement.expression
        : expr && ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          expr.left.getText() === 'module.exports' ? expr.right : undefined;
      const exported = unwrap(config);
      const value = exported && ts.isIdentifier(exported) ? unwrap(constants.get(exported.text)) : exported;
      const root = property(property(value, 'turbopack'), 'root');
      if (root && ts.isStringLiteral(root) && root.text === '/') return true;
    }
  }
  return false;
}

export function usesTurbopack(next: unknown, scripts: Record<string, unknown> | string, config = '', errorEvidence = false, dirs: string[] = []): boolean {
  const major = Number(String(next).match(/\d+/)?.[0]);
  const normalized = config.replace(/\[\s*(?:['"`][^'"`]*['"`]\s*(?:,\s*)?)+\]/g, array =>
    '"' + [...array.matchAll(/['"`]([^'"`]*)['"`]/g)].map(match => match[1]).join(' ') + '"')
    .replace(/\b(?:command|executable)['"]?\s*:\s*['"`]([^'"`]+)['"`]\s*,\s*(?:['"]?[\w$]+['"]?\s*:\s*(?:['"`][^'"`]*['"`]|[\w$.]+)\s*,\s*)*?['"]?args['"]?\s*:\s*"([^"]*)"/g, '"$1 $2"');
  function expand(text: string, visiting = new Set<string>()): string[] {
    const commands = [...devCommands(text)];
    if (typeof scripts === 'string') return commands;
    for (const [, name, args] of text.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:--filter(?:=|\s+)\S+\s+)?(?:run\s+)?([\w:.-]+)([^\n;&|"'\x60]*)/g)) {
      const script = scripts[name];
      if (typeof script !== 'string' || visiting.has(name)) continue;
      visiting.add(name);
      commands.push(...expand(script + args, visiting));
      visiting.delete(name);
    }
    return commands;
  }
  const commands = expand(normalized);
  if (!commands.length) {
    const fallback = typeof scripts === 'string' ? scripts : Object.values(scripts).filter(value => typeof value === 'string').join('\n');
    commands.push(...devCommands(fallback));
  }
  if (!errorEvidence && dirs.some(hasTurbopackRoot)) return false;
  const byDefault = major >= 16 || errorEvidence;
  if (!commands.length) return byDefault;
  return commands.some(command => !/\s--webpack\b/.test(command) &&
    (byDefault || /\s--turbo(?:pack)?\b/.test(command)));
}

type Selection = { runner?: 'playwright' | 'e2e'; config?: string };

export function runnerConfig(root: string, project: string, { runner, config }: Selection) {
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
  const scripts: Record<string, unknown> = {};
  const dirs = [...new Set([project, root])];
  for (const dir of dirs) {
    try {
      const manifest = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
      next ??= manifest.dependencies?.next ?? manifest.devDependencies?.next;
      for (const [name, script] of Object.entries(manifest.scripts ?? {})) scripts[name] ??= script;
    } catch {
      // A workspace package may rely on the root manifest.
    }
  }
  return usesTurbopack(next, scripts, runnerConfig(root, project, selection), errorEvidence, dirs) ? hint : [];
}
