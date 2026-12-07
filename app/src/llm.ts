import { createAnthropic } from '@ai-sdk/anthropic'
import { generateText, streamText } from 'ai'
import { EventSourceParserStream } from 'eventsource-parser/stream'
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

/** generate と同じ入力で、回答の文を、LLM が生成した順に断片で返す。SSE で応答するときに使う。 */
export async function* generateStream(env: Env, provider: Provider, system: string, prompt: string) {
  if (provider === 'cloudflare') {
    const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }]
    // stream: true を付けると、Workers AI は SSE の本文をバイト列のストリームで返す。モデル名の型が string で戻り値の型が決まらないので、型を明示する。
    const body = await env.AI.run(env.CF_LLM_MODEL, { messages, max_tokens: 2048, stream: true }) as unknown as ReadableStream<BufferSource>
    let empty = true
    for await (const { data } of body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())) {
      if (data === '[DONE]') break
      const chunk: { choices?: { delta?: { content?: string } }[]; response?: string } = JSON.parse(data)
      const text = chunk.choices?.[0]?.delta?.content ?? chunk.response
      if (!text) continue
      empty = false
      yield text
    }
    if (empty) throw new Error('Workers AI returned no text')
    return
  }
  const anthropic = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })
  // 失敗は fullStream に error として届くので、ここで例外にする。既定の onError は同じエラーをログに出すので止める。
  const { fullStream } = streamText({ model: anthropic(env.CLAUDE_MODEL), system, prompt, maxOutputTokens: 2048, onError() {} })
  for await (const part of fullStream) {
    if (part.type === 'error') throw part.error
    if (part.type === 'text-delta') yield part.text
  }
}
