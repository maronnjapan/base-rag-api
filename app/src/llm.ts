import { createAnthropic } from '@ai-sdk/anthropic'
import { generateText } from 'ai'
import type { Env } from './config.ts'

export type Provider = 'cloudflare' | 'claude'

/** LLM Adapter (SPEC §25)。回答生成モデルの追加・変更はこのファイルで完結する。 */
export async function generate(env: Env, provider: Provider, system: string, prompt: string) {
  if (provider === 'cloudflare') {
    const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }]
    const result: { choices?: { message?: { content?: string } }[]; response?: string } =
      await env.AI.run(env.CF_LLM_MODEL, { messages, max_tokens: 2048 })
    const text = result.choices?.[0]?.message?.content ?? result.response
    if (!text) throw new Error('Workers AI returned no text')
    return text
  }
  const anthropic = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })
  return (await generateText({ model: anthropic(env.CLAUDE_MODEL), system, prompt, maxOutputTokens: 2048 })).text
}
