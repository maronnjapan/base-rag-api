import type { Finding, Level } from './checks.ts'
import { renderNotification, type Notification, type Phase } from './notify.ts'
import { THRESHOLDS } from './thresholds.ts'

/**
 * 見つけた異常を `monitor_alerts` の行と照らし合わせて、通知するかどうかを決める。
 *
 * - 新しく見つけた異常は、行を作って知らせる。
 * - 続いている異常は、前の通知から 30 分たつまで知らせない。段階が上がったときは、すぐに知らせる。
 * - 見つからなくなった異常は、解消を 1 回だけ知らせて、行に解消の時刻を入れる。
 *
 * 通知が届かなかったときは、知らせたことにしない。次の定期処理で、もう一度送る。
 */

interface AlertRow {
  key: string
  level: Level
  first_seen: string
  last_seen: string
  last_notified: string | null
  resolved_at: string | null
  summary: string
}

export interface AlertDeps {
  db: D1Database
  now: Date
  /** 通知を送る。届いたら true を返す。 */
  notify(notification: Notification): Promise<boolean>
}

const RANK: Record<Level, number> = { info: 0, warning: 1, critical: 2 }

const OPEN = `INSERT INTO monitor_alerts (key, level, first_seen, last_seen, last_notified, resolved_at, summary) VALUES (?1, ?2, ?3, ?3, NULL, NULL, ?4)
  ON CONFLICT(key) DO UPDATE SET level = excluded.level, first_seen = excluded.first_seen, last_seen = excluded.last_seen, last_notified = NULL, resolved_at = NULL, summary = excluded.summary`
const TOUCH = 'UPDATE monitor_alerts SET last_seen = ?1, level = ?2, summary = ?3 WHERE key = ?4'
const NOTIFIED = 'UPDATE monitor_alerts SET last_notified = ?1, level = ?2 WHERE key = ?3'
const RESOLVED = 'UPDATE monitor_alerts SET resolved_at = ?1 WHERE key = ?2'

/**
 * @param undetermined 判定できなかった異常の名前の先頭。この先頭を持つ異常は、見つからなくても解消したと見なさない。
 */
export async function reconcileAlerts(findings: Finding[], undetermined: string[], deps: AlertDeps): Promise<void> {
  const { db } = deps
  const now = deps.now.toISOString()
  const { results: rows } = await db.prepare('SELECT * FROM monitor_alerts').all<AlertRow>()
  const rowOf = new Map(rows.map(row => [row.key, row]))
  const active = new Map(findings.map(finding => [finding.key, finding]))

  const send = async (key: string, phase: Phase, level: Level, notification: Notification): Promise<boolean> => {
    const delivered = await deps.notify(notification)
    console.log(JSON.stringify({ event: 'monitor.alert', key, phase, level, delivered }))
    return delivered
  }

  for (const finding of active.values()) {
    const row = rowOf.get(finding.key)
    const isNew = !row || row.resolved_at !== null
    const firstSeen = isNew ? now : row.first_seen
    let phase: Phase | null
    if (isNew) {
      await db.prepare(OPEN).bind(finding.key, finding.level, now, finding.target).run()
      phase = 'opened'
    } else {
      // 段階が下がったときは、知らせずに行だけを直す。上がったときは、通知が届いてから行を直す。
      const level = RANK[finding.level] < RANK[row.level] ? finding.level : row.level
      await db.prepare(TOUCH).bind(now, level, finding.target, finding.key).run()
      phase = phaseOf(row, finding, deps.now)
    }
    if (phase === null) continue
    const notification = renderNotification({ phase, level: finding.level, target: finding.target, count: finding.count, lookAt: finding.lookAt, at: now, firstSeen })
    if (await send(finding.key, phase, finding.level, notification)) {
      await db.prepare(NOTIFIED).bind(now, finding.level, finding.key).run()
    }
  }

  for (const row of rows) {
    if (row.resolved_at !== null || active.has(row.key)) continue
    if (undetermined.some(prefix => row.key.startsWith(prefix))) continue
    // 発生を知らせる前に解消した異常は、解消も知らせない。
    if (row.last_notified !== null) {
      const notification = renderNotification({ phase: 'resolved', level: row.level, target: row.summary, at: now, firstSeen: row.first_seen })
      if (!await send(row.key, 'resolved', row.level, notification)) continue
    }
    await db.prepare(RESOLVED).bind(now, row.key).run()
  }
}

/** 続いている異常について、いま知らせるかどうかと、知らせるときの種類を決める。 */
function phaseOf(row: AlertRow, finding: Finding, now: Date): Phase | null {
  // 発生の通知がまだ届いていないか、段階が上がった。
  if (row.last_notified === null || RANK[finding.level] > RANK[row.level]) return 'opened'
  if (now.getTime() - Date.parse(row.last_notified) < THRESHOLDS.renotifyMs) return null
  const hasNewRecord = finding.latestAt !== undefined && finding.latestAt > row.last_notified
  return finding.repeat || hasNewRecord ? 'continuing' : null
}
