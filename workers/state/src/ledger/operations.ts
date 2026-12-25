import { newOperationId } from '../../../shared/audit.ts'
import type { OperationState, OperationView, ReserveRequest, ReserveResponse, SettleRequest, Stage } from '../../../shared/contracts.ts'
import { utcDay, utcMonth } from '../time.ts'
import type { AuditFields, LedgerTx } from './context.ts'
import { findLimit } from './limits.ts'
import { pendingAudit } from './outbox.ts'
import { hasStop } from './stops.ts'

/**
 * 質問 1 件の予約と、その状態の変化。
 *
 * 状態は reserved → running → settled と進む。開始しなかった予約は cancelled、費用が分からない質問は unknown になる。
 * 行を書き換える SQL は、操作 ID といまの状態の両方を条件にする。同じ依頼が 2 回届いても、状態は 1 回しか変わらない。
 * 期限は、その時刻までを期限内として扱う。
 */

export type OperationRow = {
  operation_id: string
  actor_ref: string
  request_id: string
  price_version: string
  state: OperationState
  reserved_microusd: number
  charged_microusd: number | null
  month: string
  stage: Stage | null
  start_by: number
  run_until: number | null
}

export const OPERATION_COLUMNS = 'operation_id, actor_ref, request_id, price_version, state, reserved_microusd, charged_microusd, month, stage, start_by, run_until'

export function reserve(tx: LedgerTx, request: ReserveRequest): ReserveResponse {
  const { sql, now, limits } = tx
  if (hasStop(sql, 'intake')) return { outcome: 'stopped', reason: 'intake_stopped' }
  // 監査記録が Audit Worker に届かないまま、費用のかかる処理を増やさない。
  const { oldestCreatedAt } = pendingAudit(sql)
  if (oldestCreatedAt !== null && now - oldestCreatedAt > limits.auditBacklogStopsAfterMs) return { outcome: 'stopped', reason: 'audit_backlog' }

  const existing = sql.exec<{ operation_id: string; state: OperationState; input_hash: string }>(
    'SELECT operation_id, state, input_hash FROM operations WHERE operation_key = ?',
    request.operationKey,
  ).toArray()[0]
  if (existing) {
    return { outcome: 'duplicate', operationId: existing.operation_id, state: existing.state, sameInput: existing.input_hash === request.inputHash }
  }

  const limit = findLimit(tx, request.actorRef, request.amountMicroUsd)
  if (limit) return { outcome: 'limited', ...limit }

  const operationId = newOperationId()
  const startBy = now + limits.startWithinMs
  const day = utcDay(now)
  sql.exec(
    `INSERT INTO operations (operation_id, operation_key, input_hash, actor_ref, request_id, price_version, state, reserved_microusd, month, reserved_at, start_by)
      VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?)`,
    operationId, request.operationKey, request.inputHash, request.actorRef, request.requestId, request.priceVersion,
    request.amountMicroUsd, utcMonth(now), now, startBy,
  )
  // 受け付けた件数は、あとで予約が取り消されても減らさない。
  sql.exec('INSERT INTO ledger_days (day, accepted) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET accepted = accepted + 1', day)
  sql.exec(
    'INSERT INTO actor_days (day, actor_ref, accepted) VALUES (?, ?, 1) ON CONFLICT (day, actor_ref) DO UPDATE SET accepted = accepted + 1',
    day, request.actorRef,
  )
  tx.audit('quota.reserved', {
    request_id: request.requestId,
    operation_id: operationId,
    actor_ref: request.actorRef,
    amount_microusd: request.amountMicroUsd,
    price_version: request.priceVersion,
  })
  return { outcome: 'reserved', operationId, startBy }
}

export function start(tx: LedgerTx, operationId: string): { started: boolean; state: OperationState } {
  const row = requireOperation(tx.sql, operationId)
  if (row.state !== 'reserved') return { started: false, state: row.state }
  if (tx.now > row.start_by) return { started: false, state: cancelReserved(tx, row, 'start_deadline_passed').state }
  tx.sql.exec(
    `UPDATE operations SET state = 'running', run_until = ? WHERE operation_id = ? AND state = 'reserved'`,
    tx.now + tx.limits.runWithinMs, operationId,
  )
  tx.audit('quota.started', identityOf(row))
  return { started: true, state: 'running' }
}

/**
 * 費用が発生する呼び出しの前に、続けてよいかを答える。続けてよいときだけ、段階と回数を記録する。
 * 呼び出しのたびに届くので、監査記録は残さない。
 */
export function checkpoint(tx: LedgerTx, operationId: string, stage: Stage, model: string | null): { proceed: boolean; reason: string | null } {
  const row = findOperation(tx.sql, operationId)
  if (!row) return { proceed: false, reason: 'operation_not_found' }
  if (row.state !== 'running' || row.run_until === null) return { proceed: false, reason: 'not_running' }
  if (tx.now > row.run_until) return { proceed: false, reason: 'run_deadline_passed' }
  if (model !== null && hasStop(tx.sql, `model:${model}`)) return { proceed: false, reason: 'model_stopped' }
  tx.sql.exec(`UPDATE operations SET stage = ?, attempts = attempts + 1 WHERE operation_id = ? AND state = 'running'`, stage, operationId)
  return { proceed: true, reason: null }
}

/** 実際の金額で精算する。開始していない質問と、精算が済んだ質問には何もせず、いまの状態を返す。 */
export function settle(tx: LedgerTx, request: SettleRequest): OperationView {
  const row = requireOperation(tx.sql, request.operationId)
  if (row.state !== 'running' && row.state !== 'unknown') return viewOf(row)
  // 予約を超えた金額も、そのまま記録する。理由が渡されていなければ、超えたことを記録の理由に残す。
  const reason = request.reason ?? (request.amountMicroUsd > row.reserved_microusd ? 'over_reservation' : undefined)
  return settleOperation(tx, row, request.amountMicroUsd, { outcome: request.outcome, reason })
}

export function markUnknown(tx: LedgerTx, operationId: string, reason: string): OperationView {
  const row = requireOperation(tx.sql, operationId)
  return row.state === 'running' ? markRunningUnknown(tx, row, reason) : viewOf(row)
}

export function cancel(tx: LedgerTx, operationId: string, reason: string): OperationView {
  const row = requireOperation(tx.sql, operationId)
  return row.state === 'reserved' ? cancelReserved(tx, row, reason) : viewOf(row)
}

/**
 * 費用が不明の質問を、運用担当者が確かめた金額で精算する。金額を省くと、予約した金額の全額で精算する。
 * 台帳にない操作 ID には `null` を返す。費用が不明でない質問には何もせず、いまの状態を返す。
 */
export function resolveUnknown(tx: LedgerTx, operationId: string, amountMicroUsd: number | undefined, operator: string): OperationView | null {
  const row = findOperation(tx.sql, operationId)
  if (!row) return null
  if (row.state !== 'unknown') return viewOf(row)
  if (amountMicroUsd === undefined) return settleOperation(tx, row, row.reserved_microusd, { reason: 'unresolved_charged_max', operator })
  const reason = amountMicroUsd > row.reserved_microusd ? 'over_reservation' : 'operator_resolved'
  return settleOperation(tx, row, amountMicroUsd, { reason, operator })
}

/** reserved の予約を取り消す。確保していた金額と、同時実行の枠が空く。 */
export function cancelReserved(tx: LedgerTx, row: OperationRow, reason: string): OperationView {
  tx.sql.exec(`UPDATE operations SET state = 'cancelled' WHERE operation_id = ? AND state = 'reserved'`, row.operation_id)
  tx.audit('quota.cancelled', { ...identityOf(row), reason })
  return viewOf({ ...row, state: 'cancelled' })
}

/** running の質問を、費用が不明の状態にする。同時実行の枠は空くが、予約した金額は確保されたまま残る。 */
export function markRunningUnknown(tx: LedgerTx, row: OperationRow, reason: string): OperationView {
  tx.sql.exec(`UPDATE operations SET state = 'unknown', unknown_at = ? WHERE operation_id = ? AND state = 'running'`, tx.now, row.operation_id)
  tx.audit('quota.unknown', { ...identityOf(row), stage: row.stage ?? undefined, reason })
  return viewOf({ ...row, state: 'unknown' })
}

/** running か unknown の質問の金額を確定する。金額は、予約した月（UTC）の合計に足される。 */
export function settleOperation(tx: LedgerTx, row: OperationRow, amountMicroUsd: number, fields: Pick<AuditFields, 'outcome' | 'reason' | 'operator'>): OperationView {
  tx.sql.exec(
    `UPDATE operations SET state = 'settled', charged_microusd = ? WHERE operation_id = ? AND state IN ('running', 'unknown')`,
    amountMicroUsd, row.operation_id,
  )
  tx.sql.exec(
    'INSERT INTO months (month, settled_microusd) VALUES (?, ?) ON CONFLICT (month) DO UPDATE SET settled_microusd = settled_microusd + excluded.settled_microusd',
    row.month, amountMicroUsd,
  )
  tx.audit('quota.settled', {
    ...identityOf(row),
    stage: row.stage ?? undefined,
    amount_microusd: amountMicroUsd,
    price_version: row.price_version,
    ...fields,
  })
  return viewOf({ ...row, state: 'settled', charged_microusd: amountMicroUsd })
}

function findOperation(sql: SqlStorage, operationId: string): OperationRow | undefined {
  return sql.exec<OperationRow>(`SELECT ${OPERATION_COLUMNS} FROM operations WHERE operation_id = ?`, operationId).toArray()[0]
}

function requireOperation(sql: SqlStorage, operationId: string): OperationRow {
  const row = findOperation(sql, operationId)
  if (!row) throw new Error('operation not found')
  return row
}

/** 質問の記録をたどるための項目。どの監査記録にも書く。 */
function identityOf(row: OperationRow): Pick<AuditFields, 'request_id' | 'operation_id' | 'actor_ref'> {
  return { request_id: row.request_id, operation_id: row.operation_id, actor_ref: row.actor_ref }
}

function viewOf(row: OperationRow): OperationView {
  return {
    operationId: row.operation_id,
    state: row.state,
    reservedMicroUsd: row.reserved_microusd,
    chargedMicroUsd: row.charged_microusd,
    stage: row.stage,
  }
}
