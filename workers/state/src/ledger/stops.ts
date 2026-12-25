import type { LedgerStatus, StopScope } from '../../../shared/contracts.ts'
import type { LedgerTx } from './context.ts'

/**
 * 運用担当者が記録する停止。`intake` は新しい予約を止め、`model:<名前>` はそのモデルの呼び出しを止める。
 * 止めている間も、開始した質問の精算は続く。
 */

export function hasStop(sql: SqlStorage, scope: StopScope): boolean {
  return sql.exec('SELECT 1 FROM stops WHERE scope = ?', scope).toArray().length > 0
}

export function listStops(sql: SqlStorage): LedgerStatus['stops'] {
  return sql.exec<LedgerStatus['stops'][number]>('SELECT scope, reason, operator, since FROM stops ORDER BY since, scope').toArray()
}

/**
 * 停止を記録する。記録したら true を返す。
 * 同じ対象がすでに止まっているときは、何も変えない。Queue が同じ指示を 2 回届けても、監査記録は 1 件だけ残る。
 */
export function setStop(tx: LedgerTx, scope: StopScope, reason: string, operator: string): boolean {
  const added = tx.sql.exec(
    'INSERT INTO stops (scope, reason, operator, since) VALUES (?, ?, ?, ?) ON CONFLICT (scope) DO NOTHING RETURNING scope',
    scope, reason, operator, tx.now,
  ).toArray().length > 0
  if (added) tx.audit('admin.stop_set', { operator, reason, model: modelOf(scope) })
  return added
}

/** 停止を解除する。解除したら true を返す。止まっていない対象には、何もしない。 */
export function clearStop(tx: LedgerTx, scope: StopScope, operator: string): boolean {
  const removed = tx.sql.exec('DELETE FROM stops WHERE scope = ? RETURNING scope', scope).toArray().length > 0
  if (removed) tx.audit('admin.stop_cleared', { operator, model: modelOf(scope) })
  return removed
}

/** 監査記録には、停止の対象を書く項目がない。モデルの停止は `model` にモデルの名前を書き、受付の停止は `model` を省く。 */
function modelOf(scope: StopScope): string | undefined {
  return scope.startsWith('model:') ? scope.slice('model:'.length) : undefined
}
