import { DurableObject } from 'cloudflare:workers'
import { sealAuditEvent } from '../../shared/audit.ts'
import {
  QUOTA,
  type LedgerName,
  type LedgerStatus,
  type OperationState,
  type OperationView,
  type QuotaRpc,
  type ReserveRequest,
  type ReserveResponse,
  type SettleRequest,
  type Stage,
  type StopScope,
} from '../../shared/contracts.ts'
import type { LedgerTx, QuotaLimits } from './ledger/context.ts'
import { cancel, checkpoint, markUnknown, reserve, resolveUnknown, settle, start } from './ledger/operations.ts'
import { acknowledgeAudit, appendAudit, nextAuditResendAt, pruneAcknowledgedAudit, takeAuditForResend, type UnsealedAuditEvent } from './ledger/outbox.ts'
import { SCHEMA } from './ledger/schema.ts'
import { readStatus } from './ledger/status.ts'
import { clearStop, setStop } from './ledger/stops.ts'
import { nextDeadline, sweep, type SweepResult } from './ledger/sweep.ts'
import { ledgerOfObjectName, objectNameOf } from './ledgers.ts'
import { checked, checkedReserveRequest, checkedSettleRequest, isAmount, isLedgerName, isStage, isStopScope, isText } from './validate.ts'

/** Queue の `sendBatch()` が 1 回で受け付けるメッセージの数の上限。 */
const SEND_BATCH_SIZE = 100

/** `reconcile()` の結果。状態が変わった件数と、送り直した監査記録の件数。 */
export type ReconcileResult = SweepResult & { resent: number }

/**
 * 予算の台帳。台帳 1 つが Durable Object 1 つに当たり、名前は `ledger-A` から `ledger-D` である。
 *
 * 状態の変更と監査記録は、1 つのトランザクションで SQLite に保存される。どちらかだけが残ることはない。
 * 監査記録は、トランザクションのあとで監査用の Queue に送られる。送信に失敗しても、呼び出し元にはエラーを返さない。
 * 記録は台帳に残っているので、受け取りの確認が届くまで、アラームが送り直す。
 */
export class Quota extends DurableObject<Env> implements QuotaRpc {
  /**
   * テストが差し替える時計と上限。本番では、この初期値のまま動く。
   * インスタンスのプロパティは RPC では読み書きできないので、ほかの Worker からは変えられない。
   */
  clock: () => number = Date.now
  limits: QuotaLimits = QUOTA

  private readonly sql: SqlStorage
  /** 監査記録の送信元（`ledger-A` など）。最初のトランザクションで決まる。 */
  private source: string | undefined
  /** 設定してあるアラームの時刻。`null` はアラームがないことを、`undefined` はまだ分からないことを表す。 */
  private alarmAt: number | null | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(SCHEMA)
  }

  async reserve(request: ReserveRequest): Promise<ReserveResponse> {
    const valid = checkedReserveRequest(request)
    const response = await this.commit(valid.ledger, tx => reserve(tx, valid))
    if (response.outcome !== 'reserved') {
      console.log(JSON.stringify({ event: 'quota.reserve_refused', source: this.source, request_id: valid.requestId, ...refusalOf(response) }))
    }
    return response
  }

  async start(operationId: string): Promise<{ started: boolean; state: OperationState }> {
    const id = checked(operationId, isText, 'operationId')
    return this.commit(undefined, tx => start(tx, id))
  }

  async checkpoint(operationId: string, stage: Stage, model: string | null): Promise<{ proceed: boolean; reason: string | null }> {
    const id = checked(operationId, isText, 'operationId')
    const validStage = checked(stage, isStage, 'stage')
    const validModel = model === null ? null : checked(model, isText, 'model')
    return this.commit(undefined, tx => checkpoint(tx, id, validStage, validModel))
  }

  async settle(request: SettleRequest): Promise<OperationView> {
    const valid = checkedSettleRequest(request)
    const view = await this.commit(undefined, tx => settle(tx, valid))
    if (view.state !== 'settled') {
      console.error(JSON.stringify({ event: 'quota.settle_ignored', source: this.source, operation_id: view.operationId, state: view.state }))
    }
    return view
  }

  async markUnknown(operationId: string, reason: string): Promise<OperationView> {
    const id = checked(operationId, isText, 'operationId')
    const validReason = checked(reason, isText, 'reason')
    return this.commit(undefined, tx => markUnknown(tx, id, validReason))
  }

  async cancel(operationId: string, reason: string): Promise<OperationView> {
    const id = checked(operationId, isText, 'operationId')
    const validReason = checked(reason, isText, 'reason')
    return this.commit(undefined, tx => cancel(tx, id, validReason))
  }

  async status(ledger: LedgerName): Promise<LedgerStatus> {
    const name = checked(ledger, isLedgerName, 'ledger')
    return this.commit(name, tx => readStatus(tx, name))
  }

  /**
   * 期限を過ぎた質問を次の状態へ進め、受け取りの確認が届いていない監査記録を送り直す。
   * アラームが呼ぶ。アラームが動かなかったときに備えて、Cron も 5 分ごとにすべての台帳で呼ぶ。
   *
   * state Worker の中から呼ぶメソッド（このメソッド、`acknowledge`、`setStop`、`clearStop`、`resolveUnknown`）には、台帳の名前を渡す。
   * まだ 1 件も予約していない台帳でも、名前が決まるようにするためである（`bind()` を参照）。
   */
  async reconcile(ledger?: LedgerName): Promise<ReconcileResult> {
    const swept = await this.commit(ledgerOrUndefined(ledger), tx => {
      const result = sweep(tx)
      pruneAcknowledgedAudit(tx.sql)
      return result
    })
    const { count } = await this.resend(false)
    return { ...swept, resent: count }
  }

  /** Audit Worker が D1 と R2 に保存した監査記録を、確認済みにする。確認済みに変わった件数を返す。 */
  async acknowledge(eventIds: string[], ledger?: LedgerName): Promise<{ acknowledged: number }> {
    const ids = checked(eventIds, isTextList, 'eventIds')
    const acknowledged = await this.commit(ledgerOrUndefined(ledger), tx => acknowledgeAudit(tx.sql, tx.now, ids))
    console.log(JSON.stringify({ event: 'audit.acknowledged', source: this.source, requested: ids.length, acknowledged }))
    return { acknowledged }
  }

  /** 運用担当者が、受付（`intake`）かモデルの呼び出し（`model:<名前>`）を止める。すでに止まっていれば `changed` は false になる。 */
  async setStop(scope: StopScope, reason: string, operator: string, ledger?: LedgerName): Promise<{ changed: boolean }> {
    const validScope = checked(scope, isStopScope, 'scope')
    const validReason = checked(reason, isText, 'reason')
    const validOperator = checked(operator, isText, 'operator')
    return { changed: await this.commit(ledgerOrUndefined(ledger), tx => setStop(tx, validScope, validReason, validOperator)) }
  }

  /** 運用担当者が、止めた受付かモデルの呼び出しを再開する。止まっていなければ `changed` は false になる。 */
  async clearStop(scope: StopScope, operator: string, ledger?: LedgerName): Promise<{ changed: boolean }> {
    const validScope = checked(scope, isStopScope, 'scope')
    const validOperator = checked(operator, isText, 'operator')
    return { changed: await this.commit(ledgerOrUndefined(ledger), tx => clearStop(tx, validScope, validOperator)) }
  }

  /**
   * 運用担当者が、費用が不明の質問を、確かめた金額で精算する。金額を省くと、予約した金額の全額で精算する。
   * 台帳にない操作 ID には `null` を返す。
   */
  async resolveUnknown(operationId: string, amountMicroUsd: number | undefined, operator: string, ledger?: LedgerName): Promise<OperationView | null> {
    const id = checked(operationId, isText, 'operationId')
    const amount = amountMicroUsd === undefined ? undefined : checked(amountMicroUsd, isAmount, 'amountMicroUsd')
    const validOperator = checked(operator, isText, 'operator')
    return this.commit(ledgerOrUndefined(ledger), tx => resolveUnknown(tx, id, amount, validOperator))
  }

  /**
   * 運用担当者が、受け取りの確認が届いていない監査記録を、時刻を待たずにすべて送り直す。
   * 記録の ID と内容は、最初に送ったものと同じである。送信に失敗したときは、指示をやり直せるように例外を投げる。
   */
  async resendAudit(): Promise<{ resent: number }> {
    const { count, delivered } = await this.resend(true)
    if (!delivered) throw new Error('audit events could not be sent')
    return { resent: count }
  }

  async alarm(): Promise<void> {
    // 発火したアラームは、もう設定されていない。
    this.alarmAt = null
    await this.reconcile()
  }

  /**
   * 台帳の処理を 1 つのトランザクションで実行し、そこで保存された監査記録を Queue に送る。
   * 処理が例外を投げると、状態の変更も、監査記録も、連番も、すべて元に戻る。
   */
  private async commit<T>(ledger: LedgerName | undefined, work: (tx: LedgerTx) => T): Promise<T> {
    const now = this.clock()
    const recorded: UnsealedAuditEvent[] = []
    const result = this.ctx.storage.transactionSync(() => {
      const source = objectNameOf(this.bind(ledger))
      const audit: LedgerTx['audit'] = (event, fields) => {
        recorded.push(appendAudit(this.sql, source, now, event, fields))
      }
      const value = work({ sql: this.sql, now, limits: this.limits, audit })
      this.source = source
      return value
    })
    // あいだに await を挟まずにアラームを設定する。状態の変更と同じ書き込みにまとまる。
    const alarm = this.keepAlarm()
    for (const record of recorded) {
      console.log(JSON.stringify({ event: record.event, source: record.source, seq: record.seq, event_id: record.event_id, operation_id: record.operation_id }))
    }
    if (recorded.length > 0) this.ctx.waitUntil(this.deliver(recorded))
    await alarm
    return result
  }

  /**
   * この Durable Object が受け持つ台帳の名前を返す。初めて呼ばれたときに、名前を保存する。
   * 名前は、Durable Object の名前（`ledger-A` など）か、リクエストの `ledger` から決まる。
   * 実行環境によっては、Durable Object の中から自分の名前（`ctx.id.name`）を読めない。そのときも動くように、呼び出し側が名前を渡す。
   * 保存した名前と違う台帳のリクエストは、例外を投げて断る。ほかの台帳の予算に書かせないためである。
   */
  private bind(requested: LedgerName | undefined): LedgerName {
    const stored = this.sql.exec<{ name: LedgerName }>('SELECT name FROM ledger WHERE id = 1').toArray()[0]?.name
    const named = ledgerOfObjectName(this.ctx.id.name)
    const name = stored ?? named ?? requested
    if (name === undefined) throw new Error('ledger is not known')
    if ((requested ?? name) !== name || (named ?? name) !== name) throw new Error('ledger does not match this object')
    if (stored === undefined) this.sql.exec('INSERT INTO ledger (id, name) VALUES (1, ?)', name)
    return name
  }

  /** 確認が届いていない監査記録を取り出して送る。`all` が false のときは、送り直す時刻になった記録だけを送る。 */
  private async resend(all: boolean): Promise<{ count: number; delivered: boolean }> {
    const now = this.clock()
    const records = this.ctx.storage.transactionSync(() => takeAuditForResend(this.sql, now, all))
    const alarm = this.keepAlarm()
    const delivered = records.length === 0 || await this.deliver(records)
    await alarm
    return { count: records.length, delivered }
  }

  /**
   * 監査記録に `hash` を付けて、監査用の Queue に送る。メッセージ 1 件が、記録 1 件である。
   * 送れなかったときは false を返す。記録は台帳に残っているので、あとで送り直される。
   */
  private async deliver(records: UnsealedAuditEvent[]): Promise<boolean> {
    try {
      const events = await Promise.all(records.map(record => sealAuditEvent(record)))
      for (let from = 0; from < events.length; from += SEND_BATCH_SIZE) {
        await this.env.AUDIT_QUEUE.sendBatch(events.slice(from, from + SEND_BATCH_SIZE).map(body => ({ body })))
      }
      return true
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit.send_failed', source: this.source, count: records.length, message: String(error) }))
      return false
    }
  }

  /**
   * 次に点検する時刻にアラームを合わせる。終わっていない質問と、確認が届いていない監査記録がある間は、アラームが残る。
   * 期限は、その時刻までを期限内として扱う。期限の 1 ミリ秒あとに起こす。
   */
  private keepAlarm(): Promise<void> {
    const deadline = nextDeadline(this.sql, this.limits)
    const resendAt = nextAuditResendAt(this.sql)
    const times = [deadline === null ? null : deadline + 1, resendAt].filter(time => time !== null)
    const next = times.length === 0 ? null : Math.min(...times)
    if (next === this.alarmAt) return Promise.resolve()
    this.alarmAt = next
    const stored = next === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(next)
    return stored.catch((error: unknown) => {
      this.alarmAt = undefined
      throw error
    })
  }
}

/** 予約を断った結果のうち、ログに残す項目。 */
function refusalOf(response: Exclude<ReserveResponse, { outcome: 'reserved' }>): Record<string, unknown> {
  switch (response.outcome) {
    case 'duplicate':
      return { outcome: response.outcome, operation_id: response.operationId, state: response.state, same_input: response.sameInput }
    case 'limited':
      return { outcome: response.outcome, limit: response.limit, retry_after_seconds: response.retryAfterSeconds }
    case 'stopped':
      return { outcome: response.outcome, reason: response.reason }
  }
}

/** 省略できる台帳の名前を確かめる。 */
function ledgerOrUndefined(ledger: LedgerName | undefined): LedgerName | undefined {
  return ledger === undefined ? undefined : checked(ledger, isLedgerName, 'ledger')
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText)
}
