import { join, resolve } from 'node:path'
import type { LlmMode } from '../src/rag/config.ts'

/** 関数を取り出す対象。glob は、`directory` からの相対パスで書く。 */
export interface FunctionTarget {
  /** 対象のディレクトリ。収集元のディレクトリからの相対パス。 */
  directory: string
  /** 対象にするファイル。省くと、`directory` の下にある `.ts` と `.tsx` のファイルになる。 */
  include?: string[]
  /** 対象にしないファイル。 */
  exclude?: string[]
  /** ほかの対象が import に書くパッケージの名前。書くと、パッケージの関数の呼び出しを、`directory` の中のソースに結び付ける。 */
  package?: string
  /** 単独で動くアプリか。`true` にした対象どうしでは、呼び出しを、ほかのアプリにある実装に結び付けない。 */
  app?: boolean
}

/** TypeScript のソースから、関数ごとの行を作る設定。 */
export interface FunctionsConfig {
  /** 関数を取り出す対象。名前は、行の ID の先頭に付く。 */
  targets: Record<string, FunctionTarget>
  /**
   * コードの外に書いたコメントのファイル。パスは、収集元のディレクトリからの相対パスで書く。
   * `languages` は、使う言語の順である。`twins` は、説明を共有するディレクトリの組で、左のディレクトリの宣言に説明がないときに、右のディレクトリの説明を使う。
   */
  comments?: { file: string; languages: string[]; twins?: Record<string, string> }
  /** 手順の説明を `step({ id, function, label, spec })` の形で書いているときの、呼び出す関数の名前。この例では `step` になる。 */
  steps?: string
}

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
  /**
   * 関数ごとに登録するソースコード。省くと、コードをトップレベルの文ごとに登録する。
   * `file` には、作成済みの JSONL を、収集元のディレクトリからの相対パスで書く。このときは、関数ごとの行を作らずに、JSONL から読む。
   */
  functions?: FunctionsConfig | { file: string }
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
