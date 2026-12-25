import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'
import { LEDGERS, QUOTA, type ControlMessage, type LedgerName } from '../../shared/contracts.ts'
import { stackOf } from '../../shared/stack.ts'
import worker from '../src/index.ts'
import { reserveRequest, T0, useLedgers, type TestLedger } from './helpers.ts'

const ledgers = useLedgers()

const MODEL = '@cf/openai/gpt-oss-20b'

/**
 * 4 つの台帳をすべて開く。
 * 運用の指示はどの台帳にも届くので、どの台帳でも、テストの時計が使われ、監査記録の送信が終わるのを待てるようにする。
 */
async function openAll(): Promise<Record<LedgerName, TestLedger>> {
  const [A, B, C, D] = await Promise.all(LEDGERS.map(ledger => ledgers.open(ledger)))
  return { A, B, C, D }
}

/**
 * 管理用の Queue のメッセージを、並べた順に Worker に渡す。メッセージの ID は、順に m1、m2、… である。
 * 確認済みにしたメッセージと、配信のやり直しを求めたメッセージの ID を返す。
 */
async function deliver(...bodies: unknown[]): Promise<{ acked: string[]; retried: string[] }> {
  const messages = bodies.map((body, index) => ({ id: `m${index + 1}`, timestamp: T0, attempts: 1, body }))
  const batch = createMessageBatch(stackOf().names.controlQueue, messages)
  const ctx = createExecutionContext()
  await worker.queue(batch, env, ctx)
  const result = await getQueueResult(batch, ctx)
  return { acked: result.explicitAcks, retried: result.retryMessages.map(message => message.msgId) }
}

/** 台帳ごとの、止めている対象の一覧。Monitor Worker と同じ入口から読む。 */
async function stoppedScopes(): Promise<Record<string, string[]>> {
  const statuses = await exports.LedgerReader.statuses()
  return Object.fromEntries(statuses.map(status => [status.ledger, status.stops.map(stop => stop.scope)]))
}

describe('control messages', () => {
  it('stops intake on every ledger and resumes only the listed ledgers', async () => {
    const all = await openAll()
    const stop: ControlMessage = { command: 'stop', ledgers: 'all', scope: 'intake', reason: 'incident-42', operator: 'ops-1' }
    expect(await deliver(stop)).toEqual({ acked: ['m1'], retried: [] })
    expect(await stoppedScopes()).toEqual({ A: ['intake'], B: ['intake'], C: ['intake'], D: ['intake'] })
    for (const ledger of LEDGERS) {
      expect(await all[ledger].stub.reserve(reserveRequest({ ledger }))).toEqual({ outcome: 'stopped', reason: 'intake_stopped' })
    }

    const resume: ControlMessage = { command: 'resume', ledgers: ['A', 'C'], scope: 'intake', operator: 'ops-2' }
    expect(await deliver(resume)).toEqual({ acked: ['m1'], retried: [] })
    expect(await stoppedScopes()).toEqual({ A: [], B: ['intake'], C: [], D: ['intake'] })
    await all.A.reserve()
    expect(await all.B.stub.reserve(reserveRequest({ ledger: 'B' }))).toEqual({ outcome: 'stopped', reason: 'intake_stopped' })

    // 指示は、対象の台帳ごとに監査記録として残る。
    await ledgers.flush()
    const admin = ledgers.sent().filter(event => event.event.startsWith('admin.')).map(event => [event.source, event.seq, event.event, event.operator])
    expect(admin.sort()).toEqual([
      ['ledger-A', 1, 'admin.stop_set', 'ops-1'],
      ['ledger-A', 2, 'admin.stop_cleared', 'ops-2'],
      ['ledger-B', 1, 'admin.stop_set', 'ops-1'],
      ['ledger-C', 1, 'admin.stop_set', 'ops-1'],
      ['ledger-C', 2, 'admin.stop_cleared', 'ops-2'],
      ['ledger-D', 1, 'admin.stop_set', 'ops-1'],
    ])
  })

  it('stops the calls of one model on the listed ledgers', async () => {
    const all = await openAll()
    const onA = await all.A.run()
    const onB = await all.B.run()

    expect(await deliver({ command: 'stop', ledgers: ['A'], scope: `model:${MODEL}`, reason: 'price_changed', operator: 'ops-1' })).toEqual({ acked: ['m1'], retried: [] })
    expect(await all.A.stub.checkpoint(onA, 'generate', MODEL)).toEqual({ proceed: false, reason: 'model_stopped' })
    expect(await all.B.stub.checkpoint(onB, 'generate', MODEL)).toEqual({ proceed: true, reason: null })
    expect(await stoppedScopes()).toEqual({ A: [`model:${MODEL}`], B: [], C: [], D: [] })

    expect(await deliver({ command: 'resume', ledgers: 'all', scope: `model:${MODEL}`, operator: 'ops-1' })).toEqual({ acked: ['m1'], retried: [] })
    expect(await all.A.stub.checkpoint(onA, 'generate', MODEL)).toEqual({ proceed: true, reason: null })
  })

  it('settles an unknown operation with the amount in the message, or in full without it', async () => {
    const all = await openAll()
    const confirmed = await all.B.run({ actorRef: 'v1_actor_1' })
    const unconfirmed = await all.B.run({ actorRef: 'v1_actor_2' })
    await all.B.stub.markUnknown(confirmed, 'upstream_disconnect')
    await all.B.stub.markUnknown(unconfirmed, 'upstream_disconnect')

    expect(
      await deliver(
        { command: 'resolve_unknown', ledger: 'B', operationId: confirmed, amountMicroUsd: 12_000, operator: 'ops-1' },
        { command: 'resolve_unknown', ledger: 'B', operationId: unconfirmed, operator: 'ops-1' },
        // 台帳にない操作 ID は、やり直しても結果が変わらないので、確認済みにする。
        { command: 'resolve_unknown', ledger: 'B', operationId: 'op_missing', operator: 'ops-1' },
      ),
    ).toEqual({ acked: ['m1', 'm2', 'm3'], retried: [] })
    expect(ledgers.logged()).toContainEqual({ event: 'control.applied', message_id: 'm3', command: 'resolve_unknown', ledgers: ['B'], operation_id: 'op_missing', state: 'not_found' })

    expect(await all.B.status()).toMatchObject({ settledMicroUsd: 37_000, heldMicroUsd: 0, unknown: 0 })
    await ledgers.flush()
    expect(ledgers.sent().filter(event => event.event === 'quota.settled')).toMatchObject([
      { source: 'ledger-B', operation_id: confirmed, amount_microusd: 12_000, reason: 'operator_resolved', operator: 'ops-1' },
      { source: 'ledger-B', operation_id: unconfirmed, amount_microusd: 25_000, reason: 'unresolved_charged_max', operator: 'ops-1' },
    ])
  })

  it('resends the unacknowledged audit events of the listed ledgers', async () => {
    const all = await openAll()
    await all.A.stub.setStop(`model:${MODEL}`, 'price_changed', 'ops-1')
    await all.B.stub.setStop(`model:${MODEL}`, 'price_changed', 'ops-1')
    await all.C.stub.setStop(`model:${MODEL}`, 'price_changed', 'ops-1')
    await all.C.acknowledgeAll()
    await ledgers.flush()
    const original = ledgers.sent()
    ledgers.sendBatch.mockClear()

    expect(await deliver({ command: 'resend_audit', ledgers: ['A', 'C'], operator: 'ops-1' })).toEqual({ acked: ['m1'], retried: [] })
    // 確認が届いた記録と、対象でない台帳の記録は送り直さない。
    expect(ledgers.sent()).toEqual(original.filter(event => event.source === 'ledger-A'))
    expect(ledgers.logged()).toContainEqual({ event: 'control.applied', message_id: 'm1', command: 'resend_audit', ledgers: ['A', 'C'], resent: 1 })
  })

  it('changes nothing when the same message is delivered twice', async () => {
    const all = await openAll()
    const operationId = await all.A.run()
    await all.A.stub.markUnknown(operationId, 'upstream_disconnect')
    const stop: ControlMessage = { command: 'stop', ledgers: ['A'], scope: 'intake', reason: 'incident-42', operator: 'ops-1' }
    const resolve: ControlMessage = { command: 'resolve_unknown', ledger: 'A', operationId, amountMicroUsd: 12_000, operator: 'ops-1' }

    expect(await deliver(stop, resolve, stop, resolve)).toEqual({ acked: ['m1', 'm2', 'm3', 'm4'], retried: [] })
    expect(await all.A.status()).toMatchObject({ settledMicroUsd: 12_000, heldMicroUsd: 0, stops: [{ scope: 'intake', reason: 'incident-42', operator: 'ops-1', since: T0 }] })
    await ledgers.flush()
    expect(ledgers.sent().map(event => event.event)).toEqual(['quota.reserved', 'quota.started', 'quota.unknown', 'admin.stop_set', 'quota.settled'])
  })

  it('reads a message body that arrives as a JSON string', async () => {
    await openAll()
    const body = JSON.stringify({ command: 'stop', ledgers: ['D'], scope: 'intake', reason: 'incident-42', operator: 'ops-1' })
    expect(await deliver(body)).toEqual({ acked: ['m1'], retried: [] })
    expect(await stoppedScopes()).toEqual({ A: [], B: [], C: [], D: ['intake'] })
  })

  it('acknowledges messages that are not valid without applying them', async () => {
    await openAll()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const valid = { command: 'stop', ledgers: ['A'], scope: 'intake', reason: 'incident-42', operator: 'ops-1' }
    const invalid: [body: unknown, problem: string][] = [
      ['{"command":"stop"', 'invalid_json'],
      [null, 'not_an_object'],
      [[valid], 'not_an_object'],
      [{ ...valid, command: 'delete_ledger' }, 'unknown_command'],
      [{ ...valid, command: 'toString' }, 'unknown_command'],
      [{ ...valid, note: 'secret-note' }, 'unexpected_field'],
      [{ ...valid, operator: '' }, 'invalid_operator'],
      [{ ...valid, ledgers: [] }, 'invalid_ledgers'],
      [{ ...valid, ledgers: ['A', 'E'] }, 'invalid_ledgers'],
      [{ ...valid, ledgers: 'A' }, 'invalid_ledgers'],
      [{ ...valid, scope: 'model:' }, 'invalid_scope'],
      [{ ...valid, scope: 'everything' }, 'invalid_scope'],
      [{ ...valid, reason: 42 }, 'invalid_reason'],
      [{ command: 'resume', ledgers: ['A'], scope: 'intake', reason: 'incident-42', operator: 'ops-1' }, 'unexpected_field'],
      [{ command: 'resolve_unknown', ledger: 'E', operationId: 'op_1', operator: 'ops-1' }, 'invalid_ledger'],
      [{ command: 'resolve_unknown', ledger: 'A', operationId: '', operator: 'ops-1' }, 'invalid_operation_id'],
      [{ command: 'resolve_unknown', ledger: 'A', operationId: 'op_1', amountMicroUsd: 1.5, operator: 'ops-1' }, 'invalid_amount'],
      [{ command: 'resolve_unknown', ledger: 'A', operationId: 'op_1', amountMicroUsd: -1, operator: 'ops-1' }, 'invalid_amount'],
      [{ command: 'resend_audit', ledgers: 'all' }, 'invalid_operator'],
    ]

    const result = await deliver(...invalid.map(([body]) => body))
    // どのメッセージも確認済みにする。やり直しても結果が変わらないので、Queue に残さない。
    expect(result).toEqual({ acked: invalid.map((_, index) => `m${index + 1}`), retried: [] })
    expect(error.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
      invalid.map(([, problem], index) => ({ event: 'control.invalid', message_id: `m${index + 1}`, problem })),
    )

    // 台帳には何も伝わらない。
    expect(await stoppedScopes()).toEqual({ A: [], B: [], C: [], D: [] })
    expect(ledgers.sendBatch).not.toHaveBeenCalled()
  })

  it('asks the Queue to deliver the message again when a ledger cannot apply it', async () => {
    const all = await openAll()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await all.A.stub.setStop(`model:${MODEL}`, 'price_changed', 'ops-1')
    await ledgers.flush()
    const [event] = ledgers.sent()
    const resend: ControlMessage = { command: 'resend_audit', ledgers: ['A'], operator: 'ops-1' }
    const stop: ControlMessage = { command: 'stop', ledgers: ['B'], scope: 'intake', reason: 'incident-42', operator: 'ops-1' }

    // 監査用の Queue に送れない間は、送り直しの指示を終えられない。同じバッチの次のメッセージは、そのまま処理する。
    ledgers.sendBatch.mockRejectedValueOnce(new Error('queue unavailable'))
    expect(await deliver(resend, stop)).toEqual({ acked: ['m2'], retried: ['m1'] })
    expect(error).toHaveBeenCalledWith(expect.stringContaining('"event":"control.failed","message_id":"m1","command":"resend_audit","attempts":1'))
    expect(await stoppedScopes()).toEqual({ A: [`model:${MODEL}`], B: ['intake'], C: [], D: [] })

    // Queue がやり直した配信で、指示が終わる。
    ledgers.sendBatch.mockClear()
    expect(await deliver(resend)).toEqual({ acked: ['m1'], retried: [] })
    expect(ledgers.sent()).toEqual([event])
  })
})

describe('scheduled', () => {
  it('reconciles every ledger', async () => {
    const all = await openAll()
    for (const ledger of LEDGERS) await all[ledger].reserve()
    expect((await exports.LedgerReader.statuses()).map(status => status.heldMicroUsd)).toEqual([25_000, 25_000, 25_000, 25_000])

    ledgers.clock.now = T0 + QUOTA.startWithinMs + 1
    await worker.scheduled(createScheduledController({ cron: '*/5 * * * *', scheduledTime: ledgers.clock.now }), env, createExecutionContext())

    // 開始の期限を過ぎた予約は、どの台帳でも取り消される。
    expect((await exports.LedgerReader.statuses()).map(status => [status.ledger, status.heldMicroUsd])).toEqual([['A', 0], ['B', 0], ['C', 0], ['D', 0]])
    expect(ledgers.logged().filter(entry => entry.event === 'reconcile.finished')).toEqual(
      LEDGERS.map(ledger => ({ event: 'reconcile.finished', cron: '*/5 * * * *', ledger, cancelled: 1, unknown: 0, settled: 0, forgotten: 0, resent: 0 })),
    )
  })

  it('reports the failure of one ledger after reconciling the others', async () => {
    const all = await openAll()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const ledger of LEDGERS) await all[ledger].reserve()
    // 台帳 C だけ、点検の SQL が失敗するようにする。
    await all.C.rows('DROP TABLE actor_days')

    ledgers.clock.now = T0 + QUOTA.startWithinMs + 1
    const controller = createScheduledController({ cron: '*/5 * * * *', scheduledTime: ledgers.clock.now })
    await expect(worker.scheduled(controller, env, createExecutionContext())).rejects.toThrow('reconcile failed for 1 ledger(s)')

    expect(error).toHaveBeenCalledWith(expect.stringContaining('"event":"reconcile.failed","cron":"*/5 * * * *","ledger":"C"'))
    expect((await Promise.all([all.A, all.B, all.D].map(ledger => ledger.status()))).map(status => status.heldMicroUsd)).toEqual([0, 0, 0])
    // 失敗した台帳では、予約の取り消しも元に戻っている。
    expect(await all.C.rows(`SELECT state FROM operations`)).toEqual([{ state: 'reserved' }])
  })
})

describe('LedgerReader', () => {
  it('returns the status of the four ledgers in the order A to D', async () => {
    const all = await openAll()
    await all.C.run()
    const statuses = await exports.LedgerReader.statuses()
    expect(statuses.map(status => status.ledger)).toEqual(['A', 'B', 'C', 'D'])
    expect(statuses[2]).toEqual({
      ledger: 'C',
      month: '2031-01',
      monthlyBudgetMicroUsd: QUOTA.ledgerMonthlyMicroUsd,
      settledMicroUsd: 0,
      heldMicroUsd: 25_000,
      acceptedToday: 1,
      running: 1,
      unknown: 0,
      auditPending: 2,
      auditOldestPendingMs: 0,
      stops: [],
    })
    expect(statuses[0]).toMatchObject({ ledger: 'A', heldMicroUsd: 0, acceptedToday: 0, auditPending: 0, auditOldestPendingMs: null })
  })
})
