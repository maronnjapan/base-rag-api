import { SyntaxKind, type Node, type SourceFile } from 'typescript/ast'
import { any, argumentsOf, calleeOf, choicesOf, endLine, is, isFunctionLike, isFunctionValue, nameOf, startLine, startsLine, walk } from './ast.ts'
import type { Callee, Resolution } from './resolver.ts'

/** 行になる関数の宣言。トップレベルにあり、行の先頭から始まる、名前の付いた `function` が当てはまる。オーバーロードでは、シグネチャの宣言も含む。 */
export function functionsIn(file: SourceFile) {
  const found = new Map<string, Node[]>()
  for (const statement of file.statements as readonly Node[]) {
    if (!is(statement, SyntaxKind.FunctionDeclaration) || !startsLine(file, statement)) continue
    const name = nameOf(statement.name)
    const modifiers: SyntaxKind[] = (statement.modifiers ?? []).map(({ kind }: Node) => kind)
    if (name === undefined || modifiers.includes(SyntaxKind.DefaultKeyword) || modifiers.includes(SyntaxKind.DeclareKeyword)) continue
    found.set(name, [...(found.get(name) ?? []), statement])
  }
  return found
}

/** 呼び出されるものの ID を、コードの順に、重複を除いて集める。行にならない関数は、`inside` で中の呼び出しに置き換える。 */
const idsOf = (callees: Callee[], inside: (definition: Node) => string[]) => callees.flatMap(callee => typeof callee === 'string' ? [callee] : inside(callee))

/** 宣言が呼び出すか、値として渡す関数とメンバーの ID。宣言の中で定義した関数と、宣言が使う、行にならない関数の中も調べる。 */
export function relationsOf(declaration: Node, resolution: Resolution, seen = new Set<Node>()): string[] {
  seen.add(declaration)
  const contains = (node: Node) => {
    for (let current: Node | undefined = node; current; current = current.parent) if (current === declaration) return true
    return false
  }
  const found: string[] = []
  walk(declaration, node => {
    found.push(...idsOf([...(resolution.calls.get(node) ?? []), ...(resolution.references.get(node) ?? [])],
      definition => seen.has(definition) || contains(definition) ? [] : relationsOf(definition, resolution, seen)))
  })
  return [...new Set(found)]
}

/** 関数を実行したときに呼び出される、関数とメンバーの ID。関数の中で定義しただけで、呼び出していない関数の中は含めない。 */
function callsWhenRun(definition: Node, resolution: Resolution, seen: Set<Node>): string[] {
  seen.add(definition)
  const found: string[] = []
  walk(definition, node => {
    if (node !== definition && isFunctionLike(node)) return false
    const callee = calleeOf(node)
    if (!callee) return true
    // 書いた場所で呼び出している関数。`(async () => { … })()` が当てはまる。
    if (isFunctionLike(callee) && !seen.has(callee)) found.push(...callsWhenRun(callee, resolution, seen))
    found.push(...callsOf(resolution.calls.get(node) ?? [], resolution, seen))
    if (resolution.iterations.has(node)) for (const argument of argumentsOf(node)) found.push(...callsOfValue(argument, resolution, seen))
    return true
  })
  return [...new Set(found)]
}

const callsOf = (callees: Callee[], resolution: Resolution, seen: Set<Node>) =>
  idsOf(callees, definition => seen.has(definition) ? [] : callsWhenRun(definition, resolution, seen))

/** 値として書いた関数を呼び出したときに、呼び出される関数とメンバーの ID。 */
const callsOfValue = (value: Node, resolution: Resolution, seen: Set<Node>) =>
  choicesOf(value).flatMap(choice => callsOf(isFunctionValue(choice) ? [choice] : resolution.references.get(choice) ?? [], resolution, seen))

/** 型のメンバーを実装している場所。 */
export interface Implementation { id: string; members: string[]; start: number; end: number; calls: string[] }

/** 実装を書いた、トップレベルの宣言の名前。変数に入れたオブジェクトでは、変数の名前になる。 */
function ownerOf(node: Node): string | undefined {
  let top = node
  while (top.parent && !is(top.parent, SyntaxKind.SourceFile)) top = top.parent
  if (!is(top, SyntaxKind.VariableStatement)) return nameOf(any(top).name)
  return nameOf(top.declarationList.declarations.find(({ pos, end }: Node) => pos <= node.pos && end >= node.end)?.name)
}

/**
 * ファイルの中で、型のメンバーを実装している場所。ID は `<ファイル>#<トップレベルの宣言>/<型>.<メンバー>` で、行が動いても変わらない。
 * 同じ宣言の中に同じメンバーの実装が 2 つ以上あるときは、2 つ目から `~2` のように番号を付ける。
 */
export function implementationsIn(file: SourceFile, fileId: string, resolution: Resolution): Implementation[] {
  const counts = new Map<string, number>()
  return [...resolution.implementations].sort(([a], [b]) => a.pos - b.pos).map(([property, members]) => {
    const id = `${fileId}#${ownerOf(property) ?? 'module'}/${members[0].slice(members[0].indexOf('#') + 1)}`
    const count = (counts.get(id) ?? 0) + 1
    counts.set(id, count)
    const value: Node = is(property, SyntaxKind.PropertyAssignment) || is(property, SyntaxKind.PropertyDeclaration) ? property.initializer
      : is(property, SyntaxKind.ShorthandPropertyAssignment) ? property.name : property
    return {
      id: count === 1 ? id : `${id}~${count}`, members, start: startLine(file, property), end: endLine(file, property),
      calls: [...new Set(callsOfValue(value, resolution, new Set()))],
    }
  })
}
