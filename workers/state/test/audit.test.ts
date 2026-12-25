import { exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { verifyAuditEvent } from '../../shared/audit.ts'
import { QUOTA } from '../../shared/contracts.ts'
import { MINUTE, native, reserveRequest, SECOND, T0, useLedgers } from './helpers.ts'

const ledgers = useLedgers()

describe('audit events', () => {
  it('numbers the events 1, 2, 3 without gaps and sends one sealed event per message', async () => {
    const a = await ledgers.open()
    const settled = await a.reserve({ requestId: 'req_settled', actorRef: 'v1_actor_1', operationKey: 'key-secret', inputHash: 'input-secret' })
    await a.stub.start(settled.operationId)
    await a.stub.checkpoint(settled.operationId, 'generate', '@cf/openai/gpt-oss-20b')
    await a.stub.settle({ operationId: settled.operationId, amountMicroUsd: 16_000, outcome: 'completed' })
    const cancelled = await a.reserve({ requestId: 'req_cancelled' })
    await a.stub.cancel(cancelled.operationId, 'client_disconnected')
    const unknown = await a.run({ requestId: 'req_unknown' })
    await a.stub.markUnknown(unknown, 'upstream_disconnect')
    await a.stub.setStop('model:@cf/openai/gpt-oss-20b', 'price_changed', 'ops-1')
    await a.stub.clearStop('model:@cf/openai/gpt-oss-20b', 'ops-2')
    await ledgers.flush()

    // メッセージ 1 件の本文が、監査記録 1 件である。
    const messages = ledgers.sendBatch.mock.calls.flatMap(([batch]) => [...batch])
    expect(messages.every(message => Object.keys(message).join() === 'body')).toBe(true)

    const events = ledgers.sent().sort((x, y) => x.seq - y.seq)
    expect(events.map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(events.map(event => event.event)).toEqual([
      'quota.reserved',
      'quota.started',
      'quota.settled',
      'quota.reserved',
      'quota.cancelled',
      'quota.reserved',
      'quota.started',
      'quota.unknown',
      'admin.stop_set',
      'admin.stop_cleared',
    ])
    expect(new Set(events.map(event => event.event_id)).size).toBe(10)
    for (const event of events) {
      expect(event.event_id).toMatch(/^evt_[0-9a-f]{32}$/)
      expect(event.source).toBe('ledger-A')
      expect(event.ts).toBe('2031-01-15T12:00:00.000Z')
      expect(await verifyAuditEvent(event)).toBe(true)
    }

    expect(events[0]).toEqual({
      event_id: events[0].event_id,
      ts: '2031-01-15T12:00:00.000Z',
      source: 'ledger-A',
      seq: 1,
      event: 'quota.reserved',
      request_id: 'req_settled',
      operation_id: settled.operationId,
      actor_ref: 'v1_actor_1',
      amount_microusd: 25_000,
      price_version: '2031-01',
      hash: events[0].hash,
    })
    expect(events[2]).toMatchObject({
      event: 'quota.settled',
      request_id: 'req_settled',
      operation_id: settled.operationId,
      stage: 'generate',
      outcome: 'completed',
      amount_microusd: 16_000,
      price_version: '2031-01',
    })
    expect(events[4]).toMatchObject({ event: 'quota.cancelled', operation_id: cancelled.operationId, reason: 'client_disconnected' })
    expect(events[7]).toMatchObject({ event: 'quota.unknown', operation_id: unknown, reason: 'upstream_disconnect' })
    expect(events[8]).toMatchObject({ event: 'admin.stop_set', operator: 'ops-1', reason: 'price_changed', model: '@cf/openai/gpt-oss-20b' })
    expect(events[9]).toMatchObject({ event: 'admin.stop_cleared', operator: 'ops-2', model: '@cf/openai/gpt-oss-20b' })

    // 操作キーと、質問の内容のハッシュは、監査記録に入れない。
    expect(JSON.stringify(events)).not.toMatch(/key-secret|input-secret/)
  })

  it('keeps neither the reservation nor the sequence number when the audit event cannot be stored', async () => {
    const a = await ledgers.open()
    await a.reserve({ actorRef: 'v1_actor_1' })
    // 次の連番の行を先に入れて、監査記録の保存だけを失敗させる。
    await a.rows(`INSERT INTO audit_outbox (seq, event_id, payload, created_at, resend_at, acked_at) VALUES (2, 'evt_blocker', '{}', 0, 0, 0)`)

    await expect(native(a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_2' })))).rejects.toThrow()
    expect(await a.status()).toMatchObject({ acceptedToday: 1, heldMicroUsd: 25_000, auditPending: 1 })
    expect(await a.rows('SELECT audit_seq FROM ledger')).toEqual([{ audit_seq: 1 }])
    expect(await a.rows('SELECT COUNT(*) AS operations FROM operations')).toEqual([{ operations: 1 }])

    await a.rows(`DELETE FROM audit_outbox WHERE event_id = 'evt_blocker'`)
    await a.reserve({ actorRef: 'v1_actor_2' })
    await ledgers.flush()
    expect(ledgers.sent().map(event => event.seq)).toEqual([1, 2])
  })

  it('counts an acknowledgement only for records that are still unacknowledged', async () => {
    const a = await ledgers.open()
    await a.run()
    await ledgers.flush()
    const ids = ledgers.sent().map(event => event.event_id)
    expect(ids).toHaveLength(2)

    ledgers.clock.now = T0 + 30 * SECOND
    expect(await a.status()).toMatchObject({ auditPending: 2, auditOldestPendingMs: 30_000 })

    // Audit Worker は、名前付きエントリーポイントから確認を知らせる。
    expect(await exports.AuditReceipts.acknowledge('ledger-A', [ids[0], 'evt_unknown'])).toEqual({ acknowledged: 1 })
    expect(await a.status()).toMatchObject({ auditPending: 1, auditOldestPendingMs: 30_000 })
    expect(await exports.AuditReceipts.acknowledge('ledger-A', ids)).toEqual({ acknowledged: 1 })
    expect(await exports.AuditReceipts.acknowledge('ledger-A', ids)).toEqual({ acknowledged: 0 })
    expect(await a.status()).toMatchObject({ auditPending: 0, auditOldestPendingMs: null })

    // 台帳でない送信元の確認は受け付けない。
    await expect(native(exports.AuditReceipts.acknowledge('ledger-E', ids))).rejects.toThrow('source is not valid')
    await expect(native(exports.AuditReceipts.acknowledge('api', ids))).rejects.toThrow('source is not valid')
  })

  it('keeps a record after it was sent and removes it only after the acknowledgement', async () => {
    const a = await ledgers.open()
    await a.stub.setStop('model:@cf/openai/gpt-oss-20b', 'price_changed', 'ops-1')
    await ledgers.flush()
    const [event] = ledgers.sent()

    // Queue への送信と waitUntil() が終わっても、記録は台帳に残る。
    await a.stub.reconcile()
    expect(await a.rows('SELECT seq, event_id, acked_at FROM audit_outbox')).toEqual([{ seq: 1, event_id: event.event_id, acked_at: null }])

    await a.stub.acknowledge([event.event_id])
    expect(await a.rows('SELECT seq, acked_at FROM audit_outbox')).toEqual([{ seq: 1, acked_at: T0 }])
    await a.stub.reconcile()
    expect(await a.rows('SELECT seq FROM audit_outbox')).toEqual([])

    // 行を消したあとも、連番は続きから付く。
    await a.stub.clearStop('model:@cf/openai/gpt-oss-20b', 'ops-1')
    await ledgers.flush()
    expect(ledgers.sent().map(sent => sent.seq)).toEqual([1, 2])
  })

  it('stops intake while a record has waited for an acknowledgement for more than 15 minutes', async () => {
    const a = await ledgers.open()
    const running = await a.run({ actorRef: 'v1_actor_1' })
    await ledgers.flush()
    const first = ledgers.sent().map(event => event.event_id)

    // ちょうど 15 分では、まだ受け付ける。
    ledgers.clock.now = T0 + QUOTA.auditBacklogStopsAfterMs
    await a.reserve({ actorRef: 'v1_actor_2' })
    ledgers.clock.now += 1
    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_3' }))).toEqual({ outcome: 'stopped', reason: 'audit_backlog' })
    expect(await a.status()).toMatchObject({ auditPending: 3, auditOldestPendingMs: 15 * MINUTE + 1 })

    // 滞留している間も、精算と停止の記録は続く。
    expect(await a.stub.settle({ operationId: running, amountMicroUsd: 16_000, outcome: 'completed' })).toMatchObject({ state: 'settled' })
    expect(await a.stub.setStop('model:@cf/openai/gpt-oss-20b', 'price_changed', 'ops-1')).toEqual({ changed: true })

    // 古い記録の確認が届くと、受付が再開する。
    expect(await a.stub.acknowledge(first)).toEqual({ acknowledged: 2 })
    await a.reserve({ actorRef: 'v1_actor_3' })
  })
})

describe('sending audit events', () => {
  it('does not fail the call when the Queue is unavailable, and sends the same record again from the alarm', async () => {
    const a = await ledgers.open()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    ledgers.sendBatch.mockRejectedValueOnce(new Error('queue unavailable'))

    expect(await a.stub.setStop('model:@cf/openai/gpt-oss-20b', 'price_changed', 'ops-1')).toEqual({ changed: true })
    await ledgers.flush()
    expect(error).toHaveBeenCalledWith(expect.stringContaining('"event":"audit.send_failed"'))
    expect(await a.status()).toMatchObject({ auditPending: 1 })
    const [failed] = ledgers.sent()

    // 60 秒後のアラームで、同じ ID、同じ連番、同じハッシュの記録が送り直される。
    expect(await a.alarmAt()).toBe(T0 + 60 * SECOND)
    ledgers.clock.now = T0 + 60 * SECOND
    expect(await a.alarm()).toBe(true)
    expect(ledgers.sent()).toEqual([failed, failed])
    expect(await verifyAuditEvent(ledgers.sent()[1])).toBe(true)

    // 確認が届くまで、間隔を空けながら送り直す。
    expect(await a.alarmAt()).toBe(T0 + 120 * SECOND)
    ledgers.clock.now = T0 + 120 * SECOND
    expect(await a.alarm()).toBe(true)
    expect(ledgers.sent()).toEqual([failed, failed, failed])
    expect(await a.alarmAt()).toBe(T0 + 240 * SECOND)

    // 確認が届くと、送り直しは終わる。
    expect(await a.stub.acknowledge([failed.event_id])).toEqual({ acknowledged: 1 })
    expect(await a.alarmAt()).toBeNull()
    ledgers.clock.now = T0 + 240 * SECOND
    expect(await a.stub.reconcile()).toMatchObject({ resent: 0 })
    expect(ledgers.sent()).toHaveLength(3)
  })

  it('waits at most 15 minutes between two sends of the same record', async () => {
    const a = await ledgers.open()
    await a.stub.setStop('model:@cf/openai/gpt-oss-20b', 'price_changed', 'ops-1')
    const alarms: number[] = []
    for (let count = 0; count < 7; count += 1) {
      const at = await a.alarmAt()
      if (at === null) throw new Error('an alarm must be set while a record is unacknowledged')
      alarms.push((at - T0) / SECOND)
      ledgers.clock.now = at
      await a.alarm()
    }
    expect(alarms).toEqual([60, 120, 240, 480, 960, 1860, 2760])
  })

  it('resends every unacknowledged record at once when the operator asks', async () => {
    const a = await ledgers.open()
    await a.stub.setStop('model:@cf/openai/gpt-oss-20b', 'price_changed', 'ops-1')
    await a.stub.setStop('model:@cf/baai/bge-m3', 'price_changed', 'ops-1')
    await a.stub.setStop('intake', 'incident-42', 'ops-1')
    await ledgers.flush()
    const original = ledgers.sent()
    await a.stub.acknowledge([original[1].event_id])
    ledgers.sendBatch.mockClear()

    expect(await a.stub.resendAudit()).toEqual({ resent: 2 })
    // 送り直す記録は、1 回の sendBatch() にまとめて、連番の順に並べる。
    expect(ledgers.sendBatch).toHaveBeenCalledTimes(1)
    expect(ledgers.sent()).toEqual([original[0], original[2]])

    // 送れなかったときは、指示をやり直せるように例外を投げる。
    vi.spyOn(console, 'error').mockImplementation(() => {})
    ledgers.sendBatch.mockRejectedValueOnce(new Error('queue unavailable'))
    await expect(native(a.stub.resendAudit())).rejects.toThrow('audit events could not be sent')
    expect(await a.status()).toMatchObject({ auditPending: 2 })
  })

  it('sends more than 100 records in several batches', async () => {
    const a = await ledgers.open()
    for (let count = 0; count < 51; count += 1) {
      const { operationId } = await a.reserve()
      await a.stub.cancel(operationId, 'client_disconnected')
    }
    await ledgers.flush()
    ledgers.sendBatch.mockClear()

    expect(await a.stub.resendAudit()).toEqual({ resent: 102 })
    expect(ledgers.sendBatch.mock.calls.map(([batch]) => [...batch].length)).toEqual([100, 2])
    expect(ledgers.sent().map(event => event.seq)).toEqual(Array.from({ length: 102 }, (_, index) => index + 1))
  })
})
