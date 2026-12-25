import { describe, expect, it } from 'vitest'
import { QUOTA } from '../../shared/contracts.ts'
import { HOUR, reserveRequest, T0, useLedgers } from './helpers.ts'

const ledgers = useLedgers()

/** 基準の時刻（1 月 15 日 12:00 UTC）から、次の月と次の日が始まるまでの秒数。 */
const SECONDS_TO_NEXT_MONTH = (Date.UTC(2031, 1, 1) - T0) / 1000
const SECONDS_TO_NEXT_DAY = 12 * 60 * 60

describe('limits', () => {
  it('refuses a reservation that does not fit in the monthly budget of the ledger', async () => {
    const a = await ledgers.open('A', { ledgerMonthlyMicroUsd: 60_000 })
    await a.reserve({ actorRef: 'v1_actor_1' })
    const running = await a.run({ actorRef: 'v1_actor_2' })
    expect(await a.available()).toBe(10_000)

    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_3' }))).toEqual({
      outcome: 'limited',
      limit: 'ledger_monthly_budget',
      retryAfterSeconds: SECONDS_TO_NEXT_MONTH,
    })
    expect(SECONDS_TO_NEXT_MONTH).toBe(1_425_600)

    // 残りと同じ金額は予約できる。残りが 0 になると、1 マイクロ USD も予約できない。
    await a.reserve({ actorRef: 'v1_actor_3', amountMicroUsd: 10_000 })
    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_4', amountMicroUsd: 1 }))).toMatchObject({ limit: 'ledger_monthly_budget' })

    // 確定した金額は、予算から引かれたままになる。精算で戻った分は、また予約できる。
    await a.stub.settle({ operationId: running, amountMicroUsd: 16_000, outcome: 'completed' })
    expect(await a.available()).toBe(9_000)
    await a.reserve({ actorRef: 'v1_actor_4', amountMicroUsd: 9_000 })

    // 月が変わると、新しい月の予算で予約できる。
    await a.acknowledgeAll()
    ledgers.clock.now = Date.UTC(2031, 1, 1)
    await a.reserve({ actorRef: 'v1_actor_5' })
    expect(await a.status()).toMatchObject({ month: '2031-02', settledMicroUsd: 0, heldMicroUsd: 25_000 })
  })

  it('refuses a reservation after the ledger has accepted its daily count', async () => {
    const a = await ledgers.open('A', { ledgerDailyCount: 2 })
    for (const actorRef of ['v1_actor_1', 'v1_actor_2']) {
      const { operationId } = await a.reserve({ actorRef })
      // 予約を取り消しても、受け付けた件数は減らない。
      await a.stub.cancel(operationId, 'client_disconnected')
    }
    expect(await a.status()).toMatchObject({ acceptedToday: 2, heldMicroUsd: 0 })

    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_3' }))).toEqual({
      outcome: 'limited',
      limit: 'ledger_daily_count',
      retryAfterSeconds: SECONDS_TO_NEXT_DAY,
    })

    // 日（UTC）が変わると、件数は 0 から数え直される。
    await a.acknowledgeAll()
    ledgers.clock.now = T0 + 12 * HOUR
    await a.reserve({ actorRef: 'v1_actor_3' })
    expect(await a.status()).toMatchObject({ acceptedToday: 1 })
  })

  it('refuses a reservation after the actor has used the daily count', async () => {
    const a = await ledgers.open('A', { actorDailyCount: 2 })
    for (let count = 0; count < 2; count += 1) {
      const { operationId } = await a.reserve({ actorRef: 'v1_actor_1' })
      await a.stub.cancel(operationId, 'client_disconnected')
    }

    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_1' }))).toEqual({
      outcome: 'limited',
      limit: 'actor_daily_count',
      retryAfterSeconds: SECONDS_TO_NEXT_DAY,
    })
    // ほかの利用者は予約できる。
    await a.reserve({ actorRef: 'v1_actor_2' })

    await a.acknowledgeAll()
    ledgers.clock.now = T0 + 12 * HOUR
    await a.reserve({ actorRef: 'v1_actor_1' })
  })

  it('refuses the sixth concurrent operation of the ledger', async () => {
    const a = await ledgers.open()
    // 本番の上限（5 件）のまま確かめる。同時に実行している件数には、reserved と running の両方を数える。
    const operations: string[] = []
    for (let actor = 1; actor <= QUOTA.ledgerConcurrency; actor += 1) {
      const overrides = { actorRef: `v1_actor_${actor}` }
      operations.push(actor % 2 === 0 ? (await a.reserve(overrides)).operationId : await a.run(overrides))
    }

    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_9' }))).toEqual({
      outcome: 'limited',
      limit: 'ledger_concurrency',
      retryAfterSeconds: null,
    })

    // 精算か取り消しで枠が空くと、次の質問を予約できる。
    await a.stub.settle({ operationId: operations[0], amountMicroUsd: 16_000, outcome: 'completed' })
    await a.reserve({ actorRef: 'v1_actor_9' })
    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_10' }))).toMatchObject({ limit: 'ledger_concurrency' })
    await a.stub.cancel(operations[1], 'client_disconnected')
    await a.reserve({ actorRef: 'v1_actor_10' })
  })

  it('refuses the third concurrent operation of the same actor', async () => {
    const a = await ledgers.open()
    // 本番の上限（2 件）のまま確かめる。
    const first = await a.run({ actorRef: 'v1_actor_1' })
    await a.reserve({ actorRef: 'v1_actor_1' })

    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_1' }))).toEqual({
      outcome: 'limited',
      limit: 'actor_concurrency',
      retryAfterSeconds: null,
    })
    await a.reserve({ actorRef: 'v1_actor_2' })

    await a.stub.settle({ operationId: first, amountMicroUsd: 16_000, outcome: 'completed' })
    await a.reserve({ actorRef: 'v1_actor_1' })
  })

  it('checks the limits in the order budget, daily counts, concurrency', async () => {
    const a = await ledgers.open('A', {
      ledgerMonthlyMicroUsd: 25_000,
      ledgerDailyCount: 1,
      actorDailyCount: 1,
      ledgerConcurrency: 1,
      actorConcurrency: 1,
    })
    await a.reserve()
    // すべての上限に当たっている。上限を 1 つずつ外して、次に当たる上限を確かめる。
    const refusal = async () => {
      const response = await a.stub.reserve(reserveRequest())
      return response.outcome === 'limited' ? response.limit : response.outcome
    }

    expect(await refusal()).toBe('ledger_monthly_budget')
    await a.setLimits({ ledgerMonthlyMicroUsd: QUOTA.ledgerMonthlyMicroUsd })
    expect(await refusal()).toBe('ledger_daily_count')
    await a.setLimits({ ledgerDailyCount: QUOTA.ledgerDailyCount })
    expect(await refusal()).toBe('actor_daily_count')
    await a.setLimits({ actorDailyCount: QUOTA.actorDailyCount })
    expect(await refusal()).toBe('ledger_concurrency')
    await a.setLimits({ ledgerConcurrency: QUOTA.ledgerConcurrency })
    expect(await refusal()).toBe('actor_concurrency')
    await a.setLimits({ actorConcurrency: QUOTA.actorConcurrency })
    expect(await refusal()).toBe('reserved')
  })
})

describe('intake stop', () => {
  it('refuses reservations while intake is stopped and keeps settling', async () => {
    const a = await ledgers.open()
    const request = reserveRequest({ operationKey: 'key-before-stop' })
    const first = await a.stub.reserve(request)
    if (first.outcome !== 'reserved') throw new Error('the first request must be reserved')
    await a.stub.start(first.operationId)

    expect(await a.stub.setStop('intake', 'incident-42', 'ops-1')).toEqual({ changed: true })
    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_2' }))).toEqual({ outcome: 'stopped', reason: 'intake_stopped' })
    // 止めている間は、記録済みの質問の再送にも同じ結果を返す。
    expect(await a.stub.reserve(request)).toEqual({ outcome: 'stopped', reason: 'intake_stopped' })
    expect((await a.status()).stops).toEqual([{ scope: 'intake', reason: 'incident-42', operator: 'ops-1', since: T0 }])

    // 開始した質問の記録と精算は続く。
    expect(await a.stub.checkpoint(first.operationId, 'generate', '@cf/openai/gpt-oss-20b')).toEqual({ proceed: true, reason: null })
    expect(await a.stub.settle({ operationId: first.operationId, amountMicroUsd: 16_000, outcome: 'completed' })).toMatchObject({ state: 'settled' })

    // 同じ対象を重ねて止めても、最初の記録が残る。
    expect(await a.stub.setStop('intake', 'incident-43', 'ops-2')).toEqual({ changed: false })
    expect((await a.status()).stops).toEqual([{ scope: 'intake', reason: 'incident-42', operator: 'ops-1', since: T0 }])

    expect(await a.stub.clearStop('intake', 'ops-2')).toEqual({ changed: true })
    expect(await a.stub.clearStop('intake', 'ops-2')).toEqual({ changed: false })
    expect((await a.status()).stops).toEqual([])
    await a.reserve({ actorRef: 'v1_actor_2' })

    await ledgers.flush()
    expect(ledgers.sent().filter(event => event.event.startsWith('admin.'))).toMatchObject([
      { event: 'admin.stop_set', operator: 'ops-1', reason: 'incident-42' },
      { event: 'admin.stop_cleared', operator: 'ops-2' },
    ])
  })
})
