import { SyntaxKind, type Node, type SourceFile } from 'typescript/ast'

/** 子のノードを、種類を問わず名前で読めるようにしたノード。公開されている型は種類ごとに分かれていて、構文木をたどる処理には細かすぎる。 */
export type AnyNode = Node & Record<string, any>

/** `is` で種類を確かめたノード。`KIND` は型だけにあり、確かめていないノードと区別するために使う。 */
declare const KIND: unique symbol
export const is = <K extends SyntaxKind>(node: Node | undefined, kind: K): node is AnyNode & { [KIND]: K } => node !== undefined && node.kind === kind
export const any = (node: Node) => node as AnyNode

/** ファイルの中の位置がある行。最初の行は 1 である。 */
const lineAt = (file: SourceFile, offset: number) => file.getLineAndCharacterOfPosition(offset).line + 1

/** ノードの最初の行。前に付いたコメントは含めない。 */
export const startLine = (file: SourceFile, node: Node) => lineAt(file, node.getStart(file))

/** ノードの最後の行。 */
export const endLine = (file: SourceFile, node: Node) => lineAt(file, Math.max(node.getStart(file), node.end - 1))

/** ノードが行の先頭から始まっているか。 */
export const startsLine = (file: SourceFile, node: Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).character === 0

/** 式を包んでいるだけで、実行される内容を変えないノードの種類。 */
const WRAPPERS = new Set<SyntaxKind>([
  SyntaxKind.ParenthesizedExpression, SyntaxKind.AwaitExpression, SyntaxKind.AsExpression,
  SyntaxKind.NonNullExpression, SyntaxKind.SatisfiesExpression, SyntaxKind.TypeAssertionExpression,
])

/** かっこ、`await`、`as`、`!`、`satisfies` を外した式。 */
export function unwrap(node: Node): Node {
  let current = node
  while (WRAPPERS.has(current.kind)) current = any(current).expression
  return current
}

/** 自分の本体を持つノードの種類。本体のコードは、書いてある場所では実行されない。 */
const FUNCTION_LIKE = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration, SyntaxKind.FunctionExpression, SyntaxKind.ArrowFunction, SyntaxKind.MethodDeclaration,
  SyntaxKind.GetAccessor, SyntaxKind.SetAccessor, SyntaxKind.Constructor, SyntaxKind.ClassDeclaration, SyntaxKind.ClassExpression,
])
export const isFunctionLike = (node: Node) => FUNCTION_LIKE.has(node.kind)

/** 呼び出すと実行される関数か。アクセサー、コンストラクター、クラスは含めない。 */
export const isFunctionValue = (node: Node) =>
  is(node, SyntaxKind.FunctionDeclaration) || is(node, SyntaxKind.FunctionExpression) || is(node, SyntaxKind.ArrowFunction) || is(node, SyntaxKind.MethodDeclaration)

/**
 * 値になる可能性がある式。`a ?? b` と `a || b` は両方、`a && b` は右、`c ? a : b` は 2 つの分岐、
 * `f.bind(…)` は `f` になる。ほかの式は、その式だけを返す。
 */
export function choicesOf(node: Node): Node[] {
  const value = unwrap(node)
  if (is(value, SyntaxKind.ConditionalExpression)) return [...choicesOf(value.whenTrue), ...choicesOf(value.whenFalse)]
  if (is(value, SyntaxKind.BinaryExpression)) {
    const operator: SyntaxKind = value.operatorToken.kind
    if (operator === SyntaxKind.QuestionQuestionToken || operator === SyntaxKind.BarBarToken) return [...choicesOf(value.left), ...choicesOf(value.right)]
    if (operator === SyntaxKind.AmpersandAmpersandToken) return choicesOf(value.right)
  }
  const callee = is(value, SyntaxKind.CallExpression) ? unwrap(value.expression) : undefined
  if (is(callee, SyntaxKind.PropertyAccessExpression) && nameOf(callee.name) === 'bind') return choicesOf(callee.expression)
  return [value]
}

/** 呼び出される式。JSX の要素では、表示するコンポーネントになる。HTML の要素と、呼び出しではないノードでは undefined になる。 */
export function calleeOf(node: Node): Node | undefined {
  if (is(node, SyntaxKind.CallExpression)) return unwrap(node.expression)
  if (!is(node, SyntaxKind.JsxOpeningElement) && !is(node, SyntaxKind.JsxSelfClosingElement)) return undefined
  const tag: Node = node.tagName
  if (is(tag, SyntaxKind.Identifier)) return /^[a-z]/.test(tag.text) ? undefined : tag
  return is(tag, SyntaxKind.PropertyAccessExpression) ? tag : undefined
}

/** 呼び出しで渡す式。JSX の要素では、属性の値になる。 */
export function argumentsOf(call: Node): Node[] {
  if (is(call, SyntaxKind.CallExpression)) return [...call.arguments]
  return any(call).attributes.properties.flatMap((attribute: AnyNode) => {
    if (is(attribute, SyntaxKind.JsxSpreadAttribute)) return [attribute.expression]
    const value: Node | undefined = attribute.initializer
    return is(value, SyntaxKind.JsxExpression) && value.expression ? [value.expression] : []
  })
}

/** ノードとその下のすべてのノードを、深さ優先で調べる。`visit` が false を返したノードの下は調べない。 */
export function walk(node: Node, visit: (node: Node) => boolean | void) {
  if (visit(node) === false) return
  node.forEachChild(child => { walk(child, visit) })
}

/** 文字列リテラルか、式を埋め込んでいないテンプレートの文字列。ほかのノードでは undefined になる。 */
export function stringOf(node: Node | undefined): string | undefined {
  return is(node, SyntaxKind.StringLiteral) || is(node, SyntaxKind.NoSubstitutionTemplateLiteral) ? node.text : undefined
}

/** 識別子、プライベートな名前、文字列で書いた名前。ほかのノードでは undefined になる。 */
export function nameOf(node: Node | undefined): string | undefined {
  return is(node, SyntaxKind.Identifier) || is(node, SyntaxKind.PrivateIdentifier) ? node.text : stringOf(node)
}
