import { EMBEDDING_MODEL, embeddingVectors, type Env } from './config.ts'
import { assess, route } from './jev.ts'
import { generateAnswer } from './llm.ts'
import { rerank, search } from './search.ts'

export async function rag(env: Env, query: string) {
  const selected = await route(env, query)
  const [vector] = embeddingVectors(await env.AI.run(EMBEDDING_MODEL, { text: [query] }), 1)
  const candidates = await search(env, vector, selected)
  let hits = await rerank(env, query, candidates)
  let decision = hits.length ? await assess(env, query, hits) : undefined
  const indexes = selected.map(index => index.name)
  const remaining = env.RAG_INDEXES.filter(index => !indexes.includes(index.name))

  if (!decision?.sufficient && remaining.length) {
    candidates.push(...await search(env, vector, remaining))
    indexes.push(...remaining.map(index => index.name))
    hits = await rerank(env, query, candidates)
    decision = hits.length ? await assess(env, query, hits) : undefined
  }

  const sources = hits.map(({ repository, commit, kind, path, index }, i) => ({ ref: i + 1, repository, commit, kind, path, index }))
  if (!decision?.sufficient) return { answer: '回答に必要な資料が不足しています。', indexes, sources }
  const prompt = JSON.stringify({ query, context: hits.map((hit, i) => ({ ref: i + 1, ...hit })) })
  const answer = await generateAnswer(env, decision.complexity, prompt)
  return { ...answer, complexity: decision.complexity, indexes, sources }
}
