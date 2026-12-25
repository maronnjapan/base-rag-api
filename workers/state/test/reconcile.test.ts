import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { QUOTA } from '../../shared/contracts.ts'
import { HOUR, reserveRequest, T0, useLedgers } from './helpers.ts'

const ledgers = useLedgers()

describe('alarm and reconcile', () => {
  it('cancels a reservation that was not started by startBy', async () => {
    const a = await ledgers.open('A', { ledgerConcurrency: 1 })
    const { operationId, startBy } = await a.reserve()
    await a.acknowledgeAll()
    // アラームは、期限の 1 ミリ秒あとに設定される。期限ちょうどでは、まだ取り消されない。
    expect(await a.alarmAt()).toBe(startBy + 1)
    ledgers.clock.now = startBy
    expect(await a.stub.reconcile()).toMatchObject({ cancelled: 0 })
    expect(await a.status()).toMatchObject({ heldMicroUsd: 25_000 })

    ledgers.clock.now = startBy + 1
    expect(await a.alarm()).toBe(true)
    expect(await a.status()).toMatchObject({ heldMicroUsd: 0 })
    expect(await a.stub.start(operationId)).toEqual({ started: false, state: 'cancelled' })
    // 確保していた金額と同時実行の枠が空くので、次の質問を予約できる。
    await a.reserve({ actorRef: 'v1_actor_2' })

    await ledgers.flush()
    expect(ledgers.sent().find(event => event.event === 'quota.cancelled')).toMatchObject({
      operation_id: operationId,
      reason: 'start_deadline_passed',
      ts: new Date(startBy + 1).toISOString(),
    })
  })

  it('marks a running operation unknown after the run deadline', async () => {
    const a = await ledgers.open('A', { ledgerConcurrency: 1 })
    const operationId = await a.run()
    await a.stub.checkpoint(operationId, 'generate', '@cf/openai/gpt-oss-20b')
    await a.acknowledgeAll()
    expect(await a.alarmAt()).toBe(T0 + QUOTA.runWithinMs + 1)

    ledgers.clock.now = T0 + QUOTA.runWithinMs
    expect(await a.stub.reconcile()).toMatchObject({ unknown: 0 })
    ledgers.clock.now += 1
    expect(await a.alarm()).toBe(true)

    // 予約した金額は確保されたまま残り、同時実行の枠だけが空く。
    expect(await a.status()).toMatchObject({ heldMicroUsd: 25_000, running: 0, unknown: 1 })
    await a.reserve({ actorRef: 'v1_actor_2' })
    await ledgers.flush()
    expect(ledgers.sent().find(event => event.event === 'quota.unknown')).toMatchObject({
      operation_id: operationId,
      stage: 'generate',
      reason: 'run_deadline_passed',
    })
  })

  it('charges the full reservation when the cost stays unknown for 24 hours', async () => {
    const a = await ledgers.open()
    const operationId = await a.run()
    await a.stub.markUnknown(operationId, 'upstream_disconnect')
    await a.acknowledgeAll()
    expect(await a.alarmAt()).toBe(T0 + QUOTA.unknownSettlesAfterMs + 1)

    // ちょうど 24 時間では、まだ精算されない。
    ledgers.clock.now = T0 + QUOTA.unknownSettlesAfterMs
    expect(await a.stub.reconcile()).toMatchObject({ settled: 0 })
    expect(await a.status()).toMatchObject({ settledMicroUsd: 0, heldMicroUsd: 25_000, unknown: 1 })

    ledgers.clock.now += 1
    expect(await a.alarm()).toBe(true)
    expect(await a.status()).toMatchObject({ settledMicroUsd: 25_000, heldMicroUsd: 0, unknown: 0 })
    await ledgers.flush()
    expect(ledgers.sent().find(event => event.event === 'quota.settled')).toMatchObject({
      operation_id: operationId,
      amount_microusd: 25_000,
      reason: 'unresolved_charged_max',
    })
  })

  it('forgets an operation key after 24 hours only when the operation is finished', async () => {
    // 費用が不明の質問を残すため、全額での精算を 48 時間後にする。
    const a = await ledgers.open('A', { unknownSettlesAfterMs: 48 * HOUR })
    const settled = reserveRequest({ operationKey: 'key-settled' })
    const cancelled = reserveRequest({ operationKey: 'key-cancelled', actorRef: 'v1_actor_2' })
    const unknown = reserveRequest({ operationKey: 'key-unknown', actorRef: 'v1_actor_3' })
    const ids: string[] = []
    for (const request of [settled, cancelled, unknown]) {
      const response = await a.stub.reserve(request)
      if (response.outcome !== 'reserved') throw new Error('the request must be reserved')
      ids.push(response.operationId)
    }
    await a.stub.start(ids[0])
    await a.stub.settle({ operationId: ids[0], amountMicroUsd: 16_000, outcome: 'completed' })
    await a.stub.cancel(ids[1], 'client_disconnected')
    await a.stub.start(ids[2])
    await a.stub.markUnknown(ids[2], 'upstream_disconnect')
    await a.acknowledgeAll()

    // ちょうど 24 時間では、まだ再送として扱う。
    ledgers.clock.now = T0 + QUOTA.idempotencyRetentionMs
    expect(await a.stub.reconcile()).toMatchObject({ forgotten: 0 })
    expect(await a.stub.reserve(settled)).toMatchObject({ outcome: 'duplicate', state: 'settled' })

    ledgers.clock.now += 1
    expect(await a.stub.reconcile()).toMatchObject({ forgotten: 2 })
    // 金額が決まっていない質問は、24 時間を過ぎても再送として扱う。
    expect(await a.stub.reserve(unknown)).toEqual({ outcome: 'duplicate', operationId: ids[2], state: 'unknown', sameInput: true })
    // 終わった質問の操作キーは忘れるので、同じキーで新しく予約できる。確定した金額の合計は残る。
    expect(await a.stub.reserve(settled)).toMatchObject({ outcome: 'reserved' })
    expect(await a.stub.reserve(cancelled)).toMatchObject({ outcome: 'reserved' })
    expect(await a.status()).toMatchObject({ month: '2031-01', settledMicroUsd: 16_000, heldMicroUsd: 75_000, unknown: 1 })
  })

  it('keeps an alarm while work is unfinished and removes it when nothing is left', async () => {
    const a = await ledgers.open()
    expect(await a.alarmAt()).toBeNull()

    const { operationId, startBy } = await a.reserve()
    // 予約の開始期限のほうが、監査記録を送り直す時刻（60 秒後）より早い。
    expect(await a.alarmAt()).toBe(startBy + 1)
    await a.stub.start(operationId)
    expect(await a.alarmAt()).toBe(T0 + 60_000)
    await a.acknowledgeAll()
    expect(await a.alarmAt()).toBe(T0 + QUOTA.runWithinMs + 1)
    await a.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'completed' })
    await a.acknowledgeAll()
    // 残っているのは、再送の判定に使う行を消す作業だけである。
    expect(await a.alarmAt()).toBe(T0 + QUOTA.idempotencyRetentionMs + 1)

    ledgers.clock.now = T0 + QUOTA.idempotencyRetentionMs + 1
    expect(await a.alarm()).toBe(true)
    expect(await a.rows('SELECT COUNT(*) AS operations FROM operations')).toEqual([{ operations: 0 }])
    expect(await a.rows('SELECT COUNT(*) AS records FROM audit_outbox')).toEqual([{ records: 0 }])
    expect(await a.rows('SELECT COUNT(*) AS days FROM ledger_days')).toEqual([{ days: 0 }])
    expect(await a.rows('SELECT COUNT(*) AS days FROM actor_days')).toEqual([{ days: 0 }])
    expect(await a.alarmAt()).toBeNull()
    expect(await a.alarm()).toBe(false)
  })

  it('reconciles a ledger that has never been used', async () => {
    const stub = exports.Quota.getByName('ledger-D')
    expect(await stub.reconcile()).toEqual({ cancelled: 0, unknown: 0, settled: 0, forgotten: 0, resent: 0 })
    expect(await stub.status('D')).toMatchObject({ ledger: 'D', settledMicroUsd: 0, heldMicroUsd: 0, auditPending: 0, stops: [] })
  })
})
