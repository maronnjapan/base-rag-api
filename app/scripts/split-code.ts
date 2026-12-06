import ts from 'typescript'

/** ソースコードとテストコードをトップレベルの宣言ごとに分割する (SPEC §12)。大きなクラスはメンバー単位にする。 */
export function splitCode(path: string, text: string) {
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return ast.statements.flatMap(node =>
    ts.isClassDeclaration(node) && node.getWidth(ast) > 1800 && node.members.length
      ? node.members.map(member => `// Class: ${node.name?.text ?? 'anonymous'}\n${member.getFullText(ast)}`)
      : [node.getFullText(ast)])
}
