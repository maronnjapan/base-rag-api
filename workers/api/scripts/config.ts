import { join, resolve } from 'node:path'
import type { LlmMode } from '../src/rag/config.ts'

/** リポジトリ直下の `rag.config.ts` に書く設定。K は、資料の種類の名前。 */
export interface RagConfig<K extends string = string> {
  /** プロジェクトの名前。Vectorize のインデックスの名前は `<name>-<資料の種類>` になる。 */
  name: string
  /** 収集元のディレクトリ。絶対パスか、`rag.config.ts` があるディレクトリからの相対パス。 */
  root: string
  /** 収集するファイル。`root` からの glob で、ディレクトリ、個別のファイル、拡張子を指定する。 */
  include: string[]
  /** 収集しないファイル。`root` からの glob。 */
  exclude: string[]
  /** 資料の種類の名前と、その種類を検索する必要があるかを Jev が判定するための問い。種類ごとに、インデックスを 1 つ作る。 */
  indexes: Record<K, string>
  /** ファイルの相対パスから、資料の種類を決める。`undefined` を返したファイルは登録しない。 */
  classify: (path: string) => K | undefined
  /** 回答を生成するモデル。`mode` が `auto` のときは、Jev が判定した難しさで `cloudflare` と `claude` を使い分ける。 */
  llm: { mode: LlmMode; cloudflare: string; claude: string }
}

export const defineConfig = <K extends string>(config: RagConfig<K>) => config

/** 設定から、種類ごとのバインディングの名前、Vectorize のインデックスの名前、NDJSON の出力先を決める。`dir` は、相対パスの基準。 */
export function resolveConfig(config: RagConfig, dir: string) {
  const indexes = Object.entries(config.indexes).map(([name, instructions]) => ({
    name,
    instructions,
    binding: name.toUpperCase().replaceAll('-', '_'),
    vectorize: `${config.name}-${name}`,
    file: join(dir, 'data', `${name}.ndjson`),
  }))
  return { ...config, dir, root: resolve(dir, config.root), indexes }
}
export type Config = ReturnType<typeof resolveConfig>
