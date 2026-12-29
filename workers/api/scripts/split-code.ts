// TypeScript 7 の typescript パッケージは、構文木を作る API を公開していない。分割には 5 系を使う。
import ts from 'typescript-v5'

/** ソースコードとテストコードを、トップレベルの宣言ごとに分割する（SPEC §12）。大きなクラスは、メンバーごとに分割する。 */
export function splitCode(path: string, text: string) {
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return ast.statements.flatMap(node =>
    ts.isClassDeclaration(node) && node.getWidth(ast) > 1800 && node.members.length
      ? node.members.map(member => `// Class: ${node.name?.text ?? 'anonymous'}\n${member.getFullText(ast)}`)
      : [node.getFullText(ast)])
}
