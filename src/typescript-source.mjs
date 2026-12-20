// Keep the phase and attributes on their declarations so binding checks and change detection can distinguish them.
export const declarationModifier = Symbol('declarationModifier');
const original = Symbol('original');

// A subsequent TSX or assignment repair must be able to parse the original declarations again.
export const unmaskedText = tree => tree[original] ?? tree.text;

export function isImportSource(ts, node) {
  return ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === 'source';
}

function readAttributes(scanner, kind) {
  if (scanner.scan() !== kind.OpenBraceToken) return;
  const entries = new Map();
  let token = scanner.scan();
  while (token !== kind.CloseBraceToken) {
    if (token !== kind.StringLiteral && token !== kind.Identifier && !(token >= kind.FirstKeyword && token <= kind.LastKeyword)) return;
    const key = scanner.getTokenValue();
    if (entries.has(key) || scanner.scan() !== kind.ColonToken || scanner.scan() !== kind.StringLiteral) return;
    entries.set(key, scanner.getTokenValue());
    token = scanner.scan();
    if (token === kind.CommaToken) token = scanner.scan();
    else if (token !== kind.CloseBraceToken) return;
  }
  return [...entries.keys()].sort().map(key => [key, entries.get(key)]);
}

// Restrict recovery to declaration nodes so comments, strings and JSX text cannot trigger a rewrite.
// Blanking preserves line breaks and UTF-16 positions. Callers compute byte offsets and emit edits from the original input.
export function parseSourceFile(ts, file, source, parents = true, scriptKind) {
  const read = text => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, parents, scriptKind);
  const tree = read(source);
  // In 'import source from from\n"x"', automatic semicolon insertion lets older parsers accept the second 'from' as a module specifier.
  if (!tree.parseDiagnostics.length && !tree.statements.some(node =>
    ts.isImportDeclaration(node) && node.importClause?.name?.text === 'source' && node.moduleSpecifier.text === 'from' && ts.isIdentifier(node.moduleSpecifier))) return tree;

  const kind = ts.SyntaxKind;
  let scanError;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, source, () => { scanError = true; });
  const modifiers = new Map();
  const pieces = [];
  let last = 0;
  function blank(start, end) {
    pieces.push(source.slice(last, start), source.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' '));
    last = end;
  }

  for (const node of tree.statements) {
    // Without a semicolon, TypeScript 6 can parse the next declaration as the body of the preceding 'with'.
    const statement = ts.isWithStatement(node) && node.getStart(tree) < last ? node.statement : node;
    if (ts.isImportEqualsDeclaration(statement) || ts.isImportDeclaration(statement)) {
      // Only a single default binding can follow the source phase modifier. In particular, leave "import source from" alone.
      scanner.setTextPos(statement.getStart(tree));
      if (scanner.scan() !== kind.ImportKeyword || scanner.scan() !== kind.Identifier || scanner.getTokenText() !== 'source') continue;
      const start = scanner.getTokenStart();
      const end = scanner.getTextPos();
      const name = scanner.scan();
      if (name !== kind.Identifier && !(name > kind.LastReservedWord && name <= kind.LastKeyword)) continue;
      if (scanner.scan() !== kind.FromKeyword || scanner.scan() !== kind.StringLiteral) continue;
      modifiers.set(statement.getStart(tree), 'source');
      blank(start, end);
    } else if (ts.isModuleDeclaration(statement) && ts.isStringLiteral(statement.name) && !statement.body) {
      scanner.setTextPos(statement.name.end);
      scanError = false;
      if (scanner.scan() !== kind.WithKeyword || scanner.getTokenText() !== 'with') continue;
      const start = scanner.getTokenStart();
      const entries = readAttributes(scanner, kind);
      if (scanError || !entries) continue;
      if (entries.length) modifiers.set(statement.getStart(tree), entries);
      blank(start, scanner.getTextPos());
    }
  }
  if (!last) return tree;
  pieces.push(source.slice(last));
  const parsed = read(pieces.join(''));
  parsed[original] = source;
  for (const statement of parsed.statements) {
    const modifier = modifiers.get(statement.getStart(parsed));
    if (modifier) statement[declarationModifier] = modifier;
  }
  return parsed;
}
