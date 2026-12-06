import type { Ai, Vectorize } from '@cloudflare/workers-types'

export const EMBEDDING_MODEL = '@cf/baai/bge-m3'
export const DIMENSIONS = 1024
export const SEARCH = {
  topK: 8,
  rerankTopK: 6,
  reranker: '@cf/baai/bge-reranker-base',
  jev: 'typesafe-ai/jev',
  routeThreshold: 0.40,
  sufficientThreshold: 0.70,
} as const

export type IndexKind = 'source' | 'tests' | 'docs'
export type Mode = 'auto' | 'cloudflare' | 'claude'
export type IndexBinding = `IDX_${string}`
export type SearchIndex = {
  name: string
  binding: IndexBinding
  namespace: string
  description: string
}
export type Chunk = {
  repository: string
  commit: string
  kind: string
  path: string
  text: string
}
export type Env = {
  AI: Pick<Ai, 'run'>
  RAG_INDEXES: SearchIndex[]
  RAG_API_KEY: string
  AI_GATEWAY_API_KEY: string
  ANTHROPIC_API_KEY?: string
  LLM_MODE: Mode
  CF_LLM_MODEL: string
  CLAUDE_MODEL: string
} & Record<IndexBinding, Pick<Vectorize, 'query'>>

export function embeddingVectors(output: unknown, count: number): number[][] {
  if (!output || typeof output !== 'object' || !('data' in output) ||
      !Array.isArray(output.data) || output.data.length !== count ||
      !output.data.every(v => Array.isArray(v) && v.length === DIMENSIONS && v.every(Number.isFinite))) {
    throw new Error('BGE-M3 returned an invalid embedding batch')
  }
  return output.data
}
