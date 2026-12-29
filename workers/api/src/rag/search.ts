import type { Vectorize } from '@cloudflare/workers-types'
import { embedMax, searchCost, usageCost, type Usage } from '../prices.ts'
import { CONFIG, type Hit, type Index } from './config.ts'
import { StageError } from './errors.ts'
import { runWorkersAi, type RagDeps } from './workers-ai.ts'

/** 質問の Embedding（SPEC §21）。追加の検索でも同じベクトルを使うので、質問 1 件につき 1 回だけ作る。 */
export async function embedQuery({ env, meter }: RagDeps, query: string): Promise<number[]> {
  const result = await meter.call(
    'embed',
    CONFIG.embedding,
    embedMax(query),
    () => runWorkersAi(env, CONFIG.embedding, { text: [query] }) as Promise<{ data?: unknown[]; usage?: Usage } | null>,
    value => usageCost(CONFIG.embedding, value?.usage),
  )
  const vector = result?.data?.[0]
  if (!Array.isArray(vector) || vector.length !== CONFIG.dimensions) throw new StageError('embed', 'embedding_invalid')
  return vector as number[]
}

/** 選ばれた種類の資料を、並列に検索する（SPEC §21）。本文は metadata に入っている。 */
export async function search({ env, meter }: RagDeps, vector: number[], indexes: Index[]): Promise<Hit[]> {
  const bindings = env as unknown as Record<string, Vectorize | undefined>
  // 台帳への記録は 1 件ずつ行い、検索は並列に行う。
  const started = []
  for (const index of indexes) {
    const binding = bindings[index.binding]
    if (!binding) throw new StageError('search', 'index_unbound')
    started.push({ index, binding, call: await meter.begin('search', null, searchCost()) })
  }
  const results = await Promise.all(started.map(async ({ index, binding, call }) => {
    const result = await meter.withinDeadline(binding.query(vector, { topK: CONFIG.topK, returnMetadata: 'all' }), 'search')
    meter.finish(call, searchCost())
    const hits = (result.matches ?? []) as unknown as Hit[]
    // 資料の種類が検索先と違うものは使わない。登録の誤りで、権限のない種類の資料が混ざるのを防ぐ。
    return hits.filter(hit => typeof hit.metadata?.text === 'string' && typeof hit.metadata.path === 'string' && hit.metadata.kind === index.name)
  }))
  return results.flat()
}
