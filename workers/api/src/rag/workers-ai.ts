import type { ApiEnv } from '../env.ts'
import type { Meter } from '../meter.ts'

/** 回答を作る処理の、それぞれの段階に渡すもの。費用のかかる呼び出しは、すべて `meter` を通す。 */
export interface RagDeps {
  env: ApiEnv
  meter: Meter
}

/** Workers AI のモデルを呼び出す。 */
export function runWorkersAi(env: ApiEnv, model: string, input: Record<string, unknown>): Promise<unknown> {
  const ai = env.AI as unknown as { run(model: string, input: unknown, options?: unknown): Promise<unknown> }
  // AI Gateway を通すときも、応答のキャッシュは使わず、質問と回答の本文はログに残さない。
  return ai.run(model, input, env.AI_GATEWAY_ID ? { gateway: { id: env.AI_GATEWAY_ID, skipCache: true, collectLog: false } } : undefined)
}
