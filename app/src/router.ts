import { CONFIG, type Env } from './config.ts'
import { judge } from './jev.ts'

/** Jev による検索先判定 (SPEC §20)。Index ごとに独立した Boolean 判定を行い、閾値以上をすべて選ぶ。 */
export async function route(env: Env, query: string) {
  const questions = Object.fromEntries(env.RAG_INDEXES.map(index =>
    [index.name, { type: 'boolean' as const, instructions: index.instructions }]))
  const answers = await judge(env, { query }, questions)
  const selected = env.RAG_INDEXES.filter(index => answers[index.name].probability >= CONFIG.routeThreshold)
  return selected.length ? selected : env.RAG_INDEXES
}
