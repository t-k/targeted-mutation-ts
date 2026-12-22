import type ts from 'typescript';
import { loadTypeScript, type TypeScriptApi } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';

function looksLikeSql(text: string): boolean {
  const sql = text.replace(/^[\s(]+/, '');
  if (/^where\b/i.test(sql)) return /[<>=]|\b(?:in|is|like|between|exists)\b/i.test(sql);
  if (/^update\b/i.test(sql)) return /\bset\b/i.test(sql);
  if (/^delete\s+from\b/i.test(sql)) return true;
  if (!/^(?:select|with)\b/i.test(sql)) return false;
  return /\bwhere\b/i.test(sql) || (/\bfrom\b/i.test(sql) &&
    (/[*(,]/.test(sql) || /^select\s+[\w.]+\s+from\s+/i.test(sql)));
}

// Report a changed literal segment once per template. Interpolation expressions are ordinary JS mutation sites.
export function uncheckedSqlLines(file: string, text: string, selected: (line: number) => boolean, dialect?: string): number[] {
  if (!text.includes('`') || !/\b(?:select|where|update|delete)\b/i.test(text)) return [];
  const ts: TypeScriptApi = loadTypeScript();
  const kind = dialect === 'tsx' ? ts.ScriptKind.TSX : dialect === 'ts' ? ts.ScriptKind.TS : undefined;
  const tree = parseSourceFile(ts, file, text, false, kind);
  const lines = new Set<number>();
  function inspect(parts: ts.TemplateLiteralLikeNode[]): void {
    if (!looksLikeSql(parts.map(part => part.text).join('?'))) return;
    for (const part of parts) {
      const start = part.getStart(tree);
      const first = tree.getLineAndCharacterOfPosition(start).line + 1;
      const raw = text.slice(start + 1, part.end - (text[part.end - 1] === '`' ? 1 : 2));
      const segments = raw.split(/\r\n|[\r\n\u2028\u2029]/);
      for (const [index, segment] of segments.entries()) {
        if (segment.trim() && selected(first + index)) {
          lines.add(first + index);
          return;
        }
      }
    }
  }
  const pending: ts.Node[] = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (ts.isTypeNode(node)) continue;
    if (ts.isNoSubstitutionTemplateLiteral(node)) inspect([node]);
    else if (ts.isTemplateExpression(node)) inspect([node.head, ...node.templateSpans.map(span => span.literal)]);
    ts.forEachChild(node, child => { pending.push(child); });
  }
  return [...lines].sort((a, b) => a - b);
}
