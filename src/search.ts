import type { VectorizeMatch } from '@cloudflare/workers-types'
import { SEARCH, type Chunk, type Env, type SearchIndex } from './config.ts'

type Hit = Chunk & { index: string }

function readChunk(match: VectorizeMatch, index: string): Hit {
  const { repository, commit, kind, path, text } = match.metadata ?? {}
  if (typeof repository !== 'string' || typeof commit !== 'string' || typeof kind !== 'string' ||
      typeof path !== 'string' || typeof text !== 'string') {
    throw new Error('Missing chunk metadata')
  }
  return { repository, commit, kind, path, text, index }
}

export async function search(env: Env, vector: number[], indexes: SearchIndex[]) {
  const results = await Promise.all(indexes.map(async index => {
    const result = await env[index.binding].query(vector, {
      namespace: index.namespace, topK: SEARCH.topK, returnMetadata: 'all',
    })
    return result.matches.map(match => readChunk(match, index.name))
  }))
  return results.flat()
}

export async function rerank(env: Env, query: string, candidates: Hit[]) {
  // The same file can be included by several independently configured indexes.
  const unique = new Map<string, Hit>()
  for (const hit of candidates) {
    const key = JSON.stringify([hit.repository, hit.commit, hit.path, hit.text])
    if (!unique.has(key)) unique.set(key, hit)
  }
  const chunks = [...unique.values()]
  if (!chunks.length) return []
  const input = {
    query,
    contexts: chunks.map(chunk => ({ text: `${chunk.path}\n${chunk.text}` })),
    top_k: Math.min(chunks.length, SEARCH.rerankTopK),
  }
  const { response } = await env.AI.run(SEARCH.reranker, input)
  if (!Array.isArray(response)) throw new Error('Invalid reranker response')
  return response.slice(0, input.top_k).map(({ id }) => {
    if (id === undefined || !Number.isInteger(id) || !chunks[id]) throw new Error('Invalid reranker position')
    return chunks[id]
  })
}
