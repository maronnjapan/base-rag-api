import { createTypeSafeAi } from '@ai-sdk/typesafe-ai'
import { experimental_decide as decide } from 'ai'
import { bytesOf, judgeMax, usageCost } from '../prices.ts'
import { CONFIG } from './config.ts'
import { UpstreamError } from './errors.ts'
import type { RagDeps } from './workers-ai.ts'

type Decide = Parameters<typeof decide>[0]

/**
 * Jev に、`state` についての問いを判定させる（SPEC §19）。TypeSafe AI の API を直接呼び出す。
 * 答えがそろっていない応答と、形の正しくない応答は、AI SDK がエラーにする。
 * Jev への接続方法を変えるときは、このファイルだけを変える。
 */
export async function judge<const Q extends Decide['questions']>({ env, meter }: RagDeps, stage: 'route' | 'assess', state: Decide['state'], questions: Q) {
  const model = createTypeSafeAi({ apiKey: env.TYPESAFE_API_KEY }).decisionModel(CONFIG.jev)
  const { answers } = await meter.call(
    stage,
    CONFIG.jev,
    judgeMax(bytesOf(JSON.stringify({ state, questions }))),
    // 失敗した呼び出しを、自動ではやり直さない。費用が予約した金額を超えるのを防ぐためである。
    signal => decide({ model, state, questions, maxRetries: 0, abortSignal: signal }).catch(error => {
      throw new UpstreamError('TypeSafe AI', error)
    }),
    result => usageCost(CONFIG.jev, result.usage),
  )
  return answers
}
