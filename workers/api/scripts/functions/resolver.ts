import { SyntaxKind, type Node, type SourceFile } from 'typescript/ast'
import { SignatureKind, SymbolFlags, type Checker, type Project, type Symbol as TsSymbol, type Type as TsType } from 'typescript/sync'
import { any, argumentsOf, calleeOf, choicesOf, is, isFunctionLike, isFunctionValue, nameOf, unwrap, walk, type AnyNode } from './ast.ts'
import { Handing } from './handing.ts'
import type { Place } from './targets.ts'

/** 呼び出されるもの。関数か型のメンバーの ID か、行にならない関数（`const encode = () => …` など）の定義になる。 */
export type Callee = string | Node

/** 1 つのファイルを調べた結果。 */
export interface Resolution {
  /** 呼び出しごとの、呼び出される可能性があるもの。コンポーネントを表示する JSX の要素も、呼び出しとして扱う。 */
  calls: Map<Node, Callee[]>
  /** 呼び出さずに値として渡す関数。引数、プロパティ、戻り値、配列の要素、既定値が当てはまる。 */
  references: Map<Node, Callee[]>
  /** オブジェクトのプロパティかクラスのメソッドごとの、実装している型のメンバーの ID。 */
  implementations: Map<Node, string[]>
  /** 配列や Map の要素を順に処理する、標準のメソッドの呼び出し。渡した関数がその場で実行される。 */
  iterations: Set<Node>
}

/** 呼び出されるか実装されている、型のメンバー。 */
export interface Member { type: string; name: string; summary: string }

/** 対象のファイルについて、`Resolver` が問い合わせる内容。 */
export interface Catalog {
  /** 絶対パスにあるファイルの、対象の名前と相対パス。対象にないファイルでは undefined を返す。 */
  placeOf(path: string): Place | undefined
  /** 行になる関数の ID か。 */
  isFunction(id: string): boolean
  /** メンバーの説明。`comment` は、宣言に付いた JSDoc の本文である。 */
  describe(place: Place, name: string, comment: string): string
}

interface DeclaredMember { id: string; place: Place; owner: string }

const MEMBER_KINDS = new Set<SyntaxKind>([SyntaxKind.MethodSignature, SyntaxKind.PropertySignature, SyntaxKind.MethodDeclaration, SyntaxKind.PropertyDeclaration])

/** 渡した関数を要素ごとに呼び出す、標準のメソッド。 */
const ITERATORS = new Set(['map', 'forEach', 'filter', 'flatMap', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'reduce', 'reduceRight', 'sort', 'toSorted'])

/** ファイルの ID。`name` を渡すと、ファイルの中にある宣言の ID になる。 */
export const idOf = ({ target, module }: Place, name?: string) => `${target}:${module}${name === undefined ? '' : `#${name}`}`

/**
 * 1 つの tsconfig でコンパイルするファイルについて、呼び出しの行き先を型から求める。
 * 名前が同じというだけでは結び付けない。型から行き先が分からない呼び出しは、結果に入れない。
 */
export class Resolver {
  /** 呼び出されるか実装されている、型のメンバー。 */
  readonly members = new Map<string, Member>()
  private readonly project: Project
  private readonly checker: Checker
  private readonly catalog: Catalog
  private readonly handing: Handing
  private readonly aliases = new Map<unknown, TsSymbol>()
  private readonly declared = new Map<unknown, DeclaredMember[]>()

  constructor(project: Project, catalog: Catalog) {
    this.project = project
    this.checker = project.checker
    this.catalog = catalog
    this.handing = new Handing(project, symbol =>
      symbol.declarations.some(({ path }) => catalog.placeOf(path)) ? this.declaredMembers(symbol).map(({ id }) => id) : undefined)
  }

  /** 値が別の型として渡されたために、別の型のメンバーの実装にもなるメンバー。 */
  get handed(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.handing.links
  }

  /** import と再エクスポートをたどった先のシンボル。 */
  private target(symbol: TsSymbol): TsSymbol {
    if (!(symbol.flags & SymbolFlags.Alias)) return symbol
    const known = this.aliases.get(symbol.id)
    if (known) return known
    const resolved = this.checker.getAliasedSymbol(symbol)
    const target = this.checker.isUnknownSymbol(resolved) ? symbol : resolved
    this.aliases.set(symbol.id, target)
    return target
  }

  /** シンボルが、行になる関数なら、その ID。 */
  private functionOf(symbol: TsSymbol): string | undefined {
    const declaration = symbol.declarations.find(({ kind }) => kind === SyntaxKind.FunctionDeclaration)
    const place = declaration && this.catalog.placeOf(declaration.path)
    if (!place) return undefined
    const node = symbol.name === 'default' ? declaration.resolve(this.project) : undefined
    const id = idOf(place, nameOf(node && any(node).name) ?? symbol.name)
    return this.catalog.isFunction(id) ? id : undefined
  }

  /** ファイルが、ほかのファイルから再エクスポートしている関数。名前から ID を求める。 */
  reexports(file: SourceFile) {
    const found = new Map<string, string>()
    for (const statement of file.statements as readonly Node[]) {
      if (!is(statement, SyntaxKind.ExportDeclaration) || !is(statement.exportClause, SyntaxKind.NamedExports)) continue
      for (const { name } of statement.exportClause.elements as AnyNode[]) {
        const symbol = this.checker.getSymbolAtLocation(name as Node)
        const id = symbol && this.functionOf(this.target(symbol))
        if (id) found.set(nameOf(name)!, id)
      }
    }
    return found
  }

  /** メンバーを宣言した、インターフェース、型、クラスの名前。 */
  private ownerOf(symbol: TsSymbol, declaration: Node | undefined): string | undefined {
    const parent = symbol.getParent()
    if (parent && !parent.name.startsWith('__')) return parent.name
    for (let node = declaration?.parent; node && !is(node, SyntaxKind.SourceFile); node = node.parent) {
      if (is(node, SyntaxKind.TypeAliasDeclaration) || is(node, SyntaxKind.InterfaceDeclaration) || is(node, SyntaxKind.ClassDeclaration)) return nameOf(node.name)
    }
    return undefined
  }

  /** シンボルが、対象のファイルの型のメンバーなら、その宣言。インターセクション型のプロパティには、要素ごとの宣言がある。 */
  private declaredMembers(symbol: TsSymbol): DeclaredMember[] {
    const known = this.declared.get(symbol.id)
    if (known) return known
    const found: DeclaredMember[] = []
    for (const declaration of symbol.declarations) {
      const place = MEMBER_KINDS.has(declaration.kind) ? this.catalog.placeOf(declaration.path) : undefined
      if (!place) continue
      const node = declaration.resolve(this.project)
      // オブジェクトに書いたメソッドは、型のメンバーの実装であり、宣言ではない。
      if (is(node?.parent, SyntaxKind.ObjectLiteralExpression)) continue
      const owner = this.ownerOf(symbol, node)
      if (owner === undefined) continue
      const id = idOf(place, `${owner}.${symbol.name}`)
      if (!found.some(member => member.id === id)) found.push({ id, place, owner })
    }
    this.declared.set(symbol.id, found)
    return found
  }

  /** シンボルに当たるメンバーの ID。呼び出されるか実装されているメンバーとして、説明を残す。 */
  private membersOf(symbol: TsSymbol | undefined): string[] {
    if (!symbol) return []
    return this.declaredMembers(symbol).map(({ id, place, owner }) => {
      if (!this.members.has(id)) {
        const summary = this.catalog.describe(place, `${owner}.${symbol.name}`, symbol.getDocumentationComment(this.checker))
        this.members.set(id, { type: owner, name: symbol.name, summary })
      }
      return id
    })
  }

  /** 同じファイルで定義した、行にならない関数。`const f = () => …` と、関数の中で宣言した関数が当てはまる。 */
  private localFunction(symbol: TsSymbol, call: Node): Node | undefined {
    const declaration = symbol.valueDeclaration?.resolve(this.project)
    if (!declaration || declaration.getSourceFile() !== call.getSourceFile()) return undefined
    if (is(declaration, SyntaxKind.VariableDeclaration) && declaration.initializer) {
      const value = unwrap(declaration.initializer)
      return is(value, SyntaxKind.ArrowFunction) || is(value, SyntaxKind.FunctionExpression) ? value : undefined
    }
    return is(declaration, SyntaxKind.FunctionDeclaration) && !is(declaration.parent, SyntaxKind.SourceFile) ? declaration : undefined
  }

  /** 式が指すシンボル。`{ name }` では値、`a.name` ではプロパティになる。 */
  private symbolOf(value: Node): TsSymbol | undefined {
    if (is(value.parent, SyntaxKind.ShorthandPropertyAssignment)) return this.checker.getShorthandAssignmentValueSymbol(value.parent)
    return this.checker.getSymbolAtLocation(is(value, SyntaxKind.PropertyAccessExpression) ? value.name as Node : value)
  }

  /** 分割代入で取り出したプロパティ。`const { resolver: resolve } = input` では、`input` の型の `resolver` になる。 */
  private destructured(declaration: Node): TsSymbol | undefined {
    if (!is(declaration, SyntaxKind.BindingElement) || declaration.dotDotDotToken || !is(declaration.parent, SyntaxKind.ObjectBindingPattern)) return undefined
    const name = nameOf(declaration.propertyName) ?? nameOf(declaration.name)
    const type = name === undefined ? undefined : this.checker.getTypeAtLocation(declaration.parent as Node)
    return type && this.checker.getPropertyOfType(this.checker.getNonNullableType(type), name!)
  }

  /** `PageInput['Script']` と書いた型が指すプロパティ。 */
  private indexed(type: Node | undefined): TsSymbol | undefined {
    if (!is(type, SyntaxKind.IndexedAccessType)) return undefined
    const key = is(type.indexType, SyntaxKind.LiteralType) ? nameOf(type.indexType.literal) : undefined
    return key === undefined ? undefined : this.checker.getPropertyOfType(this.typeOf(type.objectType), key)
  }

  /** 式が表す関数の候補。`const send = deps.fetch ?? defaultFetch` のような変数では、選ばれる可能性があるものをすべて、コードの順に返す。 */
  private referencesOf(node: Node): Callee[] {
    const symbol = this.symbolOf(unwrap(node))
    return symbol ? this.referenced(symbol, node.getSourceFile(), new Set()) : []
  }

  private referenced(symbol: TsSymbol, file: SourceFile, seen: Set<unknown>): Callee[] {
    const target = this.target(symbol)
    if (seen.has(target.id)) return []
    seen.add(target.id)
    const id = this.functionOf(target) ?? this.membersOf(target)[0]
    if (id !== undefined) return [id]
    const declaration = target.valueDeclaration?.resolve(this.project)
    if (!declaration) return []
    const here = declaration.getSourceFile() === file
    if (is(declaration, SyntaxKind.FunctionDeclaration)) return here && !is(declaration.parent, SyntaxKind.SourceFile) ? [declaration] : []
    const property = this.destructured(declaration) ?? this.indexed(any(declaration).type)
    // 変数の値か、分割代入の既定値。
    const kept: Node | undefined = is(declaration, SyntaxKind.VariableDeclaration) || is(declaration, SyntaxKind.BindingElement) ? declaration.initializer : undefined
    return [
      ...(property ? this.referenced(property, file, seen) : []),
      ...(kept ? choicesOf(kept) : []).flatMap(choice => {
        if (isFunctionValue(choice)) return here ? [choice] : []
        const named = is(choice, SyntaxKind.Identifier) || is(choice, SyntaxKind.PropertyAccessExpression) ? this.symbolOf(choice) : undefined
        return named ? this.referenced(named, file, seen) : []
      }),
    ]
  }

  /** 値として渡す関数を記録する。その場に書いた関数は、書いてある場所で調べるので記録しない。 */
  private handOn(node: Node, references: Map<Node, Callee[]>) {
    for (const value of choicesOf(node)) {
      if (isFunctionLike(value) || !this.callable(value)) continue
      const found = this.referencesOf(value)
      if (found.length) references.set(value, found)
    }
  }

  /**
   * 式か型が、呼び出せる関数を表すか。宣言と型の別名をたどって調べる。
   * 式の型を直接問い合わせると、推論されたタプルの型で、TypeScript 7 の同期 API が失敗することがある。
   */
  private callable(node: Node, seen = new Set<unknown>()): boolean {
    const choices = choicesOf(node)
    if (choices.length > 1) return choices.some(choice => this.callable(choice, seen))
    const [value] = choices
    if (isFunctionValue(value) || is(value, SyntaxKind.FunctionType) || is(value, SyntaxKind.CallSignature)) return true
    if (is(value, SyntaxKind.ParenthesizedType)) return this.callable(value.type, seen)
    if (is(value, SyntaxKind.IndexedAccessType)) {
      const property = this.indexed(value)
      return property !== undefined && this.declaredCallable(property, false, seen)
    }
    if (is(value, SyntaxKind.UnionType) || is(value, SyntaxKind.IntersectionType)) return value.types.some((type: Node) => this.callable(type, seen))
    if (is(value, SyntaxKind.TypeLiteral) || is(value, SyntaxKind.InterfaceDeclaration)) return value.members.some((member: Node) => is(member, SyntaxKind.CallSignature))
    const name: Node = is(value, SyntaxKind.TypeReference) ? value.typeName
      : is(value, SyntaxKind.TypeQuery) ? value.exprName
        : is(value, SyntaxKind.PropertyAccessExpression) ? value.name : value
    if (!is(name, SyntaxKind.Identifier) && !is(name, SyntaxKind.QualifiedName)) return false
    const symbol = is(value.parent, SyntaxKind.ShorthandPropertyAssignment) ? this.checker.getShorthandAssignmentValueSymbol(value.parent) : this.checker.getSymbolAtLocation(name as Node)
    return symbol !== undefined && this.declaredCallable(symbol, is(value, SyntaxKind.TypeReference), seen)
  }

  /** シンボルの宣言が、呼び出せる関数を表すか。`type` は、型として書いた名前から調べるときに true にする。 */
  private declaredCallable(symbol: TsSymbol, type: boolean, seen: Set<unknown>): boolean {
    const target = this.target(symbol)
    if (seen.has(target.id)) return false
    seen.add(target.id)
    return target.declarations.some(declaration => {
      const declared = declaration.resolve(this.project)
      // `Date` は型と値の両方の名前である。値を呼び出せても、`Date` 型のプロパティは関数にならない。
      if (!declared || (type && is(declared, SyntaxKind.VariableDeclaration))) return false
      if (isFunctionValue(declared) || is(declared, SyntaxKind.MethodSignature) || is(declared, SyntaxKind.CallSignature)) return true
      const { type: annotation, initializer } = any(declared)
      if (annotation && this.callable(annotation, seen)) return true
      if (initializer && this.callable(initializer, seen)) return true
      if (is(declared, SyntaxKind.InterfaceDeclaration) && this.callable(declared, seen)) return true
      const property = this.destructured(declared)
      return property !== undefined && this.declaredCallable(property, false, seen)
    })
  }

  /** 標準の配列、Map、Set のメソッドで、渡した関数を要素ごとに呼び出すものか。名前だけが同じ、別の型のメソッドは除く。 */
  private iterates(call: Node): boolean {
    const callee = is(call, SyntaxKind.CallExpression) ? calleeOf(call) : undefined
    if (!is(callee, SyntaxKind.PropertyAccessExpression)) return false
    const method = nameOf(callee.name) ?? ''
    if (!ITERATORS.has(method)) return false
    return this.checker.getSymbolAtLocation(callee.name as Node)?.declarations.some(declaration => {
      if (!/(?:^|\/)lib\.[^/]+\.d\.ts$/.test(declaration.path)) return false
      const owner = declaration.resolve(this.project)?.parent
      const name = is(owner, SyntaxKind.InterfaceDeclaration) ? nameOf(owner.name) ?? '' : ''
      return ['Array', 'ReadonlyArray'].includes(name) || (method === 'forEach' && ['Map', 'ReadonlyMap', 'Set', 'ReadonlySet'].includes(name))
    }) ?? false
  }

  /** 呼び出しのシグネチャを宣言したメンバー。`NonNullable<Options['load']>` のように、別名を通して型を書いた引数を呼び出すときに使う。 */
  private signatureTarget(call: Node): string | undefined {
    let declaration: Node | undefined = is(call, SyntaxKind.CallExpression) ? this.checker.getResolvedSignature(call)?.declaration?.resolve(this.project) : undefined
    for (; declaration && !is(declaration, SyntaxKind.SourceFile); declaration = declaration.parent) {
      if (is(declaration, SyntaxKind.PropertySignature) || is(declaration, SyntaxKind.MethodSignature)) {
        const [member] = this.membersOf(this.checker.getSymbolAtLocation(declaration.name as Node))
        if (member !== undefined) return member
      }
      if (is(declaration, SyntaxKind.FunctionDeclaration) || is(declaration, SyntaxKind.Parameter)) return undefined
    }
    return undefined
  }

  private typeOf(node: Node): TsType {
    return this.checker.getTypeFromTypeNode(node as Parameters<Checker['getTypeFromTypeNode']>[0])
  }

  /**
   * 型引数が値の型を推論するだけのときに、値が満たす必要がある型。型引数の制約から求める。
   * `defineFeature<F extends Feature>(feature: F)` に渡す値では `Feature`、その中のプロパティの値では、`Feature` のプロパティの型になる。
   */
  private constraintOf(literal: Node): TsType | undefined {
    let value = literal
    while (value.parent && unwrap(value.parent) === unwrap(value)) value = value.parent
    const { parent } = value
    if (is(parent, SyntaxKind.CallExpression)) {
      const signature = this.checker.getResolvedSignature(parent)?.declaration?.resolve(this.project)
      const type: Node | undefined = signature && any(signature).parameters?.[parent.arguments.indexOf(value)]?.type
      const declared = type && this.typeOf(type)
      return declared?.isTypeParameter() ? this.checker.getBaseConstraintOfType(declared) : undefined
    }
    if (is(parent, SyntaxKind.PropertyAssignment)) return this.constraintOfProperty(parent)
    if (is(parent, SyntaxKind.ArrowFunction)) return this.returnedBy(this.constraintOf(parent))
    if (!is(parent, SyntaxKind.ReturnStatement)) return undefined
    let fn: Node | undefined = parent.parent
    while (fn && !isFunctionLike(fn)) fn = fn.parent
    if (is(fn, SyntaxKind.MethodDeclaration)) return this.returnedBy(this.constraintOfProperty(fn))
    return is(fn, SyntaxKind.ArrowFunction) || is(fn, SyntaxKind.FunctionExpression) ? this.returnedBy(this.constraintOf(fn)) : undefined
  }

  /** オブジェクトのプロパティが満たす必要がある型。オブジェクト全体の制約から求める。 */
  private constraintOfProperty(property: AnyNode): TsType | undefined {
    const outer = is(property.parent, SyntaxKind.ObjectLiteralExpression) ? this.constraintOf(property.parent) : undefined
    const name = nameOf(property.name)
    const symbol = outer && name !== undefined ? this.checker.getPropertyOfType(outer, name) : undefined
    const type = symbol && this.checker.getTypeOfSymbol(symbol)
    return type && this.checker.getNonNullableType(type)
  }

  /** 関数の型の戻り値。Promise では、解決した値の型になる。ユニオン型では、最初に見つかった関数の型を使う。 */
  private returnedBy(type: TsType | undefined): TsType | undefined {
    for (const part of type?.isUnionType() ? type.getTypes() : type ? [type] : []) {
      const [signature] = this.checker.getSignaturesOfType(part, SignatureKind.Call)
      if (signature) return this.checker.getAwaitedType(signature.getReturnType())
    }
    return undefined
  }

  /** オブジェクトのプロパティが実装するメンバーの ID。スプレッドと条件式の中に書いたオブジェクトは、外側のオブジェクトの型を満たすものとして調べる。 */
  private contextualMembers(literal: Node, name: string): string[] {
    for (let current: Node | undefined = literal; current; current = current.parent) {
      if (current !== literal) {
        if (isFunctionLike(current)) break
        // プロパティの値と引数は、外側のオブジェクトとは別の値になる。同じ名前のメソッドがあっても、外側の型の実装にはならない。
        if (is(current, SyntaxKind.PropertyAssignment) || is(current, SyntaxKind.CallExpression) || is(current, SyntaxKind.VariableDeclaration) || is(current, SyntaxKind.ReturnStatement)) break
      }
      if (!is(current, SyntaxKind.ObjectLiteralExpression)) continue
      const type = this.checker.getContextualType(current as Node as Parameters<Checker['getContextualType']>[0])
      if (!type) continue
      const members = this.membersOf(this.checker.getPropertyOfType(this.checker.getNonNullableType(type), name))
      if (members.length) return members
      const constraint = this.constraintOf(current)
      const constrained = constraint ? this.membersOf(this.checker.getPropertyOfType(constraint, name)) : []
      if (constrained.length) return constrained
    }
    return []
  }

  /** クラスのメソッドごとの、実装しているメンバーの ID。`implements` と `extends` に書いた型のメンバーと、メソッド自身が当てはまる。 */
  private classMethods(declaration: AnyNode): [method: Node, members: string[]][] {
    const heritage: Node[] = (declaration.heritageClauses ?? []).flatMap((clause: AnyNode) => [...clause.types])
    const contracts = heritage.length ? this.checker.getTypeAtLocation(heritage) : []
    return declaration.members.flatMap((method: AnyNode) => {
      const written = is(method, SyntaxKind.MethodDeclaration) ? method.body : is(method, SyntaxKind.PropertyDeclaration) && method.initializer && isFunctionValue(unwrap(method.initializer))
      const name = nameOf(method.name)
      if (!written || name === undefined) return []
      const own = this.checker.getSymbolAtLocation(method.name as Node)
      return [[method, [
        ...contracts.flatMap(contract => contract ? this.membersOf(this.checker.getPropertyOfType(contract, name)) : []),
        ...(own ? this.declaredMembers(own).map(({ id }) => id) : []),
      ]]]
    })
  }

  /** ファイルの中の、呼び出し、値として渡す関数、型のメンバーの実装を調べる。 */
  resolve(file: SourceFile): Resolution {
    const resolution: Resolution = { calls: new Map(), references: new Map(), implementations: new Map(), iterations: new Set() }
    const { calls, references, implementations, iterations } = resolution
    const named: { call: Node; name: Node; method: boolean }[] = []
    const invoked: Node[] = [], literals: AnyNode[] = [], classes: AnyNode[] = [], given: Node[] = []
    walk(file, node => {
      const callee = calleeOf(node)
      if (callee) {
        invoked.push(node)
        if (is(callee, SyntaxKind.Identifier)) named.push({ call: node, name: callee, method: false })
        else if (is(callee, SyntaxKind.PropertyAccessExpression)) named.push({ call: node, name: callee.name, method: true })
        else if (!is(callee, SyntaxKind.ElementAccessExpression)) given.push(callee)
        given.push(...argumentsOf(node))
      } else if (is(node, SyntaxKind.ObjectLiteralExpression)) literals.push(node)
      else if (is(node, SyntaxKind.ClassDeclaration) || is(node, SyntaxKind.ClassExpression)) classes.push(node)
      given.push(...handedOnBy(node))
    })

    const symbols = named.length ? this.checker.getSymbolAtLocation(named.map(({ name }) => name)) : []
    named.forEach(({ call, method }, i) => {
      const symbol = symbols[i], target = symbol && this.target(symbol)
      const known = target && (this.functionOf(target) ?? this.membersOf(target)[0] ?? (method ? undefined : this.localFunction(target, call)))
      if (known) {
        calls.set(call, [known])
        return
      }
      const found = this.referencesOf(calleeOf(call)!)
      const first = found.find(callee => typeof callee === 'string') ?? found[0] ?? this.signatureTarget(call)
      if (first) calls.set(call, [first, ...found.filter(callee => callee !== first)])
    })
    for (const value of given) this.handOn(value, references)
    for (const call of invoked) if (this.iterates(call)) iterations.add(call)

    for (const literal of literals) {
      const properties = (literal.properties as AnyNode[]).filter(property => is(property, SyntaxKind.MethodDeclaration)
        || (is(property, SyntaxKind.ShorthandPropertyAssignment) && this.callable(property.name))
        || (is(property, SyntaxKind.PropertyAssignment) && this.callable(property.initializer)))
      for (const property of properties) {
        const name = nameOf(property.name)
        if (name === undefined) continue
        const members = this.contextualMembers(literal, name)
        if (members.length) implementations.set(property, members)
        if (is(property, SyntaxKind.PropertyAssignment)) this.handOn(property.initializer, references)
        else if (is(property, SyntaxKind.ShorthandPropertyAssignment)) this.handOn(property.name, references)
      }
    }
    for (const declaration of classes) {
      for (const [method, members] of this.classMethods(declaration)) if (members.length) implementations.set(method, members)
    }
    this.handing.read(file)
    return resolution
  }
}

/** 呼び出しのほかに、値を渡すノードの、渡す式。戻り値、配列の要素、引数と分割代入の既定値、選択肢のある変数の初期値が当てはまる。 */
function handedOnBy(node: Node): Node[] {
  if (is(node, SyntaxKind.ReturnStatement)) return node.expression ? [node.expression] : []
  if (is(node, SyntaxKind.ArrowFunction)) return is(node.body, SyntaxKind.Block) ? [] : [node.body]
  if (is(node, SyntaxKind.ArrayLiteralExpression)) return [...node.elements]
  if (is(node, SyntaxKind.Parameter) || is(node, SyntaxKind.BindingElement)) return node.initializer ? [node.initializer] : []
  if (!is(node, SyntaxKind.VariableDeclaration) || !node.initializer) return []
  const choices = choicesOf(node.initializer)
  return choices.length > 1 ? choices : []
}
