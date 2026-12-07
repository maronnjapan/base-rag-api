import type { Vectorize } from '@cloudflare/workers-types'
import { CONFIG, type Env, type Hit, type Index } from './config.ts'

/** 質問の Embedding (SPEC §21)。追加検索でも同じベクトルを使うので、1 質問につき 1 回だけ呼ぶ。 */
export async function embedQuery(env: Env, query: string) {
  const result = await env.AI.run(CONFIG.embedding, { text: [query] })
  if (!('data' in result) || !result.data?.[0]) throw new Error('Embedding failed')
  return result.data[0]
}

/** 選ばれた Index を並列に検索する (SPEC §21)。本文は metadata に入っているのでローカル環境は要らない。 */
export async function search(env: Env, vector: number[], indexes: Index[]) {
  const db = env as unknown as Record<string, Vectorize>
  const results = await Promise.all(indexes.map(index =>
    db[index.binding].query(vector, { topK: CONFIG.topK, returnMetadata: 'all' })))
  return results.flatMap(result => result.matches as unknown as Hit[])
}
