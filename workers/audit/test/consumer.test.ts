import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sealAuditEvent } from '../../shared/audit.ts'
import { handleAuditBatch, RETRY_DELAY_SECONDS } from '../src/consumer.ts'
import { brokenBucket, deadLetterRows, depsWith, eventRows, FakeMessage, FakeReceipts, NOW, objectKeys, QUEUE, resetStores, sealed } from './support.ts'

beforeEach(async () => {
  await resetStores()
  vi.restoreAllMocks()
  // 保存できない記録を dead_letters に移すときのログで、テストの出力が埋まらないようにする。
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('記録の保存', () => {
  it('D1 と R2 の両方に保存してから、台帳に知らせて、メッセージを消す', async () => {
    const event = await sealed({ grant_ref: 'g_0ae3', client_id: 'batch-server', grant_type: 'client_credentials' })
    const message = new FakeMessage(event)
    const receipts = new FakeReceipts()
    // 台帳に知らせる前に、メッセージが消されていないことを確かめる。
    const acknowledge = vi.spyOn(receipts, 'acknowledge').mockImplementation(async (source, eventIds) => {
      expect(message.outcome).toBe('pending')
      receipts.calls.push({ source, eventIds })
      return { acknowledged: eventIds.length }
    })

    await handleAuditBatch(QUEUE, [message], depsWith(receipts))

    expect(acknowledge).toHaveBeenCalledTimes(1)
    expect(receipts.calls).toEqual([{ source: 'ledger-A', eventIds: [event.event_id] }])
    expect(message.outcome).toBe('acked')

    const [row] = await eventRows()
    expect(row).toMatchObject({
      event_id: event.event_id,
      ts: '2026-12-13T04:00:08.420Z',
      source: 'ledger-A',
      seq: 1,
      event: 'quota.reserved',
      request_id: 'req_7f12',
      operation_id: 'op_922b',
      amount_microusd: 25_000,
      actor_ref: 'v2_03e8',
      grant_ref: 'g_0ae3',
      client_id: 'batch-server',
      grant_type: 'client_credentials',
      hash: event.hash,
      stored_at: NOW.toISOString(),
    })
    expect(JSON.parse(row.body)).toEqual(event)

    const key = `events/2026/12/13/ledger-A/${event.event_id}.json`
    expect(await objectKeys('events/')).toEqual([key])
    const object = await env.AUDIT_BUCKET.get(key)
    expect(object?.customMetadata).toEqual({ hash: event.hash })
    expect(await object?.json()).toEqual(event)
  })

  it('台帳ごとに 1 回だけ知らせる', async () => {
    const a1 = await sealed({ source: 'ledger-A', seq: 1 })
    const a2 = await sealed({ source: 'ledger-A', seq: 2 })
    const b1 = await sealed({ source: 'ledger-B', seq: 1 })
    const messages = [a1, a2, b1].map(event => new FakeMessage(event))
    const receipts = new FakeReceipts()

    await handleAuditBatch(QUEUE, messages, depsWith(receipts))

    expect(receipts.calls).toHaveLength(2)
    expect(receipts.calls).toContainEqual({ source: 'ledger-A', eventIds: [a1.event_id, a2.event_id] })
    expect(receipts.calls).toContainEqual({ source: 'ledger-B', eventIds: [b1.event_id] })
    expect(messages.map(message => message.outcome)).toEqual(['acked', 'acked', 'acked'])
  })

  it('台帳ではない送信元の記録は、台帳に知らせずに消す', async () => {
    const finished = await sealed({ source: 'api', seq: 0, event: 'api.finished', outcome: 'completed', http_status: 200, elapsed_ms: 1840 })
    const issued = await sealed({ source: 'auth', seq: 0, event: 'auth.token_issued', grant_type: 'client_credentials' })
    const messages = [finished, issued].map(event => new FakeMessage(event))
    const receipts = new FakeReceipts()

    await handleAuditBatch(QUEUE, messages, depsWith(receipts))

    expect(receipts.calls).toEqual([])
    expect(messages.map(message => message.outcome)).toEqual(['acked', 'acked'])
    expect((await eventRows()).map(row => row.event)).toEqual(['api.finished', 'auth.token_issued'])
    expect(await objectKeys('events/2026/12/13/api/')).toHaveLength(1)
    expect(await objectKeys('events/2026/12/13/auth/')).toHaveLength(1)
  })

  it('知らないイベントの名前と項目がある記録も保存する', async () => {
    const event = await sealed({ source: 'auth', seq: 0, event: 'auth.future_event', future_field: { nested: true }, amount_microusd: 'not a number' } as never)
    const message = new FakeMessage(event)

    await handleAuditBatch(QUEUE, [message], depsWith(new FakeReceipts()))

    expect(message.outcome).toBe('acked')
    const [row] = await eventRows()
    expect(row.event).toBe('auth.future_event')
    // 列の型に合わない値は NULL にする。受け取った値は body に残る。
    expect(row.amount_microusd).toBeNull()
    expect(JSON.parse(row.body)).toEqual(event)
    expect(await deadLetterRows()).toEqual([])
  })

  it('本文が JSON の文字列でも保存する', async () => {
    const event = await sealed()
    const message = new FakeMessage(JSON.stringify(event))
    const receipts = new FakeReceipts()

    await handleAuditBatch(QUEUE, [message], depsWith(receipts))

    expect(message.outcome).toBe('acked')
    expect(receipts.calls).toEqual([{ source: 'ledger-A', eventIds: [event.event_id] }])
    expect(await eventRows()).toHaveLength(1)
  })

  it('R2 のキーの日付は、ts を UTC にした日付になる', async () => {
    const event = await sealed({ ts: '2027-01-01T08:30:00.000+09:00' })

    await handleAuditBatch(QUEUE, [new FakeMessage(event)], depsWith(new FakeReceipts()))

    expect(await objectKeys('events/')).toEqual([`events/2026/12/31/ledger-A/${event.event_id}.json`])
    expect((await eventRows())[0].ts).toBe('2026-12-31T23:30:00.000Z')
  })
})

describe('同じ記録が再び届いたとき', () => {
  it('保存した内容を変えずに、もう一度台帳に知らせて、メッセージを消す', async () => {
    const event = await sealed()
    const receipts = new FakeReceipts()
    await handleAuditBatch(QUEUE, [new FakeMessage(event)], depsWith(receipts))
    const before = await eventRows()

    const again = new FakeMessage(event)
    await handleAuditBatch(QUEUE, [again], depsWith(receipts, { now: () => new Date('2026-12-13T05:00:00.000Z') }))

    expect(again.outcome).toBe('acked')
    expect(receipts.calls).toHaveLength(2)
    expect(await eventRows()).toEqual(before)
    expect(await objectKeys('events/')).toHaveLength(1)
    expect(await deadLetterRows()).toEqual([])
  })

  it('1 回の受け取りに同じ記録が 2 つあっても、1 件として保存する', async () => {
    const event = await sealed()
    const messages = [new FakeMessage(event), new FakeMessage(event)]
    const receipts = new FakeReceipts()

    await handleAuditBatch(QUEUE, messages, depsWith(receipts))

    expect(messages.map(message => message.outcome)).toEqual(['acked', 'acked'])
    expect(receipts.calls).toEqual([{ source: 'ledger-A', eventIds: [event.event_id] }])
    expect(await eventRows()).toHaveLength(1)
  })
})

describe('同じ ID で内容の違う記録が届いたとき', () => {
  it('保存済みの記録を書き換えず、届いた記録を dead_letters に残して、台帳には知らせない', async () => {
    const original = await sealed({ amount_microusd: 25_000 })
    const receipts = new FakeReceipts()
    await handleAuditBatch(QUEUE, [new FakeMessage(original)], depsWith(receipts))

    const changed = await sealAuditEvent({ ...original, amount_microusd: 1 })
    const message = new FakeMessage(changed, 'msg-conflict')
    await handleAuditBatch(QUEUE, [message], depsWith(receipts))

    expect(receipts.calls).toHaveLength(1)
    expect(message.outcome).toBe('acked')
    const [row] = await eventRows()
    expect(row.hash).toBe(original.hash)
    expect(row.amount_microusd).toBe(25_000)
    const object = await env.AUDIT_BUCKET.get(`events/2026/12/13/ledger-A/${original.event_id}.json`)
    expect(await object?.json()).toEqual(original)
    expect(await deadLetterRows()).toEqual([
      { id: `${QUEUE}:msg-conflict`, received_at: NOW.toISOString(), queue: QUEUE, body: JSON.stringify(changed), reason: 'conflict' },
    ])
  })

  it('R2 にだけ違う記録があるときも、書き換えずに dead_letters に残す', async () => {
    const event = await sealed()
    const key = `events/2026/12/13/ledger-A/${event.event_id}.json`
    await env.AUDIT_BUCKET.put(key, '{"other":true}', { customMetadata: { hash: 'another-hash' } })
    const message = new FakeMessage(event)
    const receipts = new FakeReceipts()

    await handleAuditBatch(QUEUE, [message], depsWith(receipts))

    expect(receipts.calls).toEqual([])
    expect(message.outcome).toBe('acked')
    expect(await (await env.AUDIT_BUCKET.get(key))?.text()).toBe('{"other":true}')
    expect((await deadLetterRows()).map(row => row.reason)).toEqual(['conflict'])
  })
})

describe('保存できない記録', () => {
  it('ハッシュが内容と合わない記録は、保存せずに dead_letters に残す', async () => {
    const event = await sealed()
    const tampered = { ...event, amount_microusd: 1 }
    const message = new FakeMessage(tampered, 'msg-tampered')
    const receipts = new FakeReceipts()

    await handleAuditBatch(QUEUE, [message], depsWith(receipts))

    expect(message.outcome).toBe('acked')
    expect(receipts.calls).toEqual([])
    expect(await eventRows()).toEqual([])
    expect(await objectKeys('events/')).toEqual([])
    expect(await deadLetterRows()).toEqual([
      { id: `${QUEUE}:msg-tampered`, received_at: NOW.toISOString(), queue: QUEUE, body: JSON.stringify(tampered), reason: 'invalid_hash' },
    ])
  })

  it('必ずある項目が欠けた記録と、JSON として読めない本文を dead_letters に残す', async () => {
    const { seq: _seq, ...withoutSeq } = await sealed()
    const messages = [
      new FakeMessage(withoutSeq, 'msg-1'),
      new FakeMessage('{not json', 'msg-2'),
      new FakeMessage(['array'], 'msg-3'),
      new FakeMessage({ ...(await sealed()), ts: 'yesterday' }, 'msg-4'),
    ]

    await handleAuditBatch(QUEUE, messages, depsWith(new FakeReceipts()))

    expect(messages.map(message => message.outcome)).toEqual(['acked', 'acked', 'acked', 'acked'])
    expect((await deadLetterRows()).map(row => [row.id, row.reason])).toEqual([
      [`${QUEUE}:msg-1`, 'invalid_shape'],
      [`${QUEUE}:msg-2`, 'invalid_json'],
      [`${QUEUE}:msg-3`, 'invalid_shape'],
      [`${QUEUE}:msg-4`, 'invalid_shape'],
    ])
    expect(await eventRows()).toEqual([])
  })

  it('保存できない記録があっても、同じ受け取りのほかの記録は保存する', async () => {
    const good = await sealed()
    const messages = [new FakeMessage({ ...good, hash: 'wrong' }), new FakeMessage(good)]
    const receipts = new FakeReceipts()

    await handleAuditBatch(QUEUE, messages, depsWith(receipts))

    expect(messages.map(message => message.outcome)).toEqual(['acked', 'acked'])
    expect(receipts.calls).toEqual([{ source: 'ledger-A', eventIds: [good.event_id] }])
    expect(await eventRows()).toHaveLength(1)
    expect(await deadLetterRows()).toHaveLength(1)
  })
})

describe('保存先か台帳が失敗したとき', () => {
  it('R2 に保存できなければ、台帳に知らせずに、60 秒後に受け取り直す', async () => {
    const event = await sealed()
    const message = new FakeMessage(event)
    const receipts = new FakeReceipts()

    await handleAuditBatch(QUEUE, [message], depsWith(receipts, { bucket: brokenBucket }))

    expect(message.outcome).toBe('retried')
    expect(message.delaySeconds).toBe(RETRY_DELAY_SECONDS)
    expect(RETRY_DELAY_SECONDS).toBe(60)
    expect(receipts.calls).toEqual([])
    // D1 には保存されている。次に届いたときに R2 にも保存されて、台帳に知らせる。
    expect(await eventRows()).toHaveLength(1)

    const again = new FakeMessage(event)
    await handleAuditBatch(QUEUE, [again], depsWith(receipts))
    expect(again.outcome).toBe('acked')
    expect(receipts.calls).toEqual([{ source: 'ledger-A', eventIds: [event.event_id] }])
    expect(await eventRows()).toHaveLength(1)
    expect(await objectKeys('events/')).toHaveLength(1)
  })

  it('D1 に保存できなければ、R2 にも保存せずに、すべて受け取り直す', async () => {
    const messages = [new FakeMessage(await sealed({ seq: 1 })), new FakeMessage(await sealed({ source: 'api', seq: 0, event: 'api.finished' }))]
    const receipts = new FakeReceipts()
    const brokenDb = { prepare: () => { throw new Error('D1 unavailable') } } as unknown as D1Database

    await handleAuditBatch(QUEUE, messages, depsWith(receipts, { db: brokenDb }))

    expect(messages.map(message => [message.outcome, message.delaySeconds])).toEqual([['retried', 60], ['retried', 60]])
    expect(receipts.calls).toEqual([])
    expect(await objectKeys('events/')).toEqual([])
  })

  it('台帳に知らせることができなければ、その台帳の記録だけを受け取り直す', async () => {
    const a = await sealed({ source: 'ledger-A', seq: 1 })
    const b = await sealed({ source: 'ledger-B', seq: 1 })
    const messageA = new FakeMessage(a)
    const messageB = new FakeMessage(b)
    const receipts = new FakeReceipts()
    receipts.failing.add('ledger-A')

    await handleAuditBatch(QUEUE, [messageA, messageB], depsWith(receipts))

    expect(messageA.outcome).toBe('retried')
    expect(messageA.delaySeconds).toBe(60)
    expect(messageB.outcome).toBe('acked')
    expect(receipts.calls).toEqual([{ source: 'ledger-B', eventIds: [b.event_id] }])
    // 保存は済んでいるので、次に届いたときは台帳に知らせるだけで終わる。
    expect(await eventRows()).toHaveLength(2)

    receipts.failing.clear()
    const again = new FakeMessage(a)
    await handleAuditBatch(QUEUE, [again], depsWith(receipts))
    expect(again.outcome).toBe('acked')
    expect(receipts.calls).toContainEqual({ source: 'ledger-A', eventIds: [a.event_id] })
  })

  it('保存できない記録を dead_letters に残せなければ、受け取り直す', async () => {
    const message = new FakeMessage({ not: 'an event' })
    const brokenDb = { prepare: () => { throw new Error('D1 unavailable') } } as unknown as D1Database

    await handleAuditBatch(QUEUE, [message], depsWith(new FakeReceipts(), { db: brokenDb }))

    expect(message.outcome).toBe('retried')
    expect(message.delaySeconds).toBe(60)
  })
})
