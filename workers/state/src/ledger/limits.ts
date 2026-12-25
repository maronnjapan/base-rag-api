import type { LimitName } from '../../../shared/contracts.ts'
import { secondsUntilNextUtcDay, secondsUntilNextUtcMonth, utcDay, utcMonth } from '../time.ts'
import type { LedgerTx } from './context.ts'

/** その月（UTC）の予算に対して確定した金額と、確定していない予約の金額。 */
export function monthUsage(sql: SqlStorage, month: string): { settledMicroUsd: number; heldMicroUsd: number } {
  const settled = sql.exec<{ amount: number }>('SELECT COALESCE(SUM(settled_microusd), 0) AS amount FROM months WHERE month = ?', month).one()
  const held = sql.exec<{ amount: number }>(
    `SELECT COALESCE(SUM(reserved_microusd), 0) AS amount FROM operations WHERE state IN ('reserved', 'running', 'unknown') AND month = ?`,
    month,
  ).one()
  return { settledMicroUsd: settled.amount, heldMicroUsd: held.amount }
}

/** その日（UTC）に台帳が受け付けた件数。 */
export function acceptedOn(sql: SqlStorage, day: string): number {
  return sql.exec<{ accepted: number }>('SELECT COALESCE(SUM(accepted), 0) AS accepted FROM ledger_days WHERE day = ?', day).one().accepted
}

/**
 * 新しい予約が当たる上限を返す。どの上限にも当たらなければ `null` を返す。
 *
 * 確かめる順は、月の予算、台帳の 1 日の件数、利用者の 1 日の件数、台帳の同時実行、利用者の同時実行である。
 * 予算と件数は、期間が変わる時刻を再開の時刻として返す。同時実行は、いつ空くかが分からないので `null` を返す。
 */
export function findLimit(tx: LedgerTx, actorRef: string, amountMicroUsd: number): { limit: LimitName; retryAfterSeconds: number | null } | null {
  const { sql, now, limits } = tx
  const { settledMicroUsd, heldMicroUsd } = monthUsage(sql, utcMonth(now))
  if (limits.ledgerMonthlyMicroUsd - settledMicroUsd - heldMicroUsd < amountMicroUsd) {
    return { limit: 'ledger_monthly_budget', retryAfterSeconds: secondsUntilNextUtcMonth(now) }
  }

  const day = utcDay(now)
  if (acceptedOn(sql, day) >= limits.ledgerDailyCount) {
    return { limit: 'ledger_daily_count', retryAfterSeconds: secondsUntilNextUtcDay(now) }
  }
  const actor = sql.exec<{ accepted: number }>(
    'SELECT COALESCE(SUM(accepted), 0) AS accepted FROM actor_days WHERE day = ? AND actor_ref = ?',
    day, actorRef,
  ).one()
  if (actor.accepted >= limits.actorDailyCount) {
    return { limit: 'actor_daily_count', retryAfterSeconds: secondsUntilNextUtcDay(now) }
  }

  // 同時に実行している件数には、予約しただけの質問（reserved）と、開始した質問（running）を数える。
  const active = sql.exec<{ ledger: number; actor: number }>(
    `SELECT COUNT(*) AS ledger, COALESCE(SUM(actor_ref = ?), 0) AS actor FROM operations WHERE state IN ('reserved', 'running')`,
    actorRef,
  ).one()
  if (active.ledger >= limits.ledgerConcurrency) return { limit: 'ledger_concurrency', retryAfterSeconds: null }
  if (active.actor >= limits.actorConcurrency) return { limit: 'actor_concurrency', retryAfterSeconds: null }
  return null
}
