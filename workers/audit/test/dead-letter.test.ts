import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEAD_LETTER_RETRY_DELAY_SECONDS, handleDeadLetterBatch } from '../src/consumer.ts'
import { brokenBucket, DEAD_LETTER_QUEUE, deadLetterRows, depsWith, eventRows, FakeMessage, FakeReceipts, NOW, objectKeys, resetStores, sealed } from './support.ts'

beforeEach(async () => {
  await resetStores()
  vi.restoreAllMocks()
})

describe('再試行の上限を超えたメッセージ', () => {
  it('D1 と R2 に残し、エラーとして記録してから、メッセージを消す', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const event = await sealed()
    const message = new FakeMessage(event, 'msg-dead', new Date('2026-12-12T23:59:59.000Z'))
    const receipts = new FakeReceipts()

    await handleDeadLetterBatch(DEAD_LETTER_QUEUE, [message], depsWith(receipts))

    expect(message.outcome).toBe('acked')
    expect(await deadLetterRows()).toEqual([
      { id: `${DEAD_LETTER_QUEUE}:msg-dead`, received_at: NOW.toISOString(), queue: DEAD_LETTER_QUEUE, body: JSON.stringify(event), reason: 'retries_exhausted' },
    ])
    // キーの日付は、メッセージが送られた日（UTC）である。
    const key = 'dead-letters/2026/12/12/msg-dead.json'
    expect(await objectKeys('dead-letters/')).toEqual([key])
    const object = await env.AUDIT_BUCKET.get(key)
    expect(object?.customMetadata).toEqual({ queue: DEAD_LETTER_QUEUE, reason: 'retries_exhausted' })
    expect(await object?.json()).toEqual(event)

    expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.parse(error.mock.calls[0][0] as string)).toEqual({ event: 'audit.dead_letter', queue: DEAD_LETTER_QUEUE, message_id: 'msg-dead', reason: 'retries_exhausted' })
    // 保存できた記録としては扱わない。台帳には知らせず、audit_events にも入れない。
    expect(receipts.calls).toEqual([])
    expect(await eventRows()).toEqual([])
  })

  it('同じメッセージが再び届いても、行とオブジェクトは増えない', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const event = await sealed()

    await handleDeadLetterBatch(DEAD_LETTER_QUEUE, [new FakeMessage(event, 'msg-dead')], depsWith(new FakeReceipts()))
    const again = new FakeMessage(event, 'msg-dead')
    await handleDeadLetterBatch(DEAD_LETTER_QUEUE, [again], depsWith(new FakeReceipts(), { now: () => new Date('2026-12-13T05:00:00.000Z') }))

    expect(again.outcome).toBe('acked')
    expect(await deadLetterRows()).toHaveLength(1)
    expect(await objectKeys('dead-letters/')).toHaveLength(1)
  })

  it('残せなかったときは、メッセージを消さずに受け取り直す', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const message = new FakeMessage(await sealed(), 'msg-dead')

    await handleDeadLetterBatch(DEAD_LETTER_QUEUE, [message], depsWith(new FakeReceipts(), { bucket: brokenBucket }))

    expect(message.outcome).toBe('retried')
    expect(message.delaySeconds).toBe(DEAD_LETTER_RETRY_DELAY_SECONDS)
    expect(JSON.parse(error.mock.calls[0][0] as string)).toMatchObject({ event: 'audit.store_failed', store: 'dead_letters' })
  })

  it('JSON ではない本文も、そのまま残す', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const message = new FakeMessage('plain text', 'msg-text')

    await handleDeadLetterBatch(DEAD_LETTER_QUEUE, [message], depsWith(new FakeReceipts()))

    expect(message.outcome).toBe('acked')
    expect((await deadLetterRows())[0].body).toBe('plain text')
  })
})
