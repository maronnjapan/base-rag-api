import { CONFIG, type Env, type Hit } from './config.ts'

/** 重複排除と Rerank (SPEC §22)。Reranker が返す id は contexts 配列内の位置で、Vectorize の ID ではない。 */
export async function rerank(env: Env, query: string, hits: Hit[]) {
  const unique = [...new Map(hits.map(hit => [hit.id, hit])).values()]
  if (!unique.length) return []
  const contexts = unique.map(hit => ({ text: `${hit.metadata.path}\n${hit.metadata.text}` }))
  const input = { query, contexts, top_k: CONFIG.rerankTopK }
  const { response } = await env.AI.run(CONFIG.reranker, input)
  if (!response) throw new Error('Rerank failed')
  return response.map(ranked => unique[ranked.id!])
}
