import { dirname, resolve } from 'node:path'
import { serverFS } from 'typescript/fs'
import { API, type Project } from 'typescript/sync'

/**
 * TypeScript 7 のコンパイラ。子プロセスで動き、型の問い合わせに答える。
 * この API はマイナーバージョンの間でも変わるので、起動と終了の処理をここにまとめる。
 */
export class Compiler {
  private readonly api: API
  private readonly files = new Map<string, string>()

  constructor(cwd: string) {
    this.api = new API({
      cwd,
      fs: {
        readFile: name => this.files.get(name) ?? serverFS.useOS,
        fileExists: name => this.files.has(name) || serverFS.useOS,
        directoryExists: serverFS.useOS,
        getAccessibleEntries: serverFS.useOS,
        realpath: serverFS.useOS,
        stat: serverFS.useOS,
        writeFile: serverFS.useOS,
        removeFile: serverFS.useOS,
      },
    })
  }

  /** tsconfig.json の `paths` を、`extends` の先まで含めて読む。行き先は絶対パスで返す。 */
  pathsOf(config: string): Record<string, string[]> {
    const { paths, pathsBasePath } = this.api.parseConfigFile(config).options as { paths?: Record<string, string[]>; pathsBasePath?: string }
    return Object.fromEntries(Object.entries(paths ?? {}).map(([name, targets]) => [name, targets.map(target => resolve(pathsBasePath ?? dirname(config), target))]))
  }

  /**
   * tsconfig ごとのプロジェクトを開く。`configs` は tsconfig のパスと内容、`texts` はソースのパスと内容である。
   * どちらもディスクには書かれず、同じパスのファイルの代わりに使われる。
   */
  open(configs: ReadonlyMap<string, string>, texts: ReadonlyMap<string, string>): ReadonlyMap<string, Project> {
    for (const [path, text] of [...texts, ...configs]) this.files.set(path, text)
    const projects = this.api.createSnapshot({ openProjects: [...configs.keys()] }).getProjects()
    return new Map(projects.map(project => [project.configFileName ?? '', project]))
  }

  close() {
    this.api.close()
  }
}
