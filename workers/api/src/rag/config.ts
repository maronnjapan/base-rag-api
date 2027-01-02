/** 検索の件数、判定の閾値、使うモデル（SPEC §18）。`embedding` と `dimensions` は、資料を登録するスクリプトも使う。 */
export const CONFIG = {
  embedding: '@cf/baai/bge-m3',
  dimensions: 1024,
  reranker: '@cf/baai/bge-reranker-base',
  jev: 'jev-latest',
  topK: 8,
  rerankTopK: 6,
  routeThreshold: 0.40,
  sufficientThreshold: 0.70,
} as const

/** 検索先のインデックス。`rag.config.ts` の `indexes` から作り、`RAG_INDEXES` として Worker に渡す。 */
export type Index = { name: string; binding: string; instructions: string }

/** Vectorize の metadata に保存する資料の断片（SPEC §7）。`commit` は、収集元が Git リポジトリのときだけ入る。 */
export type Chunk = { repository: string; commit?: string; kind: string; path: string; text: string } & Partial<FunctionChunk>

/** 関数ごとに登録した断片だけに入る項目。 */
export interface FunctionChunk {
  /** 関数か、型のメンバーの実装の ID。`<対象の名前>:<ファイル>#<関数>` の形である。 */
  symbol: string
  symbolKind: 'function' | 'implementation'
  /** 断片の、最初の行と最後の行。 */
  start: number
  end: number
  /** 1 つの関数を分けたときの、0 から始まる順番と、分けた数。 */
  part: number
  parts: number
  /** 本文が同じなので、この断片にまとめた関数の ID。 */
  sameAs: string[]
  /** 呼び出す関数、呼び出す型のメンバーの実装、この関数を呼び出す関数の ID。1 件もないときは入らない。 */
  calls: string[]
  implementations: string[]
  calledBy: string[]
}
export type Hit = { id: string; metadata: Chunk }

/** 回答を生成するモデルの提供元。`cloudflare` は Workers AI、`claude` は Anthropic の API である。 */
export type Provider = 'cloudflare' | 'claude'

/** 提供元の選び方。`auto` は、Jev が判定した難しさで選ぶ。ほかの値は、その提供元に固定する。 */
export type LlmMode = 'auto' | Provider

/** 回答に必要な推論の難しさ。Jev が判定する。 */
export type Complexity = 'low' | 'medium' | 'high'

/** 回答の生成に使うことのある提供元。知らない設定のときは、例外を投げる。 */
export function providersOf(mode: LlmMode): Provider[] {
  const providers: Partial<Record<string, Provider[]>> = { auto: ['cloudflare', 'claude'], cloudflare: ['cloudflare'], claude: ['claude'] }
  const used = providers[mode]
  if (!used) throw new Error(`Unknown LLM mode ${mode}`)
  return used
}
