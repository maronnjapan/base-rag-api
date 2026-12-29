import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { QUOTA } from '../../shared/contracts.ts'
import { PRICE_VERSION, bytesOf, embedMax, judgeMax, rerankMax, searchCost, tokenCost } from '../src/prices.ts'
import { CLAUDE_MODEL, JEV_MODEL, MODEL, USAGE, call, callWithDpop, dpopProof, harness, newDpopKey, newSigner, tokenClaims, type Signer } from './support.ts'

let signer: Signer
const QUERY = 'Hono のミドルウェアの書き方は？'

beforeAll(async () => {
  signer = await newSigner()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** 偽の資料 1 件を、並べ替えに渡すときのバイト数。 */
const contextBytes = (kind: string, number: number) => bytesOf(`${kind}/file-${number}.md\n${kind} の資料 ${number} の本文`)
/** Jev の判定 1 回の金額。 */
const JUDGE_COST = tokenCost(JEV_MODEL, USAGE.jev.input_tokens, 0)
const WORKERS_AI_COST = tokenCost(MODEL, USAGE.workersAi.prompt_tokens, USAGE.workersAi.completion_tokens)
const CLAUDE_COST = tokenCost(CLAUDE_MODEL, USAGE.claude.input_tokens, USAGE.claude.output_tokens)
/** 質問の Embedding、検索、並べ替えの金額。偽の Workers AI は使用量を返さないので、最大額になる。 */
const RETRIEVAL_COST = embedMax(QUERY) + searchCost() + rerankMax(bytesOf(QUERY), [contextBytes('docs', 1), contextBytes('docs', 2)])

describe('利用者ごとの回数制限', () => {
  it('上限を超えたら 429 と Retry-After を返し、質問を実行しない', async () => {
    const { env, rate, quota, ai, audits } = harness(signer)
    rate.success = false
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('60')
    expect(await response.json()).toMatchObject({ error: 'rate_limited' })
    expect(audits).toMatchObject([{ event: 'api.rejected', reason: 'rate_limited' }])
    expect(quota.calls).toHaveLength(0)
    expect(ai.calls).toHaveLength(0)
  })

  it('利用者の仮名ごとに数える', async () => {
    const { env, rate } = harness(signer)
    await callWithDpop(signer, env, { claims: { sub: 'user-a' } })
    await callWithDpop(signer, env, { claims: { sub: 'user-a' } })
    await callWithDpop(signer, env, { claims: { sub: 'user-b' } })
    expect(rate.keys[0]).toMatch(/^v1_[0-9a-f]{32}$/)
    expect(rate.keys[0]).toBe(rate.keys[1])
    expect(rate.keys[2]).not.toBe(rate.keys[0])
  })
})

describe('予算の予約', () => {
  it('検索の前に、決めた金額を予約して開始を記録する', async () => {
    const { env, quota } = harness(signer)
    await callWithDpop(signer, env)
    expect(quota.calls.slice(0, 3).map(call => call.method)).toEqual(['reserve', 'start', 'checkpoint'])
    expect(quota.reserved()).toMatchObject({ amountMicroUsd: QUOTA.reservationMicroUsd, priceVersion: PRICE_VERSION })
    expect(quota.reserved()?.requestId).toMatch(/^req_/)
    expect(quota.calls[0].ledger).toMatch(/^ledger-[A-D]$/)
    expect(quota.calls[0].ledger).toBe(`ledger-${quota.reserved()?.ledger}`)
  })

  it('同じ利用者は、いつも同じ台帳を使う', async () => {
    const { env, quota } = harness(signer)
    await callWithDpop(signer, env, { claims: { sub: 'user-a' } })
    await callWithDpop(signer, env, { claims: { sub: 'user-a' } })
    const ledgers = quota.calls.filter(call => call.method === 'reserve').map(call => call.ledger)
    expect(ledgers[0]).toBe(ledgers[1])
  })

  it('利用者 ID と質問の本文を、台帳に渡さない', async () => {
    const { env, quota } = harness(signer)
    await callWithDpop(signer, env, { claims: { sub: 'user-secret-id' }, body: { query: '秘密の質問' }, headers: { 'Idempotency-Key': 'key-secret' } })
    const sent = JSON.stringify(quota.calls)
    for (const secret of ['user-secret-id', '秘密の質問', 'key-secret']) expect(sent).not.toContain(secret)
  })

  it('Idempotency-Key が同じなら同じ質問、違えば別の質問として予約する', async () => {
    const { env, quota } = harness(signer)
    const key = await newDpopKey()
    const send = (idempotencyKey: string | undefined, sub = 'user-a', query = QUERY) =>
      callWithDpop(signer, env, { key, claims: { sub }, body: { query }, headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {} })
    await send('key-1')
    await send('key-1')
    await send('key-2')
    await send('key-1', 'user-b')
    await send('key-1', 'user-a', '別の質問')
    await send(undefined)
    await send(undefined)
    const requests = quota.calls.flatMap(call => (call.method === 'reserve' ? [call.request] : []))
    expect(requests[1].operationKey).toBe(requests[0].operationKey)
    expect(requests[1].inputHash).toBe(requests[0].inputHash)
    expect(requests[2].operationKey).not.toBe(requests[0].operationKey)
    expect(requests[3].operationKey).not.toBe(requests[0].operationKey)
    // 同じキーで本文が違うときは、同じ質問のキーのまま、本文のハッシュだけが変わる。
    expect(requests[4].operationKey).toBe(requests[0].operationKey)
    expect(requests[4].inputHash).not.toBe(requests[0].inputHash)
    // キーを付けない質問は、1 件ずつ別の質問になる。
    expect(requests[6].operationKey).not.toBe(requests[5].operationKey)
  })

  it('形式の正しくない Idempotency-Key には 400 を返す', async () => {
    const { env, quota } = harness(signer)
    for (const key of ['a b', 'a'.repeat(129), 'キー']) {
      const response = await callWithDpop(signer, env, { headers: { 'Idempotency-Key': encodeURI(key) === key ? key : 'bad key' } })
      expect(response.status).toBe(400)
    }
    expect(quota.calls).toHaveLength(0)
  })

  it('同じ質問の再送には 409 を返し、もう一度は実行しない', async () => {
    const { env, quota, ai, audits } = harness(signer)
    quota.reserveResponse = () => ({ outcome: 'duplicate', operationId: 'op_first', state: 'settled', sameInput: true })
    const response = await callWithDpop(signer, env, { headers: { 'Idempotency-Key': 'key-1' } })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'duplicate_request', operation_id: 'op_first', state: 'settled', same_input: true })
    expect(audits).toMatchObject([{ event: 'api.finished', outcome: 'duplicate', operation_id: 'op_first', http_status: 409 }])
    expect(quota.calls.map(call => call.method)).toEqual(['reserve'])
    expect(ai.calls).toHaveLength(0)
  })

  it('上限に達していたら 429 と、再開までの秒数を返す', async () => {
    const { env, quota, ai } = harness(signer)
    quota.reserveResponse = () => ({ outcome: 'limited', limit: 'actor_daily_count', retryAfterSeconds: 3600 })
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('3600')
    expect(await response.json()).toMatchObject({ error: 'limit_reached', limit: 'actor_daily_count' })
    expect(ai.calls).toHaveLength(0)
  })

  it('再開の時刻が分からない上限では、Retry-After を付けない', async () => {
    const { env, quota } = harness(signer)
    quota.reserveResponse = () => ({ outcome: 'limited', limit: 'ledger_concurrency', retryAfterSeconds: null })
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBeNull()
  })

  it('受付を止めているときは 503 を返し、止めた理由は応答に書かない', async () => {
    const { env, quota, ai, audits } = harness(signer)
    quota.reserveResponse = () => ({ outcome: 'stopped', reason: 'audit_backlog' })
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(JSON.stringify(await response.json())).not.toContain('audit_backlog')
    expect(audits).toMatchObject([{ event: 'api.finished', outcome: 'stopped', reason: 'audit_backlog' }])
    expect(ai.calls).toHaveLength(0)
  })

  it('台帳に届かないときは 503 を返し、質問を実行しない', async () => {
    const { env, quota, ai } = harness(signer)
    quota.unreachable = true
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(ai.calls).toHaveLength(0)
  })

  it('開始を記録できなかった予約では、質問を実行しない', async () => {
    const { env, quota, ai } = harness(signer)
    quota.startResponse = { started: false, state: 'cancelled' as never }
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(ai.calls).toHaveLength(0)
  })
})

describe('費用のかかる呼び出し', () => {
  it('呼び出す前に、段階とモデルを台帳に記録する', async () => {
    const { env, quota } = harness(signer)
    await callWithDpop(signer, env)
    const checkpoints = quota.calls.flatMap(call => (call.method === 'checkpoint' ? [[call.stage, call.model]] : []))
    expect(checkpoints).toEqual([
      ['route', JEV_MODEL],
      ['embed', '@cf/baai/bge-m3'],
      ['search', null],
      ['rerank', '@cf/baai/bge-reranker-base'],
      ['assess', JEV_MODEL],
      ['generate', MODEL],
    ])
  })

  it('Workers AI の呼び出しは、すべて AI Gateway を通し、キャッシュとログを使わない', async () => {
    const { env, ai } = harness(signer)
    await callWithDpop(signer, env)
    expect(ai.calls).toHaveLength(3)
    for (const call of ai.calls) expect(call.options).toEqual({ gateway: { id: 'rag-gateway', skipCache: true, collectLog: false } })
  })

  it('かかった金額で精算する。使用量の分からない呼び出しは、最大額で数える', async () => {
    const { env, quota, audits } = harness(signer)
    await callWithDpop(signer, env)
    const expected = JUDGE_COST + RETRIEVAL_COST + JUDGE_COST + WORKERS_AI_COST
    expect(quota.settled()).toEqual({ operationId: 'op_test', amountMicroUsd: expected, outcome: 'completed', reason: undefined })
    expect(expected).toBeLessThan(QUOTA.reservationMicroUsd)
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'completed', amount_microusd: expected, price_version: PRICE_VERSION, model: MODEL, operation_id: 'op_test' })
  })

  it('Claude の回答は、Claude の単価で精算する', async () => {
    const { env, quota, services, audits } = harness(signer)
    services.complexity = 'high'
    await callWithDpop(signer, env)
    expect(quota.settled()).toMatchObject({ amountMicroUsd: JUDGE_COST + RETRIEVAL_COST + JUDGE_COST + CLAUDE_COST, outcome: 'completed' })
    expect(audits[0]).toMatchObject({ model: CLAUDE_MODEL })
  })

  it('検索先の判定が失敗したときは、その判定を最大額で数えて、処理を続ける', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { env, quota, services } = harness(signer)
    services.respond.route = () => Response.json({ detail: 'unavailable' }, { status: 500 })
    await callWithDpop(signer, env)
    const { state, questions } = services.last('route').body
    const contexts = [contextBytes('docs', 1), contextBytes('docs', 2), contextBytes('source', 1), contextBytes('tests', 1)]
    const amount = quota.settled()!.amountMicroUsd
    const others = embedMax(QUERY) + searchCost() * 3 + rerankMax(bytesOf(QUERY), contexts) + JUDGE_COST + WORKERS_AI_COST
    // 渡した問いは、送るときに type の名前が boolean から noul に変わる。最大額は、変わる前の長さで計算する。
    expect(amount - others).toBe(judgeMax(bytesOf(JSON.stringify({ state, questions }).replaceAll('"noul"', '"boolean"'))))
    expect(quota.settled()).toMatchObject({ outcome: 'completed' })
    expect(quota.unknown()).toBeUndefined()
  })

  it.each([400, 401, 402, 429, 529])('相手が処理の前に断った呼び出し（HTTP %i）は、0 で数える', async status => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { env, quota, services } = harness(signer, { LLM_MODE: 'claude' })
    services.respond.generate = () => Response.json({ type: 'error', error: { type: 'error', message: 'rejected' } }, { status })
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    // 自動では、やり直さない。
    expect(services.kinds().filter(kind => kind === 'generate')).toHaveLength(1)
    expect(quota.unknown()).toBeUndefined()
    expect(quota.settled()).toMatchObject({ outcome: 'failed', reason: 'upstream_error', amountMicroUsd: JUDGE_COST + RETRIEVAL_COST + JUDGE_COST })
  })

  it.each([500, 504])('処理を始めたかもしれない失敗（HTTP %i）は、払い戻さず、費用が不明と記録する', async status => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { env, quota, services } = harness(signer, { LLM_MODE: 'claude' })
    services.respond.generate = () => Response.json({ type: 'error', error: { type: 'api_error', message: 'failed' } }, { status })
    expect((await callWithDpop(signer, env)).status).toBe(503)
    expect(services.kinds().filter(kind => kind === 'generate')).toHaveLength(1)
    expect(quota.settled()).toBeUndefined()
    expect(quota.unknown()).toBe('generate:upstream_error')
  })

  it('Workers AI の結果を受け取れなかったときも、払い戻さず、費用が不明と記録する', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { env, quota, ai, audits } = harness(signer)
    ai.failOn = kind => kind === 'generate'
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(quota.settled()).toBeUndefined()
    expect(quota.unknown()).toBe('generate:upstream_error')
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'failed', stage: 'generate' })
    expect(audits[0].amount_microusd).toBeUndefined()
  })

  it('台帳が呼び出しを止めたら、その呼び出しを行わずに 503 を返す', async () => {
    const { env, quota, ai, services } = harness(signer)
    quota.checkpointResponse = (stage, model) => (stage === 'generate' ? { proceed: false, reason: `stopped:model:${model}` } : { proceed: true, reason: null })
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(ai.kinds()).toEqual(['embed', 'rerank'])
    expect(services.kinds()).toEqual(['route', 'assess'])
    // 止められた呼び出しでは費用が発生していないので、そこまでの金額で精算する。
    expect(quota.settled()).toMatchObject({ outcome: 'failed', amountMicroUsd: JUDGE_COST + RETRIEVAL_COST + JUDGE_COST })
  })

  it('最初の呼び出しの前に止められたら、すべての種類を検索することはせず、0 で精算する', async () => {
    const { env, quota, ai, services } = harness(signer)
    quota.checkpointResponse = () => ({ proceed: false, reason: `stopped:model:${JEV_MODEL}` })
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(ai.calls).toHaveLength(0)
    expect(services.calls).toHaveLength(0)
    expect(quota.settled()).toMatchObject({ outcome: 'failed', amountMicroUsd: 0 })
  })

  it('受付から 45 秒で打ち切り、待っていた呼び出しを中断して、504 を返す', async () => {
    const { env, quota, services, audits } = harness(signer)
    services.hangOn = kind => kind === 'assess'
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const headers = { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token) }
    // 時計だけを偽物にする。署名の検証は本物の非同期処理なので、判定の呼び出しに届くまで待ってから時計を進める。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const pending = call(env, { headers })
    while (!services.kinds().includes('assess')) await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(44_000)
    expect(quota.unknown()).toBeUndefined()
    expect(services.aborted).toEqual([])
    await vi.advanceTimersByTimeAsync(1_500)
    const response = await pending
    expect(response.status).toBe(504)
    expect(await response.json()).toMatchObject({ error: 'deadline_exceeded' })
    expect(services.aborted).toEqual(['assess'])
    expect(quota.unknown()).toBe('assess:deadline')
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'failed', reason: 'deadline', http_status: 504 })
  })

  it('精算を記録できなくても、回答は返す', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { env, quota } = harness(signer)
    const original = quota.namespace.get
    quota.namespace.get = ledger => ({ ...original(ledger), settle: async () => { throw new Error('unreachable') } })
    expect((await callWithDpop(signer, env)).status).toBe(200)
  })
})

describe('記録', () => {
  it('質問、回答、トークン、利用者 ID を記録に書かない', async () => {
    const { env, audits } = harness(signer)
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation(line => void logs.push(String(line)))
    const key = await newDpopKey()
    await callWithDpop(signer, env, { key, claims: { sub: 'user-secret-id' }, body: { query: '秘密の質問' } })
    spy.mockRestore()
    const recorded = JSON.stringify(audits) + logs.join('\n')
    for (const secret of ['user-secret-id', '秘密の質問', '回答です', key.jkt]) expect(recorded).not.toContain(secret)
    expect(recorded).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/)
    expect(audits[0].actor_ref).toMatch(/^v1_[0-9a-f]{32}$/)
    expect(audits[0].grant_ref).toMatch(/^g_[0-9a-f]{16}$/)
    expect(audits[0].hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it.each(['route', 'assess', 'generate'] as const)('相手がエラーの応答に質問を書いて返しても、ログに書かない（%s）', async kind => {
    const { env, services } = harness(signer, { LLM_MODE: 'claude' })
    const secret = '秘密の質問'
    services.respond[kind] = () => Response.json({ detail: `invalid: ${secret}`, error: { message: `invalid: ${secret}` } }, { status: 422 })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await callWithDpop(signer, env, { body: { query: secret } })
    const logged = errors.mock.calls.map(([line]) => String(line)).join('\n')
    expect(logged).toContain(`${kind === 'generate' ? 'Anthropic' : 'TypeSafe AI'}: AI_APICallError (HTTP 422)`)
    expect(logged).not.toContain(secret)
  })

  it('拒否の記録を Queue に送る件数を抑える', async () => {
    const { env, audits } = harness(signer)
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    for (let count = 0; count < 70; count += 1) await callWithDpop(signer, env, { claims: { scope: 'openid' } })
    spy.mockRestore()
    expect(audits).toHaveLength(60)
  })
})

describe('設定の誤り', () => {
  it('単価の分からないモデルでは、質問を受け付けない', async () => {
    const { env, quota, ai } = harness(signer, { CF_LLM_MODEL: '@cf/unknown/model' })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await callWithDpop(signer, env)
    spy.mockRestore()
    expect(response.status).toBe(503)
    expect(quota.calls).toHaveLength(0)
    expect(ai.calls).toHaveLength(0)
  })

  it.each([
    ['単価の分からない Claude のモデル', { CLAUDE_MODEL: 'claude-unknown' }],
    ['知らない LLM_MODE', { LLM_MODE: 'openai' as never }],
    ['検索先のない設定', { RAG_INDEXES: [] }],
  ])('%s では、質問を受け付けない', async (_, overrides) => {
    const { env, quota } = harness(signer, overrides)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await callWithDpop(signer, env)).status).toBe(503)
    expect(quota.calls).toHaveLength(0)
  })

  it('Claude を使わない設定では、Anthropic の API キーと、Claude のモデルの単価がなくてもよい', async () => {
    const { env } = harness(signer, { LLM_MODE: 'cloudflare', ANTHROPIC_API_KEY: undefined, CLAUDE_MODEL: 'claude-unknown' })
    expect((await callWithDpop(signer, env)).status).toBe(200)
  })

  it.each(['QUOTA', 'REPLAY', 'USER_RATE', 'PSEUDONYM_KEY', 'TYPESAFE_API_KEY', 'ANTHROPIC_API_KEY'] as const)('%s がなければ、質問を受け付けない', async name => {
    const { env, ai } = harness(signer, { [name]: undefined })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await callWithDpop(signer, env)
    spy.mockRestore()
    expect(response.status).toBe(503)
    expect(ai.calls).toHaveLength(0)
  })
})
