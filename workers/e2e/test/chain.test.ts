import { reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLAUDE_MODEL, JEV_MODEL, callWithDpop, call, dpopProof, harness, newDpopKey, newSigner, tokenClaims } from '../../api/test/support.ts'
import migration from '../../audit/migrations/0001_audit.sql?raw'
import { handleAuditBatch } from '../../audit/src/consumer.ts'
import { LEDGERS, QUOTA } from '../../shared/contracts.ts'

/**
 * Worker をつないだテスト。
 *
 * API Worker の処理に、state Worker の本物の Durable Object（台帳と、DPoP proof の記録）を渡す。
 * 台帳が Queue に送った監査記録は、Audit Worker の処理で D1 と R2 に保存し、受け取りを台帳に知らせる。
 * Worker ごとのテストは相手を偽物にしているので、呼び出しの形が食い違っていても気づけない。ここで、本物どうしを確かめる。
 *
 * このフォルダは型検査をしない。API Worker は DOM の型で、state と audit は workerd の型で検査していて、1 つの設定では両方を検査できないためである。
 */

const QUEUE = 'rag-e2e-audit'
let sendBatch
let signer

/** 4 つの台帳の状態。 */
function statuses() {
  return exports.LedgerReader.statuses()
}

async function totals() {
  const all = await statuses()
  return {
    settled: all.reduce((sum, status) => sum + status.settledMicroUsd, 0),
    held: all.reduce((sum, status) => sum + status.heldMicroUsd, 0),
    running: all.reduce((sum, status) => sum + status.running, 0),
    unknown: all.reduce((sum, status) => sum + status.unknown, 0),
    auditPending: all.reduce((sum, status) => sum + status.auditPending, 0),
  }
}

/** 台帳が Queue に送った監査記録。 */
function ledgerEvents() {
  return sendBatch.mock.calls.flatMap(([messages]) => [...messages].map(message => message.body))
}

/** 本物の台帳と、本物の DPoP proof の記録を使う API を用意する。 */
function api() {
  return harness(signer, { QUOTA: exports.Quota, REPLAY: exports.Replay })
}

/** 4 つの台帳で、指定した対象を止める。 */
async function stopAll(scope) {
  for (const ledger of LEDGERS) await exports.Quota.getByName(`ledger-${ledger}`).setStop(scope, 'テスト', 'operator-1', ledger)
}

/** Audit Worker の処理に、記録を Queue のメッセージとして渡す。 */
async function store(events) {
  const messages = events.map((body, index) => ({ id: `msg-${index}-${crypto.randomUUID()}`, timestamp: new Date(), body, ack: vi.fn(), retry: vi.fn() }))
  await handleAuditBatch(QUEUE, messages, { db: env.AUDIT_DB, bucket: env.AUDIT_BUCKET, receipts: exports.AuditReceipts, now: () => new Date() })
  return messages
}

beforeEach(async () => {
  signer = await newSigner()
  const statements = migration.replace(/^\s*--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean)
  await env.AUDIT_DB.batch(statements.map(statement => env.AUDIT_DB.prepare(statement)))
  sendBatch = vi.spyOn(env.AUDIT_QUEUE, 'sendBatch').mockResolvedValue({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  await reset()
})

describe('API と台帳', () => {
  it('質問 1 件で、台帳が予約から精算まで進む', async () => {
    const { env: apiEnv, audits } = api()
    const response = await callWithDpop(signer, apiEnv)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.operation_id).toMatch(/^op_/)

    const after = await totals()
    // 実際にかかった金額だけが確定し、予約した金額は残らない。
    expect(after.settled).toBeGreaterThan(0)
    expect(after.settled).toBeLessThan(QUOTA.reservationMicroUsd)
    expect(after).toMatchObject({ held: 0, running: 0, unknown: 0 })
    // API が記録した金額と、台帳が確定した金額は同じである。
    const finished = audits.find(event => event.event === 'api.finished')
    expect(finished).toMatchObject({ outcome: 'completed', operation_id: body.operation_id, amount_microusd: after.settled })
  })

  it('Claude で答えた質問でも、実行環境の fetch を通して、予約から精算まで進む', async () => {
    const { env: apiEnv, services, audits } = api()
    services.complexity = 'high'
    const response = await callWithDpop(signer, apiEnv, { body: { query: 'Hono のミドルウェアの書き方は？', stream: true } })
    expect(response.status).toBe(200)
    const events = await response.text()
    expect(events).toContain('event: result')
    expect(events).toContain('"provider":"claude"')
    expect(await totals()).toMatchObject({ held: 0, running: 0, unknown: 0 })
    expect(audits.find(event => event.event === 'api.finished')).toMatchObject({ outcome: 'completed', model: CLAUDE_MODEL, amount_microusd: (await totals()).settled })
  })

  it('同じ Idempotency-Key の再送は、モデルを呼ばずに 409 を返す', async () => {
    const { env: apiEnv, ai, services } = api()
    const headers = { 'Idempotency-Key': 'retry-1' }
    const first = await callWithDpop(signer, apiEnv, { headers })
    expect(first.status).toBe(200)
    const calls = ai.calls.length + services.calls.length
    const settled = (await totals()).settled

    const second = await callWithDpop(signer, apiEnv, { headers })
    expect(second.status).toBe(409)
    expect(await second.json()).toMatchObject({ error: 'duplicate_request', state: 'settled', same_input: true })
    expect(ai.calls.length + services.calls.length).toBe(calls)
    expect((await totals()).settled).toBe(settled)
  })

  it('同じ DPoP proof は、2 回目から受け付けない', async () => {
    const { env: apiEnv } = api()
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const headers = { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token) }
    expect((await call(apiEnv, { headers })).status).toBe(200)
    const replayed = await call(apiEnv, { headers: { ...headers, 'Idempotency-Key': 'another-question' } })
    expect(replayed.status).toBe(401)
  })

  it('Workers AI の応答を受け取れなかった質問は、予約した金額が確保されたまま残る', async () => {
    const { env: apiEnv, ai } = api()
    ai.failOn = kind => kind === 'generate'
    const response = await callWithDpop(signer, apiEnv)
    expect(response.status).toBe(503)
    expect(await totals()).toMatchObject({ settled: 0, held: QUOTA.reservationMicroUsd, running: 0, unknown: 1 })
  })

  it('受付を止めた台帳は予約を断り、再開すると受け付ける', async () => {
    const { env: apiEnv, ai, services } = api()
    await stopAll('intake')
    const stopped = await callWithDpop(signer, apiEnv)
    expect(stopped.status).toBe(503)
    expect(ai.calls).toHaveLength(0)
    expect(services.calls).toHaveLength(0)

    for (const ledger of LEDGERS) await exports.Quota.getByName(`ledger-${ledger}`).clearStop('intake', 'operator-1', ledger)
    expect((await callWithDpop(signer, apiEnv)).status).toBe(200)
  })

  it('モデルの呼び出しを止めた台帳では、そのモデルを呼ばずに終える', async () => {
    const { env: apiEnv, ai, services } = api()
    await stopAll(`model:${apiEnv.CF_LLM_MODEL}`)
    expect((await callWithDpop(signer, apiEnv)).status).toBe(503)
    // 回答の生成の前に終わり、判定までの費用で精算される。
    expect(ai.kinds()).toEqual(['embed', 'rerank'])
    expect(services.kinds()).toEqual(['route', 'assess'])

    await stopAll(`model:${JEV_MODEL}`)
    expect((await callWithDpop(signer, apiEnv)).status).toBe(503)
    // 最初に呼ぶのは Jev なので、何も呼ばれない。
    expect(ai.calls).toHaveLength(2)
    expect(services.calls).toHaveLength(2)
    expect(await totals()).toMatchObject({ held: 0, running: 0, unknown: 0 })
  })
})

describe('台帳と監査記録の保存', () => {
  it('保存された記録の受け取りが台帳に届き、未確認の記録がなくなる', async () => {
    const { env: apiEnv, audits } = api()
    expect((await callWithDpop(signer, apiEnv)).status).toBe(200)
    await vi.waitFor(() => expect(ledgerEvents().map(event => event.event)).toEqual(expect.arrayContaining(['quota.reserved', 'quota.started', 'quota.settled'])))
    expect((await totals()).auditPending).toBeGreaterThan(0)

    // 台帳の記録と、API の記録を、同じ Queue のメッセージとして保存する。
    const events = [...ledgerEvents(), ...audits]
    const messages = await store(events)
    for (const message of messages) {
      expect(message.ack).toHaveBeenCalledOnce()
      expect(message.retry).not.toHaveBeenCalled()
    }
    const { results } = await env.AUDIT_DB.prepare('SELECT event_id, source, event FROM audit_events ORDER BY source, seq').all()
    expect(results).toHaveLength(events.length)
    expect(results.map(row => row.event)).toEqual(expect.arrayContaining(['quota.reserved', 'quota.started', 'quota.settled', 'api.finished']))
    expect((await env.AUDIT_BUCKET.list()).objects).toHaveLength(events.length)
    expect((await totals()).auditPending).toBe(0)
  })

  it('同じ記録がもう一度届いても、保存は 1 件のままである', async () => {
    const { env: apiEnv } = api()
    expect((await callWithDpop(signer, apiEnv)).status).toBe(200)
    await vi.waitFor(() => expect(ledgerEvents().length).toBeGreaterThanOrEqual(3))
    const events = ledgerEvents()
    await store(events)
    const again = await store(events)
    for (const message of again) expect(message.ack).toHaveBeenCalledOnce()
    const { results } = await env.AUDIT_DB.prepare('SELECT COUNT(*) AS count FROM audit_events').all()
    expect(results[0].count).toBe(events.length)
  })
})
