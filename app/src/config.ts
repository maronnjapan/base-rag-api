import type { Ai } from '@cloudflare/workers-types'

/** 検索件数や判定閾値などの共通設定 (SPEC §18)。embedding と dimensions は登録スクリプトも使う。 */
export const CONFIG = {
  embedding: '@cf/baai/bge-m3',
  dimensions: 1024,
  reranker: '@cf/baai/bge-reranker-base',
  jev: 'typesafe-ai/jev',
  topK: 8,
  rerankTopK: 6,
  routeThreshold: 0.40,
  sufficientThreshold: 0.70,
} as const

/** 検索先の Index。setup が rag.config.ts から wrangler.jsonc の vars.RAG_INDEXES に書き出す。 */
export type Index = { name: string; binding: string; instructions: string }

/** Vectorize の metadata に保存するチャンク (SPEC §7)。commit は収集元が Git リポジトリのときだけ入る。 */
export type Chunk = { repository: string; commit?: string; kind: string; path: string; text: string }
export type Hit = { id: string; metadata: Chunk }

/** Worker のバインディング。このほかに、RAG_INDEXES[].binding の名前で Vectorize のバインディングが入る。 */
export type Env = {
  AI: Ai
  RAG_INDEXES: Index[]
  RAG_API_KEY?: string
  AI_GATEWAY_API_KEY: string
  ANTHROPIC_API_KEY?: string
  CF_LLM_MODEL: string
  CLAUDE_MODEL: string
  LLM_MODE: string
}
