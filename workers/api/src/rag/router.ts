import { StopError } from '../meter.ts'
import { CONFIG, type Index } from './config.ts'
import { judge } from './jev.ts'
import type { RagDeps } from './workers-ai.ts'

/**
 * 最初に検索する資料の種類を、Jev の判定で選ぶ（SPEC §20）。
 * 種類ごとに、検索する必要があるかを判定させ、確率が閾値以上の種類をすべて選ぶ。1 つも選ばれなければ、すべて選ぶ。
 * `permitted` は、送信者が検索できる種類である。ほかの種類は、判定にも出さない。
 */
export async function route(deps: RagDeps, query: string, permitted: Index[]): Promise<Index[]> {
  // 検索できる種類が 1 つなら、選ぶ余地がないので判定しない。
  if (permitted.length === 1) return permitted
  const questions = Object.fromEntries(permitted.map(index => [index.name, { type: 'boolean' as const, instructions: index.instructions }]))
  try {
    const answers = await judge(deps, 'route', { query }, questions)
    const selected = permitted.filter(index => answers[index.name].probability >= CONFIG.routeThreshold)
    return selected.length ? selected : permitted
  } catch (error) {
    // 制限時間を過ぎたときと、台帳が止めたときは、処理を続けない。
    if (error instanceof StopError) throw error
    // 選べなくても、すべての種類を検索すれば答えられる。結果を受け取れなかった判定は、最大額で数える。
    deps.meter.assumeMaximum('route')
    console.error(JSON.stringify({ event: 'api.route_failed', message: String(error).slice(0, 300) }))
    return permitted
  }
}
