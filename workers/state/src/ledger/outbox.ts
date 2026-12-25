import { newEventId } from '../../../shared/audit.ts'
import type { AuditEvent, AuditEventName } from '../../../shared/contracts.ts'
import type { AuditFields } from './context.ts'

/**
 * 監査記録を、受け取りの確認が届くまで台帳に残す。
 *
 * 記録は、状態の変更と同じトランザクションで `audit_outbox` に保存される。
 * Queue への送信が終わっても、行は消さない。Audit Worker が D1 と R2 に保存したと知らせた行だけを、確認済みにする。
 */

/**
 * `hash` を付ける前の監査記録。
 *
 * `hash` を計算する関数は非同期なので、同期のトランザクションの中では呼べない。
 * `hash` は記録の内容だけで決まる。内容を保存しておき、送るときに計算しても、同じ記録からは同じ値になる。
 */
export type UnsealedAuditEvent = Omit<AuditEvent, 'hash'>

/** 記録を保存してから、最初に送り直すまでの時間。Audit Worker が Queue の再試行を待つ 60 秒に合わせる。 */
const FIRST_RESEND_AFTER_MS = 60_000

/** 送り直す間隔の上限。確認が届かない間は、記録が古くなるほど間隔を空け、Queue にたまる重複を抑える。 */
const MAX_RESEND_INTERVAL_MS = 15 * 60_000

/** 監査記録に次の連番を付けて保存し、送信する記録を返す。 */
export function appendAudit(sql: SqlStorage, source: string, now: number, event: AuditEventName, fields: AuditFields): UnsealedAuditEvent {
  // 連番の更新も同じトランザクションに入る。トランザクションが取り消されると連番も戻るので、欠番ができない。
  const { seq } = sql.exec<{ seq: number }>('UPDATE ledger SET audit_seq = audit_seq + 1 WHERE id = 1 RETURNING audit_seq AS seq').one()
  const record: UnsealedAuditEvent = { event_id: newEventId(), ts: new Date(now).toISOString(), source, seq, event, ...fields }
  const payload = JSON.stringify(record)
  sql.exec(
    'INSERT INTO audit_outbox (seq, event_id, payload, created_at, resend_at) VALUES (?, ?, ?, ?, ?)',
    seq, record.event_id, payload, now, now + FIRST_RESEND_AFTER_MS,
  )
  // 保存した文字列から作り直す。最初に送る記録と、送り直す記録が同じ内容になる。
  return JSON.parse(payload) as UnsealedAuditEvent
}

/** 受け取りの確認を記録し、確認済みに変わった件数を返す。確認済みの記録と、台帳にない ID は数えない。 */
export function acknowledgeAudit(sql: SqlStorage, now: number, eventIds: readonly string[]): number {
  let acknowledged = 0
  for (const eventId of new Set(eventIds)) {
    acknowledged += sql.exec('UPDATE audit_outbox SET acked_at = ? WHERE event_id = ? AND acked_at IS NULL RETURNING seq', now, eventId).toArray().length
  }
  return acknowledged
}

/**
 * 確認が届いていない記録のうち、送り直す時刻になったものを連番の順に返す。`all` が true のときは、時刻を待たずにすべて返す。
 * 返した記録は、次に送り直す時刻が先へ進む。
 */
export function takeAuditForResend(sql: SqlStorage, now: number, all: boolean): UnsealedAuditEvent[] {
  const rows = sql.exec<{ seq: number; payload: string }>(
    `UPDATE audit_outbox SET resend_at = ?1 + MIN(MAX(?1 - created_at, ?2), ?3)
      WHERE acked_at IS NULL AND (?4 OR resend_at <= ?1)
      RETURNING seq, payload`,
    now, FIRST_RESEND_AFTER_MS, MAX_RESEND_INTERVAL_MS, all ? 1 : 0,
  ).toArray()
  return rows.sort((a, b) => a.seq - b.seq).map(row => JSON.parse(row.payload) as UnsealedAuditEvent)
}

/** 確認済みの記録を消す。 */
export function pruneAcknowledgedAudit(sql: SqlStorage): void {
  sql.exec('DELETE FROM audit_outbox WHERE acked_at IS NOT NULL')
}

/** 確認が届いていない記録の件数と、いちばん古い記録を保存した時刻。 */
export function pendingAudit(sql: SqlStorage): { count: number; oldestCreatedAt: number | null } {
  return sql.exec<{ count: number; oldestCreatedAt: number | null }>(
    'SELECT COUNT(*) AS count, MIN(created_at) AS oldestCreatedAt FROM audit_outbox WHERE acked_at IS NULL',
  ).one()
}

/** 確認が届いていない記録を、次に送り直す時刻。記録がなければ `null`。 */
export function nextAuditResendAt(sql: SqlStorage): number | null {
  return sql.exec<{ at: number | null }>('SELECT MIN(resend_at) AS at FROM audit_outbox WHERE acked_at IS NULL').one().at
}
