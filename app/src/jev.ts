import { createGateway } from '@ai-sdk/gateway'
import { experimental_decide as decide } from 'ai'
import { CONFIG, type Env } from './config.ts'

type Decide = Parameters<typeof decide>[0]

/** Jev 共通 Adapter (SPEC §19)。Jev への接続方法を変えるときはこのファイルだけを変更する。 */
export async function judge<const Q extends Decide['questions']>(env: Env, state: Decide['state'], questions: Q) {
  const gateway = createGateway({ apiKey: env.AI_GATEWAY_API_KEY })
  const { answers } = await decide({ model: gateway.decisionModel(CONFIG.jev), state, questions })
  return answers
}
