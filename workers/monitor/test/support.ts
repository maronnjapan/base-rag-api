import { reset } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import type { LedgerName, LedgerReaderRpc, LedgerStatus } from '../../shared/contracts.ts'
import { LEDGERS, QUOTA } from '../../shared/contracts.ts'
import migration from '../../audit/migrations/0001_audit.sql?raw'
import type { Notification } from '../src/notify.ts'

export const NOW = new Date('2026-12-24T12:00:00.000Z')
export const MINUTE = 60 * 1000
export const HOUR = 60 * MINUTE

/** NOW から `ms` ミリ秒前の時刻。 */
export const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString()
/** NOW から `ms` ミリ秒後の時刻。 */
export const later = (ms: number) => new Date(NOW.getTime() + ms)

/** D1 を空にして、Audit Worker と同じテーブルを作り直す。 */
export async function resetDatabase(): Promise<void> {
  await reset()
  // コメントを除き、文ごとに実行する。
  const statements = migration.replace(/^\s*--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean)
  await env.AUDIT_DB.batch(statements.map(statement => env.AUDIT_DB.prepare(statement)))
}

export interface SeedEvent {
  event: string
  ts: string
  source?: string
  seq?: number
  outcome?: string
  reason?: string
  amount_microusd?: number
  elapsed_ms?: number
}

let nextEvent = 1

/** `audit_events` に行を入れる。条件の判定に使わない列には、決まった値を入れる。 */
export async function seedEvents(events: SeedEvent[]): Promise<void> {
  const insert = env.AUDIT_DB.prepare('INSERT INTO audit_events (event_id, ts, source, seq, event, outcome, reason, amount_microusd, elapsed_ms, hash, body, stored_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)')
  const statements = events.map(item => insert.bind(`evt_${nextEvent++}`, item.ts, item.source ?? 'api', item.seq ?? 0, item.event, item.outcome ?? null, item.reason ?? null, item.amount_microusd ?? null, item.elapsed_ms ?? null, 'hash', '{}', item.ts))
  // 1 回の batch に入れる文の数を抑える。
  for (let index = 0; index < statements.length; index += 50) await env.AUDIT_DB.batch(statements.slice(index, index + 50))
}

/** 同じ内容の行を `count` 件作る。 */
export function times(count: number, event: SeedEvent): SeedEvent[] {
  return Array.from({ length: count }, () => ({ ...event }))
}

export async function seedDeadLetter(id: string, receivedAt: string, reason = 'retries_exhausted'): Promise<void> {
  await env.AUDIT_DB.prepare('INSERT INTO dead_letters (id, received_at, queue, body, reason) VALUES (?1, ?2, ?3, ?4, ?5)').bind(id, receivedAt, 'rag-audit-dlq', '{}', reason).run()
}

export async function seedCheck(source: string, checkedAt: string, check: { min_seq?: number; max_seq?: number; count?: number; gaps: number; ok: boolean }): Promise<void> {
  await env.AUDIT_DB.prepare('INSERT INTO audit_checks (checked_at, source, min_seq, max_seq, count, gaps, ok) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
    .bind(checkedAt, source, check.min_seq ?? 1, check.max_seq ?? 10, check.count ?? 10, check.gaps, check.ok ? 1 : 0)
    .run()
}

export async function seedProbe(ts: string, ok: boolean, stage: string | null = null, reason: string | null = null): Promise<void> {
  await env.AUDIT_DB.prepare('INSERT INTO monitor_probes (ts, mode, ok, http_status, elapsed_ms, stage, reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
    .bind(ts, 'json', ok ? 1 : 0, ok ? 200 : 503, 1200, stage, reason)
    .run()
}

/** 異常のない台帳の状態。 */
export function ledgerStatus(ledger: LedgerName, overrides: Partial<LedgerStatus> = {}): LedgerStatus {
  return {
    ledger,
    month: '2026-12',
    monthlyBudgetMicroUsd: QUOTA.ledgerMonthlyMicroUsd,
    settledMicroUsd: 10_000_000,
    heldMicroUsd: 50_000,
    acceptedToday: 120,
    running: 1,
    unknown: 0,
    auditPending: 0,
    auditOldestPendingMs: null,
    stops: [],
    ...overrides,
  }
}

/** state Worker の LedgerReader の代わり。指定した台帳だけ、状態を差し替える。 */
export function ledgersWith(overrides: Partial<Record<LedgerName, Partial<LedgerStatus>>> = {}): LedgerReaderRpc {
  return { statuses: async () => LEDGERS.map(ledger => ledgerStatus(ledger, overrides[ledger])) }
}

/** 通知の送り先の代わり。送られた通知を覚える。`failing` が true の間は、届かなかったことにする。 */
export class FakeNotifier {
  sent: Notification[] = []
  failing = false

  notify = async (notification: Notification): Promise<boolean> => {
    if (this.failing) return false
    this.sent.push(notification)
    return true
  }

  /** 送られた通知の件名。 */
  get subjects(): string[] {
    return this.sent.map(notification => notification.subject)
  }
}

export interface AlertRow {
  key: string
  level: string
  first_seen: string
  last_seen: string
  last_notified: string | null
  resolved_at: string | null
  summary: string
}

export async function alertRows(): Promise<AlertRow[]> {
  return (await env.AUDIT_DB.prepare('SELECT * FROM monitor_alerts ORDER BY key').all<AlertRow>()).results
}

export interface ProbeRow {
  ts: string
  mode: string
  ok: number
  http_status: number | null
  elapsed_ms: number
  stage: string | null
  reason: string | null
}

export async function probeRows(): Promise<ProbeRow[]> {
  return (await env.AUDIT_DB.prepare('SELECT * FROM monitor_probes ORDER BY ts').all<ProbeRow>()).results
}
