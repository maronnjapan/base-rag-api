import type { LedgerName, LedgerStatus } from '../../../shared/contracts.ts'
import { utcDay, utcMonth } from '../time.ts'
import type { LedgerTx } from './context.ts'
import { acceptedOn, monthUsage } from './limits.ts'
import { pendingAudit } from './outbox.ts'
import { listStops } from './stops.ts'

/**
 * 台帳のいまの状態。Monitor Worker が、予算の残りと監査記録の滞留を見るのに使う。
 * 金額は、いまの月（UTC）の予算に対する値である。件数は、月をまたいだ質問も数える。
 */
export function readStatus(tx: Pick<LedgerTx, 'sql' | 'now' | 'limits'>, ledger: LedgerName): LedgerStatus {
  const { sql, now, limits } = tx
  const month = utcMonth(now)
  const counts = sql.exec<{ running: number; unknown: number }>(
    `SELECT COALESCE(SUM(state = 'running'), 0) AS running, COALESCE(SUM(state = 'unknown'), 0) AS unknown
      FROM operations WHERE state IN ('running', 'unknown')`,
  ).one()
  const audit = pendingAudit(sql)
  return {
    ledger,
    month,
    monthlyBudgetMicroUsd: limits.ledgerMonthlyMicroUsd,
    ...monthUsage(sql, month),
    acceptedToday: acceptedOn(sql, utcDay(now)),
    running: counts.running,
    unknown: counts.unknown,
    auditPending: audit.count,
    auditOldestPendingMs: audit.oldestCreatedAt === null ? null : now - audit.oldestCreatedAt,
    stops: listStops(sql),
  }
}
