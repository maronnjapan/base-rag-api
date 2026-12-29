import { exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { QUOTA, type Stage } from '../../shared/contracts.ts'
import { native, reserveRequest, T0, useLedgers } from './helpers.ts'

const ledgers = useLedgers()

describe('reserve, start and settle', () => {
  it('holds 0.025 USD, charges 0.016 USD and returns 0.009 USD to the month', async () => {
    const b = await ledgers.open('B')
    // 設計書の例と同じ残高にする。月の予算 75.000、確定済み 74.960、ほかの予約 0.010 で、残りは 0.030 USD である。
    const spent = await b.run({ amountMicroUsd: 74_960_000, actorRef: 'v1_other_1' })
    await b.stub.settle({ operationId: spent, amountMicroUsd: 74_960_000, outcome: 'completed' })
    await b.reserve({ amountMicroUsd: 10_000, actorRef: 'v1_other_2' })
    expect(await b.available()).toBe(30_000)

    const { operationId, startBy } = await b.reserve({ amountMicroUsd: 25_000 })
    expect(startBy).toBe(T0 + QUOTA.startWithinMs)
    expect(await b.available()).toBe(5_000)

    expect(await b.stub.start(operationId)).toEqual({ started: true, state: 'running' })
    expect(await b.available()).toBe(5_000)

    const view = await b.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'completed' })
    expect(view).toEqual({ operationId, state: 'settled', reservedMicroUsd: 25_000, chargedMicroUsd: 16_000, stage: null })
    // 予約 0.025 − 実績 0.016 = 0.009 USD が戻り、残りは 0.005 + 0.009 = 0.014 USD になる。
    expect(await b.available()).toBe(14_000)
    expect(await b.status()).toMatchObject({
      ledger: 'B',
      month: '2031-01',
      monthlyBudgetMicroUsd: 75_000_000,
      settledMicroUsd: 74_976_000,
      heldMicroUsd: 10_000,
      acceptedToday: 3,
      running: 0,
      unknown: 0,
    })
  })

  it('returns the whole reservation when it is cancelled before the start', async () => {
    const a = await ledgers.open('A', { ledgerMonthlyMicroUsd: 30_000 })
    const { operationId } = await a.reserve()
    expect(await a.available()).toBe(5_000)

    expect(await a.stub.cancel(operationId, 'client_disconnected')).toEqual({
      operationId,
      state: 'cancelled',
      reservedMicroUsd: 25_000,
      chargedMicroUsd: null,
      stage: null,
    })
    expect(await a.available()).toBe(30_000)
    // 取り消した予約は、開始できない。
    expect(await a.stub.start(operationId)).toEqual({ started: false, state: 'cancelled' })
  })

  it('does not cancel an operation that has started', async () => {
    const a = await ledgers.open()
    const operationId = await a.run()
    expect(await a.stub.cancel(operationId, 'client_disconnected')).toMatchObject({ state: 'running' })
    expect(await a.status()).toMatchObject({ heldMicroUsd: 25_000, running: 1 })
  })

  it('answers a repeated operation key with the recorded operation and compares the input', async () => {
    const a = await ledgers.open()
    const request = reserveRequest({ operationKey: 'key-repeated', inputHash: 'input-original' })
    const first = await a.stub.reserve(request)
    if (first.outcome !== 'reserved') throw new Error('the first request must be reserved')
    const { operationId } = first

    expect(await a.stub.reserve({ ...request, requestId: 'req_retry' })).toEqual({ outcome: 'duplicate', operationId, state: 'reserved', sameInput: true })
    expect(await a.stub.reserve({ ...request, inputHash: 'input-changed' })).toEqual({ outcome: 'duplicate', operationId, state: 'reserved', sameInput: false })
    // 再送では、予約も件数も増えない。
    expect(await a.status()).toMatchObject({ heldMicroUsd: 25_000, acceptedToday: 1 })

    // 状態が進んだあとの再送には、進んだ状態が返る。
    await a.stub.start(operationId)
    await a.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'completed' })
    expect(await a.stub.reserve(request)).toEqual({ outcome: 'duplicate', operationId, state: 'settled', sameInput: true })
  })

  it('grants the start exactly once', async () => {
    const a = await ledgers.open()
    const { operationId } = await a.reserve()

    const results = await Promise.all([a.stub.start(operationId), a.stub.start(operationId)])
    expect(results.filter(result => result.started)).toHaveLength(1)
    expect(results.map(result => result.state)).toEqual(['running', 'running'])
    expect(await a.stub.start(operationId)).toEqual({ started: false, state: 'running' })
  })

  it('cancels the reservation when the start arrives after startBy', async () => {
    const a = await ledgers.open()
    const onTime = await a.reserve({ actorRef: 'v1_actor_2' })
    const late = await a.reserve()

    // 期限ちょうどの開始は、まだ受け付ける。
    ledgers.clock.now = onTime.startBy
    expect(await a.stub.start(onTime.operationId)).toEqual({ started: true, state: 'running' })

    ledgers.clock.now = late.startBy + 1
    expect(await a.stub.start(late.operationId)).toEqual({ started: false, state: 'cancelled' })
    expect(await a.status()).toMatchObject({ heldMicroUsd: 25_000, running: 1 })

    // 取り消された予約は、あとから開始も精算もできない。
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await a.stub.start(late.operationId)).toEqual({ started: false, state: 'cancelled' })
    expect(await a.stub.settle({ operationId: late.operationId, amountMicroUsd: 16_000, outcome: 'completed' })).toMatchObject({
      state: 'cancelled',
      chargedMicroUsd: null,
    })
    expect(error).toHaveBeenCalledWith(expect.stringContaining('"event":"quota.settle_ignored"'))
    expect(await a.status()).toMatchObject({ settledMicroUsd: 0 })
  })

  it('changes nothing when settle is repeated', async () => {
    const a = await ledgers.open()
    const operationId = await a.run()

    const first = await a.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'completed' })
    const second = await a.stub.settle({ operationId, amountMicroUsd: 24_000, outcome: 'failed', reason: 'retry' })
    expect(second).toEqual(first)
    expect(await a.status()).toMatchObject({ settledMicroUsd: 16_000, heldMicroUsd: 0 })

    await ledgers.flush()
    expect(ledgers.sent().filter(event => event.event === 'quota.settled')).toHaveLength(1)
  })

  it('records an amount above the reservation as it is', async () => {
    const a = await ledgers.open()
    const first = await a.run()
    expect(await a.stub.settle({ operationId: first, amountMicroUsd: 31_000, outcome: 'completed' })).toMatchObject({
      state: 'settled',
      reservedMicroUsd: 25_000,
      chargedMicroUsd: 31_000,
    })
    // 理由が渡されたときは、その理由を残す。
    const second = await a.run()
    await a.stub.settle({ operationId: second, amountMicroUsd: 26_000, outcome: 'failed', reason: 'upstream_error' })
    expect(await a.status()).toMatchObject({ settledMicroUsd: 57_000, heldMicroUsd: 0 })

    await ledgers.flush()
    const settled = ledgers.sent().filter(event => event.event === 'quota.settled')
    expect(settled).toMatchObject([
      { operation_id: first, amount_microusd: 31_000, outcome: 'completed', reason: 'over_reservation' },
      { operation_id: second, amount_microusd: 26_000, outcome: 'failed', reason: 'upstream_error' },
    ])
  })

  it('settles work that crosses a month boundary against the month of its reservation', async () => {
    ledgers.clock.now = Date.UTC(2031, 0, 31, 23, 59, 50)
    const a = await ledgers.open()
    const operationId = await a.run()

    ledgers.clock.now = Date.UTC(2031, 1, 1, 0, 0, 5)
    // 新しい月の予算には、前の月に予約した金額を数えない。
    expect(await a.status()).toMatchObject({ month: '2031-02', settledMicroUsd: 0, heldMicroUsd: 0, acceptedToday: 0, running: 1 })

    await a.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'completed' })
    expect(await a.rows('SELECT month, settled_microusd FROM months ORDER BY month')).toEqual([{ month: '2031-01', settled_microusd: 16_000 }])
    expect(await a.status()).toMatchObject({ month: '2031-02', settledMicroUsd: 0, heldMicroUsd: 0, running: 0 })
  })
})

describe('unknown cost', () => {
  it('keeps the hold and frees the concurrency slot', async () => {
    const a = await ledgers.open('A', { ledgerConcurrency: 1 })
    const operationId = await a.run()
    expect(await a.stub.reserve(reserveRequest({ actorRef: 'v1_actor_2' }))).toMatchObject({ outcome: 'limited', limit: 'ledger_concurrency' })

    expect(await a.stub.markUnknown(operationId, 'upstream_disconnect')).toEqual({
      operationId,
      state: 'unknown',
      reservedMicroUsd: 25_000,
      chargedMicroUsd: null,
      stage: null,
    })
    expect(await a.status()).toMatchObject({ settledMicroUsd: 0, heldMicroUsd: 25_000, running: 0, unknown: 1 })

    // 同時実行の枠は空くので、次の質問を予約できる。予約した金額は、どちらも確保されたままである。
    await a.reserve({ actorRef: 'v1_actor_2' })
    expect(await a.status()).toMatchObject({ heldMicroUsd: 50_000 })

    // 金額が分かれば、あとから精算できる。
    expect(await a.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'failed', reason: 'upstream_disconnect' })).toMatchObject({
      state: 'settled',
      chargedMicroUsd: 16_000,
    })
    expect(await a.status()).toMatchObject({ settledMicroUsd: 16_000, heldMicroUsd: 25_000, unknown: 0 })
  })

  it('does not mark an operation unknown before it has started', async () => {
    const a = await ledgers.open()
    const { operationId } = await a.reserve()
    expect(await a.stub.markUnknown(operationId, 'upstream_disconnect')).toMatchObject({ state: 'reserved' })
    expect(await a.status()).toMatchObject({ unknown: 0 })
  })

  it('lets the operator settle an unknown operation with the confirmed amount', async () => {
    const a = await ledgers.open()
    const confirmed = await a.run()
    const unconfirmed = await a.run({ actorRef: 'v1_actor_2' })
    await a.stub.markUnknown(confirmed, 'upstream_disconnect')
    await a.stub.markUnknown(unconfirmed, 'upstream_disconnect')

    expect(await a.stub.resolveUnknown(confirmed, 12_000, 'ops-1')).toMatchObject({ state: 'settled', chargedMicroUsd: 12_000 })
    // 金額を省くと、予約した金額の全額で精算する。
    expect(await a.stub.resolveUnknown(unconfirmed, undefined, 'ops-1')).toMatchObject({ state: 'settled', chargedMicroUsd: 25_000 })
    expect(await a.status()).toMatchObject({ settledMicroUsd: 37_000, heldMicroUsd: 0, unknown: 0 })

    // 同じ指示がもう一度届いても、金額は変わらない。台帳にない操作 ID には null が返る。
    expect(await a.stub.resolveUnknown(confirmed, 1_000, 'ops-1')).toMatchObject({ state: 'settled', chargedMicroUsd: 12_000 })
    expect(await a.stub.resolveUnknown('op_missing', 1_000, 'ops-1')).toBeNull()

    await ledgers.flush()
    expect(ledgers.sent().filter(event => event.event === 'quota.settled')).toMatchObject([
      { operation_id: confirmed, amount_microusd: 12_000, reason: 'operator_resolved', operator: 'ops-1' },
      { operation_id: unconfirmed, amount_microusd: 25_000, reason: 'unresolved_charged_max', operator: 'ops-1' },
    ])
  })
})

describe('checkpoint', () => {
  it('lets a running operation proceed and records the stage', async () => {
    const a = await ledgers.open()
    const operationId = await a.run()

    const calls: [Stage, string | null][] = [
      ['route', 'jev-latest'], ['embed', '@cf/baai/bge-m3'], ['search', null], ['rerank', '@cf/baai/bge-reranker-base'], ['assess', 'jev-latest'], ['generate', '@cf/openai/gpt-oss-20b'],
    ]
    for (const [stage, model] of calls) expect(await a.stub.checkpoint(operationId, stage, model)).toEqual({ proceed: true, reason: null })
    expect(await a.rows('SELECT stage, attempts FROM operations WHERE operation_id = ?', operationId)).toEqual([{ stage: 'generate', attempts: calls.length }])
    expect(await a.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'completed' })).toMatchObject({ stage: 'generate' })

    // 呼び出しのたびの記録は、監査記録にしない。
    await ledgers.flush()
    expect(ledgers.sent().map(event => event.event)).toEqual(['quota.reserved', 'quota.started', 'quota.settled'])
  })

  it('refuses when the operation is not running', async () => {
    const a = await ledgers.open()
    const { operationId } = await a.reserve()
    expect(await a.stub.checkpoint(operationId, 'embed', null)).toEqual({ proceed: false, reason: 'not_running' })

    await a.stub.start(operationId)
    await a.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'completed' })
    expect(await a.stub.checkpoint(operationId, 'generate', null)).toEqual({ proceed: false, reason: 'not_running' })
    expect(await a.stub.checkpoint('op_missing', 'generate', null)).toEqual({ proceed: false, reason: 'operation_not_found' })
  })

  it('refuses when the model is stopped', async () => {
    const a = await ledgers.open()
    const operationId = await a.run()
    expect(await a.stub.setStop('model:@cf/openai/gpt-oss-20b', 'price_changed', 'ops-1')).toEqual({ changed: true })

    expect(await a.stub.checkpoint(operationId, 'generate', '@cf/openai/gpt-oss-20b')).toEqual({ proceed: false, reason: 'model_stopped' })
    // ほかのモデルの呼び出しと、モデルを使わない段階は続けられる。断られた段階は記録されない。
    expect(await a.stub.checkpoint(operationId, 'rerank', '@cf/baai/bge-reranker-base')).toEqual({ proceed: true, reason: null })
    expect(await a.stub.checkpoint(operationId, 'search', null)).toEqual({ proceed: true, reason: null })
    expect(await a.rows('SELECT stage, attempts FROM operations WHERE operation_id = ?', operationId)).toEqual([{ stage: 'search', attempts: 2 }])

    // モデルを止めていても、新しい予約と精算は続く。
    await a.reserve({ actorRef: 'v1_actor_2' })
    expect(await a.stub.settle({ operationId, amountMicroUsd: 16_000, outcome: 'insufficient' })).toMatchObject({ state: 'settled' })

    expect(await a.stub.clearStop('model:@cf/openai/gpt-oss-20b', 'ops-1')).toEqual({ changed: true })
    const next = await a.run({ actorRef: 'v1_actor_3' })
    expect(await a.stub.checkpoint(next, 'generate', '@cf/openai/gpt-oss-20b')).toEqual({ proceed: true, reason: null })
  })

  it('refuses after the run deadline', async () => {
    const a = await ledgers.open()
    const operationId = await a.run()

    ledgers.clock.now = T0 + QUOTA.runWithinMs
    expect(await a.stub.checkpoint(operationId, 'generate', null)).toEqual({ proceed: true, reason: null })
    ledgers.clock.now += 1
    expect(await a.stub.checkpoint(operationId, 'generate', null)).toEqual({ proceed: false, reason: 'run_deadline_passed' })
  })
})

describe('input checks', () => {
  it('rejects values that are not valid and leaves nothing behind', async () => {
    const a = await ledgers.open()
    await expect(native(a.stub.reserve(reserveRequest({ amountMicroUsd: 0 })))).rejects.toThrow('amountMicroUsd is not valid')
    await expect(native(a.stub.reserve(reserveRequest({ amountMicroUsd: 0.5 })))).rejects.toThrow('amountMicroUsd is not valid')
    await expect(native(a.stub.reserve(reserveRequest({ operationKey: '' })))).rejects.toThrow('operationKey is not valid')
    await expect(native(a.stub.reserve(reserveRequest({ actorRef: 'x'.repeat(257) })))).rejects.toThrow('actorRef is not valid')
    // ほかの台帳のリクエストは受け付けない。
    await expect(native(a.stub.reserve(reserveRequest({ ledger: 'B' })))).rejects.toThrow('ledger does not match this object')
    await expect(native(a.stub.status('B'))).rejects.toThrow('ledger does not match this object')
    expect(await a.status()).toMatchObject({ acceptedToday: 0, heldMicroUsd: 0, auditPending: 0 })

    const operationId = await a.run()
    await expect(native(a.stub.checkpoint(operationId, 'publish' as Stage, null))).rejects.toThrow('stage is not valid')
    await expect(native(a.stub.settle({ operationId, amountMicroUsd: -1, outcome: 'completed' }))).rejects.toThrow('amountMicroUsd is not valid')
    await expect(native(a.stub.markUnknown(operationId, ''))).rejects.toThrow('reason is not valid')
    await expect(native(a.stub.start('op_missing'))).rejects.toThrow('operation not found')
    await expect(native(a.stub.settle({ operationId: 'op_missing', amountMicroUsd: 1, outcome: 'completed' }))).rejects.toThrow('operation not found')
    expect(await a.status()).toMatchObject({ running: 1, heldMicroUsd: 25_000, settledMicroUsd: 0 })
  })
})

describe('a ledger object that cannot read its own name', () => {
  it('learns the ledger from the caller, even before the first reservation', async () => {
    // 台帳の名前の形をしていない Durable Object は、自分の名前から台帳を決められない。名前を読めない実行環境と同じ条件になる。
    const stub = exports.Quota.getByName('object-without-a-ledger-name')
    await expect(native(stub.reconcile())).rejects.toThrow('ledger is not known')
    await expect(native(stub.setStop('intake', 'test', 'operator-1'))).rejects.toThrow('ledger is not known')

    expect(await stub.reconcile('C')).toMatchObject({ resent: 0 })
    expect(await stub.setStop('intake', 'test', 'operator-1', 'C')).toEqual({ changed: true })
    expect((await stub.status('C')).stops.map(stop => stop.scope)).toEqual(['intake'])
    // 台帳が決まったあとは、名前を渡さない呼び出しも動く。ほかの台帳の名前は受け付けない。
    expect(await stub.clearStop('intake', 'operator-1')).toEqual({ changed: true })
    await expect(native(stub.reconcile('D'))).rejects.toThrow('ledger does not match this object')
  })
})
