import { readFileSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { Project } from 'typescript/sync'
import type { FunctionsConfig } from '../config.ts'
import { any, endLine, startLine } from './ast.ts'
import { Compiler } from './compiler.ts'
import { idOf, Resolver, type Member } from './resolver.ts'
import { functionsIn, implementationsIn, relationsOf } from './rows.ts'
import { createProjects, findSources, type Place } from './targets.ts'
import { docAbove, parseDoc, readComments, stepOf } from './words.ts'

/** 関数か、型のメンバーの実装を 1 つ表す行。JSONL の 1 行になる。 */
export interface FunctionRow {
  /** 関数では `<対象の名前>:<ファイル>#<関数>`、実装では `<対象の名前>:<ファイル>#<トップレベルの宣言>/<型>.<メンバー>`。 */
  id: string
  kind: 'function' | 'implementation'
  /** 対象の名前。 */
  root: string
  /** 対象のディレクトリからの相対パス。 */
  file: string
  /** 最初の行と最後の行。 */
  start: number
  end: number
  code: string
  /** 検索に使う文。名前、手順の名前、説明、実装している仕様の箇所、コードの順に並べる。 */
  text: string
  /** つながりのある行の ID。 */
  links: {
    /** 呼び出すか、値として渡す関数。 */
    calls: string[]
    /** 呼び出す型のメンバーの実装。 */
    implementations: string[]
    /** この行を呼び出す行。 */
    calledBy: string[]
  }
}

/** つながりを求める前の行。`words` はコードの前に置く文、`relations` は呼び出す関数とメンバーの ID である。 */
interface Draft extends Omit<FunctionRow, 'text' | 'links'> { words: string[]; relations: string[] }

/** 型のメンバーの実装。`members` は、実装しているメンバーの ID である。説明は、メンバーの宣言から取るので、まだ入っていない。 */
interface ImplementationDraft extends Omit<Draft, 'words'> { members: string[] }

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : 1
const unique = <T>(values: T[]) => [...new Set(values)]

/** 対象のソースから、関数ごとの行を作る。行は ID の順に並べる。`root` は収集元のディレクトリ、`exclude` はどの対象でも除くファイルである。 */
export function extractFunctions(root: string, exclude: string[], { targets, comments: commentsConfig, steps: stepCall }: FunctionsConfig): FunctionRow[] {
  const base = realpathSync(root), sources = findSources(base, targets, exclude)
  const places = new Map(sources.map(place => [place.path, place]))
  const comments = commentsConfig && readComments(base, commentsConfig, path => places.has(path) ? idOf(places.get(path)!) : undefined)
  const texts = new Map(comments ? sources.map(({ path }) => [join(base, path), comments.withNotes(readFileSync(join(base, path), 'utf8'))]) : [])

  const compiler = new Compiler(base)
  try {
    const { configs, projects } = createProjects(compiler, base, targets, sources)
    const opened = compiler.open(configs, texts)
    const files = sources.map(place => {
      const project = opened.get(projects.get(place.target)!)
      const file = project?.program.getSourceFile(join(base, place.path))
      if (!project || !file) throw new Error(`TypeScript could not read ${place.path}`)
      return { place, project, file, declared: functionsIn(file) }
    })
    // 呼び出しの行き先が、行になる関数かどうかを確かめるので、関数は先にすべて集める。
    const functions = new Set(files.flatMap(({ place, declared }) => [...declared.keys()].map(name => idOf(place, name))))
    const catalog = {
      placeOf: (path: string) => places.get(relative(base, path).split(sep).join('/')),
      isFunction: (id: string) => functions.has(id),
      describe: (place: Place, name: string, comment: string) => parseDoc(comments?.docOf(place.path, name) ?? comment).summary,
    }

    const resolvers = new Map<Project, Resolver>(), steps = new Map<string, string[]>()
    const drafts: Draft[] = [], implementations: ImplementationDraft[] = []
    for (const { place, project, file, declared } of files) {
      const resolver = resolvers.get(project) ?? new Resolver(project, catalog)
      resolvers.set(project, resolver)
      const resolution = resolver.resolve(file), lines = file.text.split('\n')
      const at = (start: number, end: number) => ({ root: place.target, file: place.module, start, end, code: lines.slice(start - 1, end).join('\n') })
      for (const [name, declarations] of declared) {
        const id = idOf(place, name), body = declarations.findLast(declaration => any(declaration).body) ?? declarations.at(-1)!
        const { summary, description, spec } = parseDoc(comments?.docOf(place.path, name) ?? declarations.map(declaration => docAbove(file, declaration)).find(Boolean) ?? '')
        drafts.push({
          id, kind: 'function', ...at(startLine(file, body), endLine(file, body)),
          words: [name, summary, description, spec.join(', ')],
          relations: unique(declarations.flatMap(declaration => relationsOf(declaration, resolution))),
        })
      }
      for (const { id, members, start, end, calls } of implementationsIn(file, idOf(place), resolution)) {
        implementations.push({ id, kind: 'implementation', ...at(start, end), members, relations: calls })
      }
      const step = stepCall === undefined ? undefined : stepOf(file, stepCall)
      if (step) {
        // ほかのファイルの関数を再エクスポートしている手順は、元の関数の手順にする。
        const id = resolver.reexports(file).get(step.name) ?? idOf(place, step.name)
        steps.set(id, unique([...(steps.get(id) ?? []), step.words]))
      }
    }
    // 手順の関数には、その手順の名前を付ける。ほかの関数には、呼び出す手順の名前を付ける。
    for (const draft of drafts) draft.words.splice(1, 0, ...(steps.get(draft.id) ?? draft.relations.flatMap(id => id === draft.id ? [] : steps.get(id) ?? [])))
    return link(drafts, implementations, [...resolvers.values()], targets)
  } finally {
    compiler.close()
  }
}

/** 型のメンバーの実装に説明を付けて行に加え、すべての行に、つながりのある行の ID を付ける。 */
function link(functions: Draft[], implementations: ImplementationDraft[], resolvers: Resolver[], targets: FunctionsConfig['targets']): FunctionRow[] {
  const members = new Map<string, Member>(resolvers.flatMap(resolver => [...resolver.members]))
  const own = new Map<string, ImplementationDraft[]>()
  for (const place of implementations) for (const member of unique(place.members)) own.set(member, [...(own.get(member) ?? []), place])
  // メンバーごとの実装。値が別の型として渡されるメンバーでは、渡される前の型のメンバーの実装も入れる。
  const placesOf = new Map([...members.keys()].sort().map(id => {
    const from = new Set([id])
    for (const member of from) for (const { handed } of resolvers) for (const other of handed.get(member) ?? []) from.add(other)
    return [id, unique([...from].flatMap(member => own.get(member) ?? [])).sort(byId)] as const
  }))

  const drafts = new Map(functions.map(draft => [draft.id, draft]))
  for (const [member, places] of placesOf) {
    const { type, name, summary } = members.get(member)!
    for (const { members: [named], ...place } of places) {
      // 2 つ以上のメンバーを実装している場所には、ID に名前が入っているメンバーの説明を付ける。
      if (named === member || !drafts.has(place.id)) drafts.set(place.id, { ...place, words: [`${type}.${name}`, summary] })
    }
  }

  const linksOf = new Map([...drafts.values()].map(({ id, root, relations }) => {
    // 単独で動くアプリの呼び出しは、ほかのアプリにある実装には届かない。
    const reachable = (place: ImplementationDraft) => place.root === root || !targets[root].app || !targets[place.root].app
    const calls = relations.filter(relation => !members.has(relation) && drafts.has(relation))
    const called = relations.flatMap(relation => (placesOf.get(relation) ?? []).filter(reachable).map(place => place.id))
    return [id, { calls: unique(calls).filter(other => other !== id), implementations: unique(called).filter(other => other !== id) }] as const
  }))
  const calledBy = new Map<string, string[]>()
  for (const [id, { calls, implementations }] of linksOf) for (const called of unique([...calls, ...implementations])) calledBy.set(called, [...(calledBy.get(called) ?? []), id])

  return [...drafts.values()].sort(byId).map(({ words, relations: _, ...row }) =>
    ({ ...row, text: [...words.filter(Boolean), row.code].join('\n'), links: { ...linksOf.get(row.id)!, calledBy: (calledBy.get(row.id) ?? []).sort() } }))
}
