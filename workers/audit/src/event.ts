import { canonicalJson, verifyAuditEvent } from '../../shared/audit.ts'
import type { AuditEvent } from '../../shared/contracts.ts'

/** 検査を通った監査記録。 */
export interface ValidEvent {
  eventId: string
  source: string
  seq: number
  hash: string
  /** `ts` を `2026-12-13T04:00:08.420Z` の形にそろえた値。D1 では、文字列の比較で期間を絞る。 */
  ts: string
  /** 受け取った記録の全体。列にない項目も含む。 */
  record: Record<string, unknown>
  /** D1 の `body` 列と R2 に保存する JSON。同じ記録からは、いつも同じ文字列ができる。 */
  json: string
  /** R2 に保存するときのキー。`events/<年>/<月>/<日>/<送信元>/<イベント ID>.json` の形で、日付は `ts` の UTC の日付である。 */
  objectKey: string
}

export type InvalidReason = 'invalid_json' | 'invalid_shape' | 'invalid_hash'

export type ParsedEvent = { ok: true; event: ValidEvent } | { ok: false; reason: InvalidReason }

/** タイムゾーンを明示した ISO 8601 の日時。 */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/

/** R2 のキーの長さの上限（バイト）。 */
const MAX_OBJECT_KEY_BYTES = 1024

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Queue のメッセージの本文を、監査記録として検査する。
 *
 * 確かめるのは、必ずある項目（`event_id`、`ts`、`source`、`seq`、`event`、`hash`）の形と、ハッシュである。
 * イベントの名前と、省いてよい項目は確かめない。送信元が項目を増やしても、この Worker を先に更新しなくて済む。
 */
export async function parseAuditEvent(body: unknown): Promise<ParsedEvent> {
  let parsed: unknown = body
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body)
    } catch {
      return { ok: false, reason: 'invalid_json' }
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, reason: 'invalid_shape' }
  const record = parsed as Record<string, unknown>

  const { event_id: eventId, ts, source, seq, event, hash } = record
  if (!isNonEmptyString(eventId) || !isNonEmptyString(source) || !isNonEmptyString(event) || !isNonEmptyString(hash)) return { ok: false, reason: 'invalid_shape' }
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return { ok: false, reason: 'invalid_shape' }
  // `ts` は、R2 のキーの日付と D1 での期間の絞り込みに使う。日時として読めない記録は保存できない。
  if (!isNonEmptyString(ts) || !ISO_DATE_TIME.test(ts) || Number.isNaN(Date.parse(ts))) return { ok: false, reason: 'invalid_shape' }
  const utc = new Date(ts).toISOString()

  let json: string
  let objectKey: string
  try {
    if (!await verifyAuditEvent(record as unknown as AuditEvent)) return { ok: false, reason: 'invalid_hash' }
    json = canonicalJson(record)
    // 送信元とイベント ID に `/` が入っていても、キーの階層が変わらないようにする。
    objectKey = `events/${utc.slice(0, 4)}/${utc.slice(5, 7)}/${utc.slice(8, 10)}/${encodeURIComponent(source)}/${encodeURIComponent(eventId)}.json`
  } catch {
    // JSON にできない値や、文字として正しくない値が入っている記録は、ハッシュもキーも作れない。
    return { ok: false, reason: 'invalid_shape' }
  }
  if (objectKey.length > MAX_OBJECT_KEY_BYTES) return { ok: false, reason: 'invalid_shape' }

  return { ok: true, event: { eventId, source, seq, hash, ts: utc, record, json, objectKey } }
}

/** メッセージの本文を、`dead_letters` に保存する文字列にする。 */
export function bodyText(body: unknown): string {
  if (typeof body === 'string') return body
  try {
    return JSON.stringify(body) ?? String(body)
  } catch {
    return String(body)
  }
}
