import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, vi, type MockInstance } from 'vitest'
import { QUOTA, type AuditEvent, type LedgerName, type LedgerStatus, type ReserveRequest } from '../../shared/contracts.ts'
import type { Quota } from '../src/index.ts'
import type { QuotaLimits } from '../src/ledger/context.ts'

/**
 * テストの基準にする時刻（2031-01-15 12:00:00 UTC）。
 * 実際の時刻より先なので、Durable Object が設定したアラームは、テストが動かすまで発火しない。
 */
export const T0 = Date.UTC(2031, 0, 15, 12, 0, 0)

export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE

/** テストが進める時計。開いた Durable Object は、この時刻を読む。 */
export interface TestClock {
  now: number
}

/**
 * RPC の呼び出しの結果を、ふつうの Promise にして返す。例外を確かめるテストで使う。
 * スタブが返す RPC 用の Promise をそのまま `expect()` に渡すと、例外を確かめたあとでも、未処理のエラーが Vitest に報告される。
 */
export async function native<Call>(call: Call): Promise<Awaited<Call>> {
  return await call
}

/**
 * テストで予約する金額（0.025 USD）。設計の資料の計算例にそろえる。
 * 台帳は、渡された金額をそのまま予約する。本番で予約する金額（`QUOTA.reservationMicroUsd`）を変えても、台帳の動きは変わらない。
 */
const RESERVATION = 25_000

let requestCount = 0

/** 予約のリクエストを作る。呼ぶたびに、操作キーとリクエスト ID が変わる。 */
export function reserveRequest(overrides: Partial<ReserveRequest> = {}): ReserveRequest {
  requestCount += 1
  return {
    ledger: 'A',
    operationKey: `key-${requestCount}`,
    inputHash: `input-${requestCount}`,
    actorRef: 'v1_actor_1',
    requestId: `req_${requestCount}`,
    amountMicroUsd: RESERVATION,
    priceVersion: '2031-01',
    ...overrides,
  }
}

/** テストから台帳を操作するための入れ物。 */
export interface TestLedger {
  ledger: LedgerName
  stub: DurableObjectStub<Quota>
  /** 予約する。予約できなければ、テストを失敗させる。 */
  reserve(overrides?: Partial<ReserveRequest>): Promise<{ operationId: string; startBy: number }>
  /** 予約して、開始を記録する。操作 ID を返す。 */
  run(overrides?: Partial<ReserveRequest>): Promise<string>
  status(): Promise<LedgerStatus>
  /** いまの月の予算の残り（月の予算 − 確定した金額 − 確定していない予約）。 */
  available(): Promise<number>
  /** 上限の一部を差し替える。 */
  setLimits(limits: Partial<QuotaLimits>): Promise<void>
  /** 設定されているアラームを 1 回動かす。アラームがなければ false を返す。 */
  alarm(): Promise<boolean>
  alarmAt(): Promise<number | null>
  /** 台帳の SQLite に、SQL を直接実行する。 */
  rows<Row extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): Promise<Row[]>
  /** 確認が届いていない監査記録を、すべて確認済みにする。時計を 15 分より先へ進める前に呼ぶ。 */
  acknowledgeAll(): Promise<void>
}

/**
 * 台帳のテストの準備と後片付けを登録する。
 *
 * テストごとに、時計を基準の時刻に戻し、監査用の Queue への送信を記録に置き換える。`console.log()` の出力は止める。
 * テストが終わったら、送信の完了を待ってから、Durable Object の保存内容をすべて消す。
 */
export function useLedgers() {
  const clock: TestClock = { now: T0 }
  const background: Promise<unknown>[] = []
  let sendBatch: MockInstance<Queue<AuditEvent>['sendBatch']>
  let log: MockInstance<typeof console.log>

  /** `ctx.waitUntil()` に渡された処理が終わるまで待つ。 */
  async function flush(): Promise<void> {
    while (background.length > 0) await Promise.all(background.splice(0))
  }

  beforeEach(() => {
    clock.now = T0
    sendBatch = vi.spyOn(env.AUDIT_QUEUE, 'sendBatch').mockResolvedValue({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } })
    // 状態が変わるたびに出るログで、テストの結果が読みにくくならないようにする。
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(async () => {
    await flush()
    vi.restoreAllMocks()
    await reset()
  })

  /** 台帳を開き、時計と上限をテスト用に差し替える。 */
  async function open(ledger: LedgerName = 'A', limits: Partial<QuotaLimits> = {}): Promise<TestLedger> {
    const stub = exports.Quota.getByName(`ledger-${ledger}`)
    await runInDurableObject(stub, (instance: Quota, state) => {
      instance.clock = () => clock.now
      instance.limits = { ...QUOTA, ...limits }
      vi.spyOn(state, 'waitUntil').mockImplementation((promise: Promise<unknown>) => {
        background.push(promise)
      })
    })

    const handle: TestLedger = {
      ledger,
      stub,
      async reserve(overrides = {}) {
        const response = await stub.reserve(reserveRequest({ ledger, ...overrides }))
        if (response.outcome !== 'reserved') throw new Error(`expected a reservation, got ${JSON.stringify(response)}`)
        return { operationId: response.operationId, startBy: response.startBy }
      },
      async run(overrides = {}) {
        const { operationId } = await handle.reserve(overrides)
        expect(await stub.start(operationId)).toEqual({ started: true, state: 'running' })
        return operationId
      },
      async status() {
        return stub.status(ledger)
      },
      async available() {
        const status = await stub.status(ledger)
        return status.monthlyBudgetMicroUsd - status.settledMicroUsd - status.heldMicroUsd
      },
      async setLimits(changes) {
        await runInDurableObject(stub, (instance: Quota) => {
          instance.limits = { ...instance.limits, ...changes }
        })
      },
      async alarm() {
        return runDurableObjectAlarm(stub)
      },
      async alarmAt() {
        return runInDurableObject(stub, (_instance: Quota, state) => state.storage.getAlarm())
      },
      async rows<Row extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
        return runInDurableObject(stub, (_instance: Quota, state) => state.storage.sql.exec<Row>(query, ...bindings).toArray())
      },
      async acknowledgeAll() {
        const pending = await handle.rows<{ event_id: string }>('SELECT event_id FROM audit_outbox WHERE acked_at IS NULL')
        await stub.acknowledge(pending.map(row => row.event_id))
      },
    }
    return handle
  }

  return {
    clock,
    open,
    flush,
    /** 監査用の Queue の `sendBatch()` の記録。 */
    get sendBatch() {
      return sendBatch
    },
    /** これまでに Queue に送った監査記録。送った順に並ぶ。 */
    sent(): AuditEvent[] {
      return sendBatch.mock.calls.flatMap(([messages]) => [...messages].map(message => message.body))
    },
    /**
     * これまでに `console.log()` に出たログ。出た順に並ぶ。
     * この実行環境では、`console.log` を読むたびに別の関数が返る。そのため、`console.log` そのものを `expect()` に渡しても、呼び出しを確かめられない。
     */
    logged(): Record<string, unknown>[] {
      return log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    },
  }
}
