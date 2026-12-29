import { LEDGERS, type LedgerName, type ReserveRequest, type SettleOutcome, type SettleRequest, type Stage, type StopScope } from '../../shared/contracts.ts'

/**
 * ほかの Worker と運用の指示から届いた値の検査。
 *
 * TypeScript の型は実行時には確かめられないので、台帳に書く前にここで確かめる。
 * エラーのメッセージには、項目の名前だけを書く。届いた値が利用者を表すことがあるためである。
 */

/** 台帳に保存する文字列の長さの上限。監査記録 1 件の大きさを抑える。 */
const MAX_TEXT_LENGTH = 256

const STAGES: Record<Stage, true> = { route: true, embed: true, search: true, rerank: true, assess: true, generate: true }
const SETTLE_OUTCOMES: Record<SettleOutcome, true> = { completed: true, insufficient: true, failed: true, aborted: true }

/** 空でない、長さが上限までの文字列。 */
export function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT_LENGTH
}

/** 0 以上の整数で表した金額（マイクロ USD）。 */
export function isAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isLedgerName(value: unknown): value is LedgerName {
  return (LEDGERS as readonly unknown[]).includes(value)
}

export function isStage(value: unknown): value is Stage {
  return typeof value === 'string' && Object.hasOwn(STAGES, value)
}

export function isSettleOutcome(value: unknown): value is SettleOutcome {
  return typeof value === 'string' && Object.hasOwn(SETTLE_OUTCOMES, value)
}

/** `intake` か、`model:` にモデルの名前を続けた文字列。 */
export function isStopScope(value: unknown): value is StopScope {
  return isText(value) && (value === 'intake' || (value.startsWith('model:') && value.length > 'model:'.length))
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 条件に合う値をそのまま返す。合わなければ、項目の名前を書いた TypeError を投げる。 */
export function checked<T>(value: unknown, check: (value: unknown) => value is T, name: string): T {
  if (!check(value)) throw new TypeError(`${name} is not valid`)
  return value
}

export function checkedReserveRequest(request: unknown): ReserveRequest {
  const fields = checked(request, isRecord, 'request')
  const amountMicroUsd = checked(fields.amountMicroUsd, isAmount, 'amountMicroUsd')
  // 0 の予約は、費用のかかる処理を止める役に立たない。
  if (amountMicroUsd === 0) throw new TypeError('amountMicroUsd is not valid')
  return {
    ledger: checked(fields.ledger, isLedgerName, 'ledger'),
    operationKey: checked(fields.operationKey, isText, 'operationKey'),
    inputHash: checked(fields.inputHash, isText, 'inputHash'),
    actorRef: checked(fields.actorRef, isText, 'actorRef'),
    requestId: checked(fields.requestId, isText, 'requestId'),
    amountMicroUsd,
    priceVersion: checked(fields.priceVersion, isText, 'priceVersion'),
  }
}

export function checkedSettleRequest(request: unknown): SettleRequest {
  const fields = checked(request, isRecord, 'request')
  return {
    operationId: checked(fields.operationId, isText, 'operationId'),
    amountMicroUsd: checked(fields.amountMicroUsd, isAmount, 'amountMicroUsd'),
    outcome: checked(fields.outcome, isSettleOutcome, 'outcome'),
    reason: fields.reason === undefined ? undefined : checked(fields.reason, isText, 'reason'),
  }
}
