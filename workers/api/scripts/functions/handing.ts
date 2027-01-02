import { SyntaxKind, type Node } from 'typescript/ast'
import type { Checker, Project, Symbol as TsSymbol, Type as TsType } from 'typescript/sync'
import { is, unwrap, walk } from './ast.ts'

/** 2 つの型を比べるときに、プロパティを何段までたどるか。ストアをまとめたオブジェクトと、ストアのメンバーまでをたどる。 */
const DEPTH = 2

/** 値をその場で作る式の種類。渡す先の型は、`Resolver` がプロパティごとに調べる。 */
const MADE = new Set<SyntaxKind>([
  SyntaxKind.ObjectLiteralExpression, SyntaxKind.ArrayLiteralExpression, SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression,
  SyntaxKind.StringLiteral, SyntaxKind.NoSubstitutionTemplateLiteral, SyntaxKind.TemplateExpression, SyntaxKind.NumericLiteral, SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.TrueKeyword, SyntaxKind.FalseKeyword, SyntaxKind.NullKeyword, SyntaxKind.PrefixUnaryExpression,
])

/** 型の決まった場所に、ノードが渡す式。引数、プロパティの値、型を書いた変数の初期値、戻り値が当てはまる。 */
function givenBy(node: Node): Node[] {
  if (is(node, SyntaxKind.CallExpression) || is(node, SyntaxKind.NewExpression)) return [...(node.arguments ?? [])]
  if (is(node, SyntaxKind.PropertyAssignment)) return [node.initializer]
  if (is(node, SyntaxKind.ShorthandPropertyAssignment)) return [node.name]
  if (is(node, SyntaxKind.VariableDeclaration)) return node.type && node.initializer ? [node.initializer] : []
  if (is(node, SyntaxKind.ReturnStatement)) return node.expression ? [node.expression] : []
  if (is(node, SyntaxKind.ArrowFunction)) return is(node.body, SyntaxKind.Block) ? [] : [node.body]
  return []
}

/**
 * 値が別の型として渡される場所を調べて、2 つの型の同じ名前のメンバーを結び付ける。
 * `MemoryStore` として作った値を、`Store` を受け取る関数に渡すと、`Store` のメンバーを通して呼び出される。
 * この結び付きを使うと、`Store` のメンバーの実装として、`MemoryStore` のメンバーの実装を挙げられる。
 */
export class Handing {
  /** 呼び出しに使われるメンバーの ID と、渡される前の型にある同じ名前のメンバーの ID。 */
  readonly links = new Map<string, Set<string>>()
  private readonly checker: Checker
  private readonly membersOf: (symbol: TsSymbol) => string[] | undefined
  private readonly properties = new Map<unknown, Map<string, { symbol: TsSymbol; members: string[] }>>()
  private readonly compared = new Map<string, number>()

  /** `membersOf` は、対象のファイルが宣言したシンボルから、メンバーの ID を求める。ほかのシンボルでは undefined を返す。 */
  constructor({ checker }: Project, membersOf: (symbol: TsSymbol) => string[] | undefined) {
    this.checker = checker
    this.membersOf = membersOf
  }

  /** 型に含まれるオブジェクトの型。null と undefined は除き、ユニオン型は要素に分ける。 */
  private partsOf(type: TsType) {
    const given = this.checker.getNonNullableType(type)
    return (given.isUnionType() ? given.getTypes() : [given]).filter(part => part.isObjectType() || part.isIntersectionType())
  }

  /** 対象のファイルが宣言したプロパティ。 */
  private propertiesOf(type: TsType) {
    const known = this.properties.get(type.id)
    if (known) return known
    const found = new Map<string, { symbol: TsSymbol; members: string[] }>()
    for (const symbol of this.checker.getPropertiesOfType(type)) {
      const members = this.membersOf(symbol)
      if (members) found.set(symbol.name, { symbol, members })
    }
    this.properties.set(type.id, found)
    return found
  }

  /** 渡した値の型のメンバーと、受け取る側の型のメンバーを結び付ける。受け取る側がユニオン型のときは、代入できる要素だけを使う。代入できる要素がなければ、すべての要素を使う。 */
  private compare(given: TsType, expected: TsType, depth: number) {
    const parts = this.partsOf(expected)
    for (const from of this.partsOf(given)) {
      if (parts.some(to => to.id === from.id)) continue
      const taken = parts.length > 1 ? parts.filter(to => this.checker.isTypeAssignableTo(from, to)) : parts
      for (const to of taken.length ? taken : parts) {
        const key = `${from.id}:${to.id}`
        if ((this.compared.get(key) ?? 0) >= depth) continue
        this.compared.set(key, depth)
        const own = this.propertiesOf(from)
        for (const [name, property] of this.propertiesOf(to)) {
          const source = own.get(name)
          if (!source || source.symbol.id === property.symbol.id) continue
          for (const member of property.members) {
            const others = source.members.filter(id => !property.members.includes(id))
            if (others.length) this.links.set(member, new Set([...(this.links.get(member) ?? []), ...others]))
          }
          if (depth > 1) {
            const [a, b] = this.checker.getTypeOfSymbol([source.symbol, property.symbol])
            if (a && b) this.compare(a, b, depth - 1)
          }
        }
      }
    }
  }

  /** ファイルの中で、値が渡されるすべての場所を調べる。 */
  read(file: Node) {
    const values: Node[] = []
    walk(file, node => { values.push(...givenBy(node).filter(value => !MADE.has(unwrap(value).kind))) })
    if (!values.length) return
    const types = this.checker.getTypeAtLocation(values)
    values.forEach((value, i) => {
      const given = types[i]
      if (!given || !this.partsOf(given).some(part => this.propertiesOf(part).size)) return
      const expected = this.checker.getContextualType(value as Parameters<Checker['getContextualType']>[0])
      if (expected) this.compare(given, expected, DEPTH)
    })
  }
}
