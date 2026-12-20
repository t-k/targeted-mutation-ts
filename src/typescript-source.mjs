// TypeScript 7.1 permits attributes on ambient modules. Distinct attribute sets give the same module pattern separate bindings.
export const ambientAttributes = Symbol('ambientAttributes');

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
  return [...entries].sort(([a], [b]) => a < b ? -1 : 1);
}

// Reparse only the two declaration forms the JavaScript compiler predates. Start from declaration nodes so comments,
// strings and JSX text cannot trigger a repair. Blanking keeps line breaks and UTF-16 positions intact. Callers still
// compute byte offsets and emit edits from the original input.
export function parseSourceFile(ts, file, source, parents = true, scriptKind) {
  const read = text => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, parents, scriptKind);
  const tree = read(source);
  // In 'import source from from\n"x"', automatic semicolon insertion lets older parsers accept the second 'from' as a module specifier.
  if (!tree.parseDiagnostics.length && !tree.statements.some(node =>
    ts.isImportDeclaration(node) && node.importClause?.name?.text === 'source' && node.moduleSpecifier.text === 'from' && ts.isIdentifier(node.moduleSpecifier))) return tree;

  const kind = ts.SyntaxKind;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, source);
  const attributes = new Map();
  const pieces = [];
  let last = 0;
  function blank(start, end) {
    pieces.push(source.slice(last, start), source.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' '));
    last = end;
  }

  for (const statement of tree.statements) {
    if (ts.isImportEqualsDeclaration(statement) || ts.isImportDeclaration(statement)) {
      // Only a single default binding can follow the source phase modifier. In particular, leave "import source from" alone.
      scanner.setTextPos(statement.getStart(tree));
      if (scanner.scan() !== kind.ImportKeyword || scanner.scan() !== kind.Identifier || scanner.getTokenText() !== 'source') continue;
      const start = scanner.getTokenStart();
      const end = scanner.getTextPos();
      const name = scanner.scan();
      if (name !== kind.Identifier && !(name > kind.LastReservedWord && name <= kind.LastKeyword)) continue;
      if (scanner.scan() === kind.FromKeyword && scanner.scan() === kind.StringLiteral) blank(start, end);
    } else if (ts.isModuleDeclaration(statement) && ts.isStringLiteral(statement.name) && !statement.body) {
      scanner.setTextPos(statement.name.end);
      if (scanner.scan() !== kind.WithKeyword) continue;
      const start = scanner.getTokenStart();
      const entries = readAttributes(scanner, kind);
      if (!entries) continue;
      attributes.set(statement.name.end, entries);
      blank(start, scanner.getTextPos());
    }
  }
  if (!last) return tree;
  pieces.push(source.slice(last));
  const parsed = read(pieces.join(''));
  if (attributes.size) parsed[ambientAttributes] = attributes;
  return parsed;
}
