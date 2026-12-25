import { reset } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { newEventId, sealAuditEvent } from '../../shared/audit.ts'
import type { AuditEvent, AuditReceiptsRpc } from '../../shared/contracts.ts'
import migration from '../migrations/0001_audit.sql?raw'
import type { AuditDeps, QueueMessage } from '../src/consumer.ts'
import type { ObjectStore } from '../src/store.ts'

export const QUEUE = 'rag-audit'
export const DEAD_LETTER_QUEUE = 'rag-audit-dlq'
export const NOW = new Date('2026-12-13T04:00:10.000Z')

/** D1 と R2 を空にして、テーブルを作り直す。テストは、前のテストが書いたデータを読まない。 */
export async function resetStores(): Promise<void> {
  await reset()
  // コメントを除き、文ごとに実行する。
  const statements = migration.replace(/^\s*--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean)
  await env.AUDIT_DB.batch(statements.map(statement => env.AUDIT_DB.prepare(statement)))
}

/** ハッシュを付けた監査記録を作る。指定しない項目は、台帳 A の予約の記録になる。 */
export function sealed(overrides: Partial<Omit<AuditEvent, 'hash'>> & Record<string, unknown> = {}): Promise<AuditEvent> {
  return sealAuditEvent({
    event_id: newEventId(),
    ts: '2026-12-13T04:00:08.420Z',
    source: 'ledger-A',
    seq: 1,
    event: 'quota.reserved',
    request_id: 'req_7f12',
    operation_id: 'op_922b',
    amount_microusd: 25_000,
    actor_ref: 'v2_03e8',
    ...overrides,
  })
}

/** Queue のメッセージの代わり。ack と retry のどちらが呼ばれたかを覚える。 */
export class FakeMessage implements QueueMessage {
  outcome: 'pending' | 'acked' | 'retried' = 'pending'
  delaySeconds: number | undefined
  private static next = 1

  constructor(readonly body: unknown, readonly id = `msg-${FakeMessage.next++}`, readonly timestamp = new Date('2026-12-13T04:00:09.000Z')) {}

  ack(): void {
    this.outcome = 'acked'
  }

  retry(options?: { delaySeconds?: number }): void {
    this.outcome = 'retried'
    this.delaySeconds = options?.delaySeconds
  }
}

/** state Worker の AuditReceipts の代わり。呼ばれた内容を覚える。`failing` に入れた送信元では失敗する。 */
export class FakeReceipts implements AuditReceiptsRpc {
  calls: { source: string; eventIds: string[] }[] = []
  failing = new Set<string>()

  async acknowledge(source: string, eventIds: string[]): Promise<{ acknowledged: number }> {
    if (this.failing.has(source)) throw new Error('ledger unavailable')
    this.calls.push({ source, eventIds })
    return { acknowledged: eventIds.length }
  }
}

/** 書き込みが失敗する R2。 */
export const brokenBucket: ObjectStore = {
  put: async () => {
    throw new Error('R2 unavailable')
  },
  head: async () => {
    throw new Error('R2 unavailable')
  },
}

export function depsWith(receipts: AuditReceiptsRpc, overrides: Partial<AuditDeps> = {}): AuditDeps {
  return { db: env.AUDIT_DB, bucket: env.AUDIT_BUCKET, receipts, now: () => NOW, ...overrides }
}

export interface EventRow {
  event_id: string
  ts: string
  source: string
  seq: number
  event: string
  request_id: string | null
  operation_id: string | null
  amount_microusd: number | null
  actor_ref: string | null
  grant_ref: string | null
  client_id: string | null
  grant_type: string | null
  hash: string
  body: string
  stored_at: string
}

export async function eventRows(): Promise<EventRow[]> {
  return (await env.AUDIT_DB.prepare('SELECT * FROM audit_events ORDER BY source, seq, event_id').all<EventRow>()).results
}

export interface DeadLetterRow {
  id: string
  received_at: string
  queue: string
  body: string
  reason: string
}

export async function deadLetterRows(): Promise<DeadLetterRow[]> {
  return (await env.AUDIT_DB.prepare('SELECT * FROM dead_letters ORDER BY id').all<DeadLetterRow>()).results
}

export async function objectKeys(prefix: string): Promise<string[]> {
  return (await env.AUDIT_BUCKET.list({ prefix })).objects.map(object => object.key)
}
