import { utcDay } from '../time.ts'
import type { LedgerTx, QuotaLimits } from './context.ts'
import { cancelReserved, markRunningUnknown, OPERATION_COLUMNS, settleOperation, type OperationRow } from './operations.ts'

/** 定期の点検で状態が変わった件数。 */
export interface SweepResult {
  /** 開始の期限を過ぎて、取り消された予約。 */
  cancelled: number
  /** 実行の期限を過ぎて、費用が不明になった質問。 */
  unknown: number
  /** 費用が不明のまま期限を過ぎて、予約した金額の全額で精算された質問。 */
  settled: number
  /** 再送の判定に使う記録を残す時間を過ぎて、消された行。 */
  forgotten: number
}

/**
 * 期限を過ぎた質問を、次の状態へ進める。アラームと Cron の両方から呼ばれる。
 *
 * API Worker が開始や終了を記録できなかった質問は、ここで片付く。
 * 再送の判定に使う行を消すのは、cancelled と settled の質問だけである。金額が決まっていない質問の行は、決まるまで残る。
 */
export function sweep(tx: LedgerTx): SweepResult {
  const { sql, now, limits } = tx
  const expired = selectOperations(sql, `state = 'reserved' AND start_by < ?`, now)
  for (const row of expired) cancelReserved(tx, row, 'start_deadline_passed')

  const overdue = selectOperations(sql, `state = 'running' AND run_until < ?`, now)
  for (const row of overdue) markRunningUnknown(tx, row, 'run_deadline_passed')

  // いま unknown にした質問は、unknown_at がいまの時刻なので、ここには入らない。
  const unresolved = selectOperations(sql, `state = 'unknown' AND unknown_at < ?`, now - limits.unknownSettlesAfterMs)
  for (const row of unresolved) settleOperation(tx, row, row.reserved_microusd, { reason: 'unresolved_charged_max' })

  const forgotten = sql.exec(
    `DELETE FROM operations WHERE state IN ('cancelled', 'settled') AND reserved_at < ? RETURNING operation_id`,
    now - limits.idempotencyRetentionMs,
  ).toArray().length

  // 件数を数えるのは、その日のうちだけである。前の日までの行は使わない。
  const today = utcDay(now)
  sql.exec('DELETE FROM ledger_days WHERE day < ?', today)
  sql.exec('DELETE FROM actor_days WHERE day < ?', today)

  return { cancelled: expired.length, unknown: overdue.length, settled: unresolved.length, forgotten }
}

/** 質問の期限のうち、いちばん早い時刻。期限を待っている質問がなければ `null`。 */
export function nextDeadline(sql: SqlStorage, limits: QuotaLimits): number | null {
  return sql.exec<{ at: number | null }>(
    `SELECT MIN(at) AS at FROM (
      SELECT MIN(start_by) AS at FROM operations WHERE state = 'reserved'
      UNION ALL SELECT MIN(run_until) FROM operations WHERE state = 'running'
      UNION ALL SELECT MIN(unknown_at) + ? FROM operations WHERE state = 'unknown'
      UNION ALL SELECT MIN(reserved_at) + ? FROM operations WHERE state IN ('cancelled', 'settled')
    )`,
    limits.unknownSettlesAfterMs, limits.idempotencyRetentionMs,
  ).one().at
}

function selectOperations(sql: SqlStorage, condition: string, bound: number): OperationRow[] {
  return sql.exec<OperationRow>(`SELECT ${OPERATION_COLUMNS} FROM operations WHERE ${condition}`, bound).toArray()
}
