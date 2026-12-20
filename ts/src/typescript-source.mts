// Keep the phase and attributes on their declarations so binding checks and change detection can distinguish them.
export const declarationModifier = Symbol('declarationModifier');
const original = Symbol('original');

// A subsequent TSX or assignment repair must be able to parse the original declarations again.
export const unmaskedText = (tree: any): string => tree[original] ?? tree.text;

export function isImportSource(ts: any, node: any): boolean {
  return ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === 'source';
}

function readAttributes(scanner: any, kind: any): [string, string][] | undefined {
  if (scanner.scan() !== kind.OpenBraceToken) return;
  const entries = new Map<string, string>();
  let key = scanner.scan();
  while (key !== kind.CloseBraceToken) {
    if (key !== kind.StringLiteral && !scanner.isIdentifier() && !scanner.isReservedWord()) return;
    const name = scanner.getTokenValue();
    if (entries.has(name) || scanner.scan() !== kind.ColonToken || scanner.scan() !== kind.StringLiteral) return;
    entries.set(name, scanner.getTokenValue());
    // Ambient attributes follow type member syntax, including automatic semicolon insertion.
    key = scanner.scan();
    if (key === kind.CommaToken || key === kind.SemicolonToken) key = scanner.scan();
    else if (key !== kind.CloseBraceToken && !scanner.hasPrecedingLineBreak()) return;
  }
  return [...entries.keys()].sort().map((key): [string, string] => [key, entries.get(key)!]);
}

// Restrict recovery to declaration nodes so comments, strings and JSX text cannot trigger a rewrite.
// Blanking preserves line breaks and UTF-16 positions. Callers compute byte offsets and emit edits from the original input.
export function parseSourceFile(ts: any, file: string, source: string, parents: boolean = true, scriptKind?: number): any {
  const read = (text: string): any => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, parents, scriptKind);
  const tree = read(source);
  const stringModule = (node: any): boolean => ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name);
  const members = (node: any): any[] | undefined => stringModule(node) ? node.body?.statements : undefined;
  // In 'import source from from\n"x"', automatic semicolon insertion lets older parsers accept the second 'from' as a module specifier.
  const ambiguous = (node: any): boolean => ts.isImportDeclaration(node) && node.importClause?.name?.text === 'source' && ts.isIdentifier(node.moduleSpecifier);
  if (!tree.parseDiagnostics.length && !tree.statements.some((node: any) => ambiguous(node) || members(node)?.some(ambiguous))) return tree;

  const kind = ts.SyntaxKind;
  let scanError: boolean | undefined;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, source, () => { scanError = true; });
  const modifiers = new Map<number, any>();
  const pieces: string[] = [];
  let last = 0;
  function blank(start: number, end: number): void {
    pieces.push(source.slice(last, start), source.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' '));
    last = end;
  }

  function sourceImport(statement: any): void {
    if (!ts.isImportEqualsDeclaration(statement) && !ts.isImportDeclaration(statement)) return;
    const position = statement.getStart(tree);
    scanner.setTextPos(position);
    if (scanner.scan() !== kind.ImportKeyword) return;
    scanner.scan();
    if (scanner.getTokenText() !== 'source') return;
    const start = scanner.getTokenStart();
    const end = scanner.getTextPos();
    // Only a single default binding can follow the source phase modifier. Leave "import source from" alone.
    scanner.scan();
    if (!scanner.isIdentifier() || scanner.scan() !== kind.FromKeyword || scanner.scan() !== kind.StringLiteral) return;
    modifiers.set(position, 'source');
    blank(start, end);
  }

  function moduleAttributes(statement: any): void {
    const pattern = statement.name.text;
    if (pattern.indexOf('*') < 0 || pattern.indexOf('*') !== pattern.lastIndexOf('*')) return;
    scanner.setTextPos(statement.name.end);
    scanError = false;
    scanner.scan();
    if (scanner.getTokenText() !== 'with') return;
    const start = scanner.getTokenStart();
    const entries = readAttributes(scanner, kind);
    if (scanError || !entries) return;
    const end = scanner.getTextPos();
    // A line break inside the attributes cannot terminate a shorthand declaration after the closing brace.
    const next = scanner.scan();
    if (![kind.OpenBraceToken, kind.SemicolonToken, kind.EndOfFileToken].includes(next) && !scanner.hasPrecedingLineBreak()) return;
    if (entries.length) modifiers.set(statement.getStart(tree), entries);
    blank(start, end);
  }

  for (const node of tree.statements) {
    // TypeScript 6 parses the module body (or the next declaration after a line break) as the body of a 'with' statement.
    const afterAttributes = ts.isWithStatement(node) && node.getStart(tree) < last;
    const statement = afterAttributes ? node.statement : node;
    if (afterAttributes && ts.isBlock(statement)) statement.statements.forEach(sourceImport);
    else if (stringModule(statement)) {
      if (statement.body) members(statement)?.forEach(sourceImport);
      else moduleAttributes(statement);
    } else sourceImport(statement);
  }
  if (!last) return tree;
  pieces.push(source.slice(last));
  const parsed = read(pieces.join(''));
  parsed[original] = source;
  function annotate(statement: any): void {
    const modifier = modifiers.get(statement.getStart(parsed));
    if (modifier) statement[declarationModifier] = modifier;
  }
  for (const statement of parsed.statements) {
    annotate(statement);
    members(statement)?.forEach(annotate);
  }
  return parsed;
}
