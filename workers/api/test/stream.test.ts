import { beforeAll, describe, expect, it } from 'vitest'
import { INSUFFICIENT_ANSWER } from '../src/pipeline.ts'
import { callWithDpop, harness, newSigner, readEvents, type Signer } from './support.ts'

let signer: Signer
const body = { query: 'Hono のミドルウェアの書き方は？', stream: true }

beforeAll(async () => {
  signer = await newSigner()
})

describe('SSE での応答', () => {
  it('回答を断片で送り、正常に終わったときだけ result を送る', async () => {
    const { env, quota, audits } = harness(signer)
    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(response.headers.get('x-request-id')).toMatch(/^req_/)
    const events = await readEvents(response)
    expect(events.map(event => event.event)).toEqual(['delta', 'delta', 'delta', 'result'])
    expect(events.slice(0, 3).map(event => event.data.text)).toEqual(['回答', 'です。', '[1]'])
    expect(events[3].data).toMatchObject({ answer: '回答です。[1]', indexes: ['docs'], operation_id: 'op_test' })
    expect(quota.settled()).toMatchObject({ outcome: 'completed' })
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'completed', http_status: 200 })
    expect(audits[0].first_delivery_ms).toBeTypeOf('number')
  })

  it('資料が足りないときは、決まった文を送る', async () => {
    const { env, ai } = harness(signer)
    ai.judgments = ['INSUFFICIENT']
    const events = await readEvents(await callWithDpop(signer, env, { body }))
    expect(events.map(event => event.event)).toEqual(['delta', 'result'])
    expect(events[0].data.text).toBe(INSUFFICIENT_ANSWER)
  })

  it('最初の断片の前に失敗したら、SSE を始めずに HTTP ステータスで伝える', async () => {
    const { env, ai, quota } = harness(signer)
    ai.failOn = kind => kind === 'judge'
    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(503)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable', operation_id: 'op_test' })
    expect(quota.unknown()).toBe('assess:upstream_error')
  })

  it('送り始めたあとに失敗したら、error を送り、result は送らない', async () => {
    const { env, ai, quota, audits } = harness(signer)
    ai.breakStream = true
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

  it('予約できなかったときは、SSE を始めない', async () => {
    const { env, quota } = harness(signer)
    quota.reserveResponse = () => ({ outcome: 'limited', limit: 'actor_concurrency', retryAfterSeconds: null })
    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(429)
    expect(response.headers.get('content-type')).toContain('application/json')
  })
})
