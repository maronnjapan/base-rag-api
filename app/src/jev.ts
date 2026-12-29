import { createTypeSafeAi } from '@ai-sdk/typesafe-ai'
import { experimental_decide as decide } from 'ai'
import { CONFIG, type Env } from './config.ts'

type Decide = Parameters<typeof decide>[0]

/** Jev 共通 Adapter (SPEC §19)。TypeSafe AI の API を直接呼び出す。Jev への接続方法を変えるときはこのファイルだけを変更する。 */
export async function judge<const Q extends Decide['questions']>(env: Env, state: Decide['state'], questions: Q) {
  const typesafe = createTypeSafeAi({ apiKey: env.TYPESAFE_API_KEY })
  const { answers } = await decide({ model: typesafe.decisionModel(CONFIG.jev), state, questions })
  return answers
}
