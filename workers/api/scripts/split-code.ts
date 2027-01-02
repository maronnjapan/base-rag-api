// TypeScript 7 の typescript パッケージは、構文木を作る API を公開していない。分割には 5 系を使う。
import ts from 'typescript-v5'

/**
 * ソースコードとテストコードを、トップレベルの宣言ごとに分割する（SPEC §12）。大きなクラスは、メンバーごとに分割する。
 * `extracted` は、関数ごとに登録する関数の、最初の行である。同じ関数を 2 回登録しないように、結果から除く。
 */
export function splitCode(path: string, text: string, extracted: ReadonlySet<number> = new Set()) {
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const startLine = (node: ts.Node) => ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
  return ast.statements.filter(node => !ts.isFunctionDeclaration(node) || !extracted.has(startLine(node))).flatMap(node =>
    ts.isClassDeclaration(node) && node.getWidth(ast) > 1800 && node.members.length
      ? node.members.map(member => `// Class: ${node.name?.text ?? 'anonymous'}\n${member.getFullText(ast)}`)
      : [node.getFullText(ast)])
}
