import { LIMITS, bytesOf, rerankMax, truncateBytes, usageCost, type Usage } from '../prices.ts'
import { CONFIG, type Hit } from './config.ts'
import { StageError } from './errors.ts'
import { runWorkersAi, type RagDeps } from './workers-ai.ts'

/** 重複を除き、質問との関連が強い順に並べ替える（SPEC §22）。 */
export async function rerank({ env, meter }: RagDeps, query: string, hits: Hit[]): Promise<Hit[]> {
  const unique = [...new Map(hits.map(hit => [hit.id, hit])).values()]
  if (!unique.length) return []
  const contexts = unique.map(hit => ({ text: truncateBytes(`${hit.metadata.path}\n${hit.metadata.text}`, LIMITS.rerankContextBytes) }))
  const result = await meter.call(
    'rerank',
    CONFIG.reranker,
    rerankMax(bytesOf(query), contexts.map(context => bytesOf(context.text))),
    () => runWorkersAi(env, CONFIG.reranker, { query, contexts, top_k: CONFIG.rerankTopK }) as Promise<{ response?: { id?: number }[]; usage?: Usage } | null>,
    value => usageCost(CONFIG.reranker, value?.usage),
  )
  if (!Array.isArray(result?.response)) throw new StageError('rerank', 'rerank_invalid')
  // Reranker が返す id は、渡した配列の中の位置である。Vectorize の ID ではない。
  return result.response.map(ranked => unique[ranked.id ?? -1]).filter((hit): hit is Hit => hit !== undefined).slice(0, CONFIG.rerankTopK)
}
