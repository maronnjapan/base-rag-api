import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import type { FunctionsConfig } from '../config.ts'
import { findFiles } from '../files.ts'
import type { Compiler } from './compiler.ts'

/** 調べるファイルの場所。 */
export interface Place {
  /** 対象の名前。 */
  target: string
  /** 対象のディレクトリからの相対パス。 */
  module: string
  /** 収集元のディレクトリからの相対パス。 */
  path: string
}

/** ディスクには書かない tsconfig の名前。プロジェクトの tsconfig.json と同じディレクトリに置いたものとして扱う。 */
const CONFIG_NAME = 'tsconfig.rag-functions.json'

/** tsconfig.json が見つからないときに使う設定。 */
const DEFAULT_OPTIONS = { target: 'esnext', module: 'preserve', moduleResolution: 'bundler', jsx: 'preserve', strict: true, skipLibCheck: true }

/** glob の記号を含むパスを、そのままの文字として扱えるようにする。Next.js のディレクトリの名前には、`(shop)` や `[id]` がある。 */
const escapeGlob = (path: string) => path.replace(/[?*()[\]{}]/g, '[$&]')

/** 末尾の `/` と、途中の `./` を除いたパス。 */
const normalized = (directory: string) => posix.join(directory, '.')
const inside = (directory: string, path: string) => directory === '.' || path.startsWith(`${directory}/`)

/** 対象ごとの glob に合う TypeScript のファイルを集める。対象のディレクトリの中に別の対象のディレクトリがあるときは、内側の対象だけに入れる。 */
export function findSources(base: string, targets: FunctionsConfig['targets'], exclude: string[]): Place[] {
  const directories = Object.entries(targets).map(([name, target]) => ({ name, target, directory: normalized(target.directory) }))
  return directories.flatMap(({ name, target, directory }) => {
    if (relative(base, resolve(base, directory)).startsWith('..') || !statSync(join(base, directory), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`functions.targets.${name}.directory is not a directory under root: ${target.directory}`)
    }
    const under = (patterns: string[]) => patterns.map(pattern => posix.join(escapeGlob(directory), pattern))
    const inner = directories.filter(other => other.directory !== directory && inside(directory, other.directory))
    const files = findFiles(base, under(target.include ?? ['**/*.{ts,tsx}']), [...exclude, ...under(target.exclude ?? [])])
      .filter(path => /\.[cm]?tsx?$/.test(path) && !/\.d\.[cm]?ts$/.test(path) && !inner.some(other => inside(other.directory, path)))
    if (!files.length) throw new Error(`No TypeScript files match functions.targets.${name}`)
    return files.map(path => ({ target: name, module: directory === '.' ? path : path.slice(directory.length + 1), path }))
  })
}

/** `directory` か、その上のディレクトリのうち、ファイルがある最も近いもの。収集元のディレクトリより上は調べない。 */
function nearest(base: string, directory: string, file: string): string | undefined {
  for (let current = directory; ; current = posix.dirname(current)) {
    if (existsSync(join(base, current, file))) return current
    if (current === '.') return undefined
  }
}

/** package.json の `exports` の値から、パスを取り出す。`types` や `import` などの条件で分かれているときは、書いてある順に並べる。 */
const pathsIn = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(pathsIn) : []

/**
 * パッケージの名前で始まる import の行き先を、ビルドした結果のファイルから、対象のソースのファイルに置き換える。
 * `./dist/server/index.d.ts` は、対象のディレクトリの `server/index.ts` になる。パッケージをビルドしていなくても、呼び出しをたどれるようにするためである。
 */
function sourcePaths(base: string, name: string, directory: string, files: ReadonlySet<string>) {
  const project = nearest(base, directory, 'package.json')
  if (project === undefined) throw new Error(`No package.json for the package ${name}`)
  const manifest = JSON.parse(readFileSync(join(base, project, 'package.json'), 'utf8'))
  const { exports = manifest.types ?? manifest.main ?? './index.ts' } = manifest
  const entries = Object.keys(Object(exports)).some(key => key.startsWith('.')) ? exports : { '.': exports }
  return Object.fromEntries(Object.entries(entries).flatMap(([subpath, value]) => {
    const source = pathsIn(value).flatMap(path => {
      const module = posix.join(path, '.').replace(/(\.d)?\.[cm]?[jt]sx?$/, '')
      // ビルドの出力先のディレクトリを除いたパスを対象のディレクトリで探し、なければ、exports に書いたパスのまま探す。
      return [posix.join(directory, module.slice(module.indexOf('/') + 1)), posix.join(project, module)]
    }).flatMap(module => ['.ts', '.tsx', '.mts', '.cts'].map(extension => module + extension)).find(path => files.has(path) || path.includes('*'))
    return source === undefined ? [] : [[posix.join(name, subpath), [join(base, source)]]]
  }))
}

/** 対象のファイルをコンパイルする tsconfig を作る。戻り値は、tsconfig のパスと内容、対象ごとの tsconfig のパスである。 */
export function createProjects(compiler: Pick<Compiler, 'pathsOf'>, base: string, targets: FunctionsConfig['targets'], sources: Place[]) {
  const files = new Set(sources.map(({ path }) => path))
  const packages = Object.assign({}, ...Object.values(targets).map(target => target.package ? sourcePaths(base, target.package, normalized(target.directory), files) : {}))
  const projects = new Map<string, string>(), configs = new Map<string, string>()
  const grouped = Map.groupBy(Object.entries(targets), ([, target]) => nearest(base, normalized(target.directory), 'tsconfig.json'))
  for (const [project, members] of grouped) {
    const own = project === undefined ? undefined : join(base, project, 'tsconfig.json')
    const path = join(base, project ?? '.', CONFIG_NAME)
    const names = new Set(members.map(([name]) => name))
    for (const name of names) projects.set(name, path)
    const compilerOptions: Record<string, unknown> = own ? {} : { ...DEFAULT_OPTIONS }
    if (Object.keys(packages).length) {
      // `paths` を書くと、`extends` した tsconfig.json の `paths` は使われなくなる。そのため、tsconfig.json に書いてある分も入れる。
      compilerOptions.paths = { ...(own ? compiler.pathsOf(own) : {}), ...packages }
    }
    configs.set(path, JSON.stringify({
      ...(own ? { extends: './tsconfig.json' } : {}),
      compilerOptions,
      files: sources.filter(({ target }) => names.has(target)).map(({ path }) => join(base, path)),
    }))
  }
  return { configs, projects }
}
