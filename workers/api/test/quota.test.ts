import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { QUOTA } from '../../shared/contracts.ts'
import { INSUFFICIENT_ANSWER } from '../src/pipeline.ts'
import { PRICE_VERSION, bytesOf, embedMax, rerankMax, searchCost, tokenCost } from '../src/prices.ts'
import { MODEL, USAGE, call, callWithDpop, dpopProof, harness, newDpopKey, newSigner, tokenClaims, type Signer } from './support.ts'

let signer: Signer
const QUERY = 'Hono のミドルウェアの書き方は？'

beforeAll(async () => {
  signer = await newSigner()
})

afterEach(() => {
  vi.useRealTimers()
})

/** 偽の資料 1 件を、並べ替えに渡すときのバイト数。 */
const contextBytes = (kind: string, number: number) => bytesOf(`${kind}/file-${number}.md\n${kind} の資料 ${number} の本文`)
const judgeCost = tokenCost(MODEL, USAGE.judge.prompt_tokens, USAGE.judge.completion_tokens)
const answerCost = tokenCost(MODEL, USAGE.answer.prompt_tokens, USAGE.answer.completion_tokens)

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

describe('回答を作る処理', () => {
  it('最初の検索で足りれば、検索、並べ替え、判定、生成を 1 回ずつ行う', async () => {
    const { env, quota, ai, searches } = harness(signer)
    const response = await callWithDpop(signer, env)
    expect(await response.json()).toEqual({
      answer: '回答です。[1]',
      indexes: ['docs'],
      sources: [
        { ref: 1, path: 'docs/file-1.md', commit: 'abc123', kind: 'docs' },
        { ref: 2, path: 'docs/file-2.md', commit: 'abc123', kind: 'docs' },
      ],
      operation_id: 'op_test',
    })
    expect(searches).toEqual(['docs'])
    expect(ai.kinds()).toEqual(['embed', 'rerank', 'judge', 'answer'])
    expect(quota.stages()).toEqual(['embed', 'search', 'rerank', 'assess', 'generate'])
  })

  it('費用のかかる呼び出しの前に、段階とモデルを台帳に記録する', async () => {
    const { env, quota } = harness(signer)
    await callWithDpop(signer, env)
    const checkpoints = quota.calls.flatMap(call => (call.method === 'checkpoint' ? [[call.stage, call.model]] : []))
    expect(checkpoints).toEqual([
      ['embed', '@cf/baai/bge-m3'],
      ['search', null],
      ['rerank', '@cf/baai/bge-reranker-base'],
      ['assess', MODEL],
      ['generate', MODEL],
    ])
  })

  it('Workers AI の呼び出しは、すべて AI Gateway を通し、キャッシュとログを使わない', async () => {
    const { env, ai } = harness(signer)
    await callWithDpop(signer, env)
    expect(ai.calls).toHaveLength(4)
    for (const call of ai.calls) expect(call.options).toEqual({ gateway: { id: 'rag-gateway', skipCache: true, collectLog: false } })
  })

  it('かかった金額で精算する。使用量の分からない呼び出しは、最大額で数える', async () => {
    const { env, quota, audits } = harness(signer)
    await callWithDpop(signer, env)
    const expected = embedMax(QUERY) + searchCost() + rerankMax(bytesOf(QUERY), [contextBytes('docs', 1), contextBytes('docs', 2)]) + judgeCost + answerCost
    expect(quota.settled()).toEqual({ operationId: 'op_test', amountMicroUsd: expected, outcome: 'completed', reason: undefined })
    expect(expected).toBeLessThan(QUOTA.reservationMicroUsd)
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'completed', amount_microusd: expected, price_version: PRICE_VERSION, model: MODEL, operation_id: 'op_test' })
  })

  it('最初の検索で足りなければ、残りの種類を検索して、もう一度だけ判定する', async () => {
    const { env, quota, ai, searches } = harness(signer)
    ai.judgments = ['INSUFFICIENT', 'SUFFICIENT']
    const response = await callWithDpop(signer, env)
    expect(await response.json()).toMatchObject({ answer: '回答です。[1]', indexes: ['docs', 'source', 'tests'] })
    expect(searches).toEqual(['docs', 'source', 'tests'])
    expect(ai.kinds()).toEqual(['embed', 'rerank', 'judge', 'rerank', 'judge', 'answer'])
    expect(quota.stages()).toEqual(['embed', 'search', 'rerank', 'assess', 'search', 'search', 'rerank', 'assess', 'generate'])
  })

  it('質問の Embedding は 1 回しか作らない', async () => {
    const { env, ai } = harness(signer)
    ai.judgments = ['INSUFFICIENT', 'SUFFICIENT']
    await callWithDpop(signer, env)
    expect(ai.kinds().filter(kind => kind === 'embed')).toHaveLength(1)
  })

  it('追加の検索でも足りなければ、決まった文を返し、回答を生成しない', async () => {
    const { env, quota, ai, audits } = harness(signer)
    ai.judgments = ['INSUFFICIENT']
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ answer: INSUFFICIENT_ANSWER, indexes: ['docs', 'source', 'tests'] })
    expect(ai.kinds()).not.toContain('answer')
    expect(quota.settled()).toMatchObject({ outcome: 'insufficient' })
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'insufficient', http_status: 200 })
  })

  it('追加の検索で上位の資料が変わらなければ、もう一度は判定しない', async () => {
    const { env, ai, hits } = harness(signer)
    ai.judgments = ['INSUFFICIENT']
    hits.source = []
    hits.tests = []
    await callWithDpop(signer, env)
    expect(ai.kinds()).toEqual(['embed', 'rerank', 'judge', 'rerank'])
  })

  it('資料が 1 件も見つからなければ、モデルを呼ばずに、足りないと答える', async () => {
    const { env, ai, hits, searches } = harness(signer)
    hits.docs = []
    hits.source = []
    hits.tests = []
    const response = await callWithDpop(signer, env)
    expect(await response.json()).toMatchObject({ answer: INSUFFICIENT_ANSWER, sources: [] })
    expect(searches).toEqual(['docs', 'source', 'tests'])
    expect(ai.kinds()).toEqual(['embed'])
  })

  it('検索先と種類の違う資料は使わない', async () => {
    const { env, hits } = harness(signer)
    hits.docs = [...hits.docs, { id: 'leak', metadata: { repository: 'hono', kind: 'source', path: 'src/secret.ts', text: '権限のない資料' } }]
    const response = await callWithDpop(signer, env, { claims: { scope: 'rag:query rag:docs' } })
    const body = await response.json() as { sources: { path: string }[] }
    expect(body.sources.map(source => source.path)).toEqual(['docs/file-1.md', 'docs/file-2.md'])
  })

  it('判定の出力を読み取れないときは、資料の不足にせず、503 を返す', async () => {
    const { env, quota, ai, audits } = harness(signer)
    ai.judgments = ['たぶん答えられます']
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable', operation_id: 'op_test' })
    expect(ai.kinds()).not.toContain('answer')
    // 判定の呼び出しは終わっているので、そこまでの金額で精算する。
    expect(quota.settled()).toMatchObject({ outcome: 'failed', reason: 'assess:judgment_unreadable' })
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'failed', http_status: 503, stage: 'assess' })
  })

  it('結果を受け取れなかった呼び出しがあるときは、払い戻さず、費用が不明と記録する', async () => {
    const { env, quota, ai, audits } = harness(signer)
    ai.failOn = kind => kind === 'answer'
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(quota.settled()).toBeUndefined()
    expect(quota.unknown()).toBe('generate:upstream_error')
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'failed', stage: 'generate' })
    expect(audits[0].amount_microusd).toBeUndefined()
  })

  it('台帳が呼び出しを止めたら、その呼び出しを行わずに 503 を返す', async () => {
    const { env, quota, ai } = harness(signer)
    quota.checkpointResponse = (stage, model) => (stage === 'generate' ? { proceed: false, reason: `stopped:model:${model}` } : { proceed: true, reason: null })
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(ai.kinds()).toEqual(['embed', 'rerank', 'judge'])
    // 止められた呼び出しでは費用が発生していないので、そこまでの金額で精算する。
    const expected = embedMax(QUERY) + searchCost() + rerankMax(bytesOf(QUERY), [contextBytes('docs', 1), contextBytes('docs', 2)]) + judgeCost
    expect(quota.settled()).toMatchObject({ outcome: 'failed', amountMicroUsd: expected })
  })

  it('最初の呼び出しの前に止められたら、0 で精算する', async () => {
    const { env, quota, ai } = harness(signer)
    quota.checkpointResponse = () => ({ proceed: false, reason: 'stopped:intake' })
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(ai.calls).toHaveLength(0)
    expect(quota.settled()).toMatchObject({ outcome: 'failed', amountMicroUsd: 0 })
  })

  it('受付から 45 秒で打ち切り、504 を返す', async () => {
    const { env, quota, ai, audits } = harness(signer)
    ai.hangOn = kind => kind === 'judge'
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const headers = { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token) }
    // 時計だけを偽物にする。署名の検証は本物の非同期処理なので、判定の呼び出しに届くまで待ってから時計を進める。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const pending = call(env, { headers })
    while (!ai.kinds().includes('judge')) await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(44_000)
    expect(quota.unknown()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1_500)
    const response = await pending
    expect(response.status).toBe(504)
    expect(await response.json()).toMatchObject({ error: 'deadline_exceeded' })
    expect(quota.unknown()).toBe('assess:deadline')
    expect(audits[0]).toMatchObject({ event: 'api.finished', outcome: 'failed', reason: 'deadline', http_status: 504 })
  })

  it('精算を記録できなくても、回答は返す', async () => {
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

  it('最大額が予約する金額を超えるモデルでは、質問を受け付けない', async () => {
    const { env } = harness(signer, { CF_LLM_MODEL: '@cf/openai/gpt-oss-120b', CF_JUDGE_MODEL: '@cf/openai/gpt-oss-120b' })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await callWithDpop(signer, env)
    spy.mockRestore()
    expect(response.status).toBe(503)
  })

  it.each(['QUOTA', 'REPLAY', 'USER_RATE', 'PSEUDONYM_KEY'] as const)('%s がなければ、質問を受け付けない', async name => {
    const { env, ai } = harness(signer, { [name]: undefined })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await callWithDpop(signer, env)
    spy.mockRestore()
    expect(response.status).toBe(503)
    expect(ai.calls).toHaveLength(0)
  })
})
