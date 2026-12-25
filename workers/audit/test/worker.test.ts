import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index.ts'
import { deadLetterRows, eventRows, objectKeys, resetStores, sealed } from './support.ts'

beforeEach(async () => {
  await resetStores()
  vi.restoreAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const message = (id: string, body: unknown) => ({ id, timestamp: new Date('2026-12-13T04:00:09.000Z'), attempts: 1, body })

describe('Worker の入口', () => {
  it('監査用の Queue のメッセージを保存し、1 件ずつ結果を返す', async () => {
    const finished = await sealed({ source: 'api', seq: 0, event: 'api.finished', outcome: 'completed' })
    // テストでは台帳への呼び出しを外しているので、台帳の記録は知らせることができずに残る。
    const reserved = await sealed({ source: 'ledger-A', seq: 1 })
    const batch = createMessageBatch(env.DEAD_LETTER_QUEUE.replace(/-dlq$/, ''), [message('m1', finished), message('m2', reserved), message('m3', { broken: true })])
    const ctx = createExecutionContext()

    await worker.queue(batch, env)
    const result = await getQueueResult(batch, ctx)

    expect(result.explicitAcks.sort()).toEqual(['m1', 'm3'])
    // 受け取り直すまでの秒数は、consumer.test.ts で確かめる。
    expect(result.retryMessages.map(retried => retried.msgId)).toEqual(['m2'])
    expect((await eventRows()).map(row => row.event_id).sort()).toEqual([finished.event_id, reserved.event_id].sort())
    expect((await deadLetterRows()).map(row => row.reason)).toEqual(['invalid_shape'])
  })

  it('DLQ のメッセージは、保存せずに dead_letters に残す', async () => {
    const event = await sealed({ source: 'api', seq: 0, event: 'api.finished' })
    const batch = createMessageBatch(env.DEAD_LETTER_QUEUE, [message('m1', event)])
    const ctx = createExecutionContext()

    await worker.queue(batch, env)
    const result = await getQueueResult(batch, ctx)

    expect(result.explicitAcks).toEqual(['m1'])
    expect(await eventRows()).toEqual([])
    expect((await deadLetterRows()).map(row => [row.queue, row.reason])).toEqual([[env.DEAD_LETTER_QUEUE, 'retries_exhausted']])
    expect(await objectKeys('dead-letters/')).toEqual(['dead-letters/2026/12/13/m1.json'])
  })

  it('定期処理で、台帳ごとの確認の結果を書く', async () => {
    await worker.scheduled(createScheduledController({ cron: '23 18 * * *', scheduledTime: Date.parse('2026-12-24T18:23:00.000Z') }), env)

    const rows = (await env.AUDIT_DB.prepare('SELECT checked_at, source, ok FROM audit_checks ORDER BY source').all()).results
    expect(rows).toEqual(['A', 'B', 'C', 'D'].map(ledger => ({ checked_at: '2026-12-24T18:23:00.000Z', source: `ledger-${ledger}`, ok: 1 })))
  })
})
