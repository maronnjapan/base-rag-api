import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { INSUFFICIENT_ANSWER } from '../src/rag/pipeline.ts'
import { CLAUDE_START, callWithDpop, claudeStream, claudeText, harness, newSigner, readEvents, type Signer } from './support.ts'

let signer: Signer
const query = 'Hono のミドルウェアの書き方は？'
const body = { query, stream: true }

beforeAll(async () => {
  signer = await newSigner()
})

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SSE での応答', () => {
  it.each([
    ['cloudflare', ['回答', 'です。', '[1]']],
    ['claude', ['Claude の', '回答 [1]']],
  ] as const)('回答を断片で送り、最後に JSON の応答と同じ内容を result で送る（%s）', async (LLM_MODE, texts) => {
    const { env, quota, ai, services, audits } = harness(signer, { LLM_MODE })
    const json = await (await callWithDpop(signer, env, { body: { query } })).json()
    const settled = quota.settled()

    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(response.headers.get('x-request-id')).toMatch(/^req_/)
    expect(await readEvents(response)).toEqual([...texts.map(text => ({ event: 'delta', data: { text } })), { event: 'result', data: json }])
    expect(json).toMatchObject({ answer: texts.join(''), provider: LLM_MODE, indexes: ['docs'], operation_id: 'op_test' })
    // かかった金額も、JSON で応答するときと同じである。
    expect(quota.settled()).toEqual(settled)
    expect(audits[1]).toMatchObject({ event: 'api.finished', outcome: 'completed', http_status: 200 })
    expect(audits[1].first_delivery_ms).toBeTypeOf('number')

    // モデルに渡す内容は、ストリームの指定を除いて、JSON で応答するときと同じである。
    const [first, second] = LLM_MODE === 'cloudflare'
      ? ai.calls.filter(call => 'messages' in call.input).map(call => call.input)
      : services.calls.filter(call => call.kind === 'generate').map(call => call.body)
    expect(second).toEqual({ ...first, stream: true })
  })

  it('Workers AI の 2 種類の形の断片を読み、推論の過程は送らない', async () => {
    const { env, ai } = harness(signer)
    ai.streamEvents = [{ choices: [{ delta: { reasoning_content: '推論の過程' } }] }, { choices: [{ delta: { content: 'ルートは、' } }] }, { response: 'app.get で登録する [1]。' }, '[DONE]']
    const events = await readEvents(await callWithDpop(signer, env, { body }))
    expect(events.map(event => event.data.text ?? event.data.answer)).toEqual(['ルートは、', 'app.get で登録する [1]。', 'ルートは、app.get で登録する [1]。'])
  })

  it('資料が足りないときは、決まった文を送る', async () => {
    const { env, services } = harness(signer)
    services.sufficiency = [0.1]
    const events = await readEvents(await callWithDpop(signer, env, { body }))
    expect(events.map(event => event.event)).toEqual(['delta', 'result'])
    expect(events[0].data.text).toBe(INSUFFICIENT_ANSWER)
  })

  it('最初の断片の前に失敗したら、SSE を始めずに HTTP ステータスで伝える', async () => {
    const { env, services, quota } = harness(signer)
    services.respond.assess = () => Response.json({ detail: 'unavailable' }, { status: 500 })
    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(503)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable', operation_id: 'op_test' })
    expect(quota.unknown()).toBe('assess:upstream_error')
  })

  it('送り始めたあとに失敗したら、error を送り、result は送らない', async () => {
    const { env, ai, quota, audits } = harness(signer)
    ai.breakAfter = 1
    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(200)
    const events = await readEvents(response)
    expect(events.map(event => event.event)).toEqual(['delta', 'error'])
    expect(events[1].data).toMatchObject({ error: 'temporarily_unavailable', operation_id: 'op_test' })
    // 途中で終わった生成は、払い戻さない。
    expect(quota.settled()).toBeUndefined()
    expect(quota.unknown()).toBe('generate:upstream_error')
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'failed' })
  })

  it('Workers AI の応答が、終わりの知らせより前に切れたら、error を送り、費用が不明と記録する', async () => {
    const { env, ai, quota } = harness(signer)
    ai.streamEvents = [{ choices: [{ delta: { content: '回答の' } }] }]
    const events = await readEvents(await callWithDpop(signer, env, { body }))
    expect(events).toMatchObject([{ event: 'delta', data: { text: '回答の' } }, { event: 'error', data: { error: 'temporarily_unavailable', operation_id: 'op_test' } }])
    expect(quota.settled()).toBeUndefined()
    expect(quota.unknown()).toBe('generate:upstream_error')
  })

  it.each([
    ['choices の finish_reason', { choices: [{ delta: {}, finish_reason: 'stop' }] }],
    ['いちばん外側の finish_reason', { response: '', finish_reason: 'length' }],
  ])('Workers AI の応答は、[DONE] がなくても、%s が届けば、最後まで届いたものとして扱う', async (_, last) => {
    const { env, ai } = harness(signer)
    ai.streamEvents = [{ choices: [{ delta: { content: '回答です。' }, finish_reason: null }] }, last]
    const events = await readEvents(await callWithDpop(signer, env, { body }))
    expect(events).toMatchObject([{ event: 'delta' }, { event: 'result', data: { answer: '回答です。' } }])
  })

  it.each([
    ['エラーのイベント', [{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]],
    ['終わりの知らせがない切断', []],
  ])('Claude の応答が %s で途切れたら、error を送り、費用が不明と記録する', async (_, rest) => {
    const { env, quota, services } = harness(signer, { LLM_MODE: 'claude' })
    services.respond.generate = () => claudeStream(...CLAUDE_START, claudeText('Claude の'), ...rest)
    const events = await readEvents(await callWithDpop(signer, env, { body }))
    expect(events).toMatchObject([{ event: 'delta', data: { text: 'Claude の' } }, { event: 'error', data: { error: 'temporarily_unavailable', operation_id: 'op_test' } }])
    expect(quota.settled()).toBeUndefined()
    expect(quota.unknown()).toBe('generate:upstream_error')
  })

  it('Claude が途中で回答をやめたら、error を送り、かかった金額で精算する', async () => {
    const { env, quota, services } = harness(signer, { LLM_MODE: 'claude' })
    services.claudeStopReason = 'refusal'
    const events = await readEvents(await callWithDpop(signer, env, { body }))
    expect(events.map(event => event.event)).toEqual(['delta', 'delta', 'error'])
    expect(quota.settled()).toMatchObject({ outcome: 'failed', reason: 'generate:answer_incomplete' })
  })

  it('Claude の混雑は、処理の前に断られたものとして、費用を数えない', async () => {
    const { env, quota, services } = harness(signer, { LLM_MODE: 'claude' })
    services.respond.generate = () => Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, { status: 529 })
    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(503)
    expect(quota.unknown()).toBeUndefined()
    expect(quota.settled()).toMatchObject({ outcome: 'failed', reason: 'upstream_error' })
  })

  it.each(['cloudflare', 'claude'] as const)('回答の文がなければ、503 を返す（%s）', async LLM_MODE => {
    const { env, ai, services } = harness(signer, { LLM_MODE })
    ai.answerText = []
    services.claudeText = []
    expect((await callWithDpop(signer, env, { body })).status).toBe(503)
  })

  it('予約できなかったときは、SSE を始めない', async () => {
    const { env, quota } = harness(signer)
    quota.reserveResponse = () => ({ outcome: 'limited', limit: 'actor_concurrency', retryAfterSeconds: null })
    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(429)
    expect(response.headers.get('content-type')).toContain('application/json')
  })
})
