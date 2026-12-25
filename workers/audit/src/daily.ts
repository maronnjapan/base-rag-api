import { LEDGERS } from '../../shared/contracts.ts'

/** D1 に行を残す日数。R2 のオブジェクトは 365 日残り、バケットの設定で消される。 */
export const RETENTION_DAYS = 30

/**
 * この時間より新しい記録は、連番の確認に含めない。
 * Queue の中にある記録と、再試行を待っている記録を、欠落と数えないためである。再試行は 60 秒おきに 3 回である。
 */
export const SETTLE_MS = 10 * 60 * 1000

/** 1 回の DELETE で消す行数と、1 回の定期処理でくり返す回数。1 つの文が長く走り続けないように分ける。 */
const DELETE_CHUNK = 2000
const MAX_DELETE_ROUNDS = 200

const DAY_MS = 24 * 60 * 60 * 1000

export interface SequenceCheck {
  source: string
  minSeq: number | null
  maxSeq: number | null
  count: number
  /** 最小から最大までのうち、D1 にない連番の数。 */
  gaps: number
  ok: boolean
}

/** 行を消す表ごとの、消した行数。 */
export interface Purged {
  audit_events: number
  dead_letters: number
  audit_checks: number
  monitor_probes: number
}

/**
 * 期限を過ぎた行を消し、表ごとに消した行数を返す。
 *
 * 監査記録（`audit_events`）と、保存できなかったメッセージ（`dead_letters`）に加えて、連番の確認の結果（`audit_checks`）と、
 * Monitor Worker の定期試験の結果（`monitor_probes`）も消す。どれも 30 日より前の行は、通知の判定に使われない。
 * `monitor_alerts` は、異常 1 つが 1 行で増え続けないので消さない。
 */
export async function purgeExpired(db: D1Database, now: Date): Promise<Purged> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS).toISOString()
  const purge = (table: keyof Purged, column: string) =>
    deleteInChunks(db, `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column} < ?1 LIMIT ?2)`, cutoff)
  return {
    audit_events: await purge('audit_events', 'ts'),
    dead_letters: await purge('dead_letters', 'received_at'),
    audit_checks: await purge('audit_checks', 'checked_at'),
    monitor_probes: await purge('monitor_probes', 'ts'),
  }
}

async function deleteInChunks(db: D1Database, sql: string, cutoff: string): Promise<number> {
  const statement = db.prepare(sql).bind(cutoff, DELETE_CHUNK)
  let deleted = 0
  // 上限まで消しても残った行は、次の日の定期処理で消される。
  for (let round = 0; round < MAX_DELETE_ROUNDS; round++) {
    const { meta } = await statement.run()
    deleted += meta.changes
    if (meta.changes < DELETE_CHUNK) break
  }
  return deleted
}

/**
 * 台帳ごとに、D1 にある連番が最小から最大まで続いているかを確かめ、結果を `audit_checks` に 1 行ずつ書く。
 *
 * 連番が飛んでいるか、同じ連番の記録が 2 つ以上あるときは `ok` を 0 にする。Monitor Worker が、この行を見て当番に知らせる。
 */
export async function checkSequences(db: D1Database, now: Date): Promise<SequenceCheck[]> {
  const checkedAt = now.toISOString()
  const settledBefore = new Date(now.getTime() - SETTLE_MS).toISOString()
  const checks: SequenceCheck[] = []
  for (const ledger of LEDGERS) {
    const source = `ledger-${ledger}`
    const row = await db
      .prepare('SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq, COUNT(*) AS count, COUNT(DISTINCT seq) AS distinct_count FROM audit_events WHERE source = ?1 AND ts <= ?2')
      .bind(source, settledBefore)
      .first<{ min_seq: number | null; max_seq: number | null; count: number; distinct_count: number }>()
    const minSeq = row?.min_seq ?? null
    const maxSeq = row?.max_seq ?? null
    const count = row?.count ?? 0
    const distinct = row?.distinct_count ?? 0
    const gaps = minSeq === null || maxSeq === null ? 0 : maxSeq - minSeq + 1 - distinct
    const check: SequenceCheck = { source, minSeq, maxSeq, count, gaps, ok: gaps === 0 && count === distinct }
    await db
      .prepare('INSERT OR REPLACE INTO audit_checks (checked_at, source, min_seq, max_seq, count, gaps, ok) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
      .bind(checkedAt, source, minSeq, maxSeq, count, gaps, check.ok ? 1 : 0)
      .run()
    checks.push(check)
  }
  return checks
}

/** 毎日の定期処理。行を消せなかった日も、連番は確かめる。 */
export async function runDaily(db: D1Database, now: Date): Promise<void> {
  let failure: unknown
  try {
    const purged = await purgeExpired(db, now)
    console.log(JSON.stringify({ event: 'audit.purged', ...purged }))
  } catch (error) {
    failure = error
    logFailure('purge', error)
  }
  try {
    for (const check of await checkSequences(db, now)) {
      const line = JSON.stringify({ event: 'audit.sequence_checked', source: check.source, min_seq: check.minSeq, max_seq: check.maxSeq, count: check.count, gaps: check.gaps, ok: check.ok })
      if (check.ok) console.log(line)
      else console.error(line)
    }
  } catch (error) {
    failure ??= error
    logFailure('sequence_check', error)
  }
  // 失敗は、呼び出しの結果にも残す。
  if (failure !== undefined) throw failure
}

function logFailure(step: 'purge' | 'sequence_check', error: unknown): void {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  console.error(JSON.stringify({ event: 'audit.daily_failed', step, error: text.slice(0, 300) }))
}
