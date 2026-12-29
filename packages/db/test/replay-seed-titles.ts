import ts from "typescript";

export function replaySeedTitles(source: string) {
  const seedSource = ts.createSourceFile("seed.integration.test.mjs", source, ts.ScriptTarget.Latest);
  const seedTitles = new Set<string>();
  for (const statement of seedSource.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const { expression, arguments: args } = statement.expression;
    // Credit only plain test(title, fn). Options can disable a test at runtime.
    if (!ts.isIdentifier(expression) || expression.text !== "test" || args.length !== 2) continue;
    const [title, fn] = args;
    if (title && ts.isStringLiteral(title) && fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
      seedTitles.add(title.text);
    }
  }
  return seedTitles;
}
