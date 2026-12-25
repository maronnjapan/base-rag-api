import type { AuditEvent } from './contracts.ts'

/**
 * 監査記録の作成と検査。記録を送る Worker（state、API）と、保存する Worker（Audit）が同じ関数を使う。
 */

/** キーを辞書順に並べ、`undefined` の項目を除いた JSON。同じ内容からは、いつも同じ文字列ができる。 */
export function canonicalJson(value: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) sorted[key] = value[key]
  }
  return JSON.stringify(sorted)
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** `hash` を除いた項目から、記録のハッシュを計算する。 */
export async function hashAuditEvent(event: Omit<AuditEvent, 'hash'>): Promise<string> {
  const { hash: _ignored, ...rest } = event as AuditEvent
  return sha256Hex(canonicalJson(rest))
}

/** `hash` を付けて、送信できる記録にする。 */
export async function sealAuditEvent(event: Omit<AuditEvent, 'hash'>): Promise<AuditEvent> {
  return { ...event, hash: await hashAuditEvent(event) }
}

/** 受け取った記録の `hash` が、内容から計算した値と同じかを確かめる。 */
export async function verifyAuditEvent(event: AuditEvent): Promise<boolean> {
  return typeof event.hash === 'string' && event.hash === await hashAuditEvent(event)
}

/** `evt_` で始まる、推測できない ID を作る。 */
export function newEventId(): string {
  return `evt_${randomId()}`
}

/** `op_` で始まる、推測できない ID を作る。 */
export function newOperationId(): string {
  return `op_${randomId()}`
}

/** `req_` で始まる、推測できない ID を作る。 */
export function newRequestId(): string {
  return `req_${randomId()}`
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 拒否の記録を Queue に送ってよいかを答える関数を作る。
 *
 * 拒否は、認証を通っていない送信者でも起こせる。すべてを Queue に送ると、送信者が保存の費用を増やせてしまう。
 * そこで、Worker の実行環境 1 つにつき、1 分に `limit` 件までを送る。超えた分は Workers Logs にだけ残る。
 */
export function auditBudget(limit: number, now: () => number = Date.now): () => boolean {
  let windowStart = 0
  let used = 0
  return () => {
    const current = now()
    if (current - windowStart >= 60_000) {
      if (used > limit) console.warn(JSON.stringify({ event: 'audit.suppressed', count: used - limit }))
      windowStart = current
      used = 0
    }
    used += 1
    return used <= limit
  }
}
