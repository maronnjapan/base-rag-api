import type { ValidEvent } from './event.ts'

/**
 * R2 のうち、この Worker が使う操作。
 * 本番では監査用のバケットを渡す。テストでは、失敗するものに差し替える。
 */
export interface ObjectStore {
  put(key: string, value: string, options: { onlyIf: Headers; customMetadata: Record<string, string>; httpMetadata: { contentType: string } }): Promise<object | null>
  head(key: string): Promise<{ customMetadata?: Record<string, string> } | null>
}

export type DeadLetterReason = 'invalid_json' | 'invalid_shape' | 'invalid_hash' | 'conflict' | 'retries_exhausted'

export interface DeadLetter {
  /** Queue の名前と、メッセージの ID。同じメッセージが再び届いても、行は増えない。 */
  queue: string
  messageId: string
  receivedAt: string
  body: string
  reason: DeadLetterReason
}

/** 記録から値を取り出して入れる列。文字列でない値と、数値でない値は NULL にする。記録の全体は `body` 列に残る。 */
const TEXT_COLUMNS = ['request_id', 'operation_id', 'stage', 'outcome', 'reason', 'actor_ref', 'grant_ref', 'client_id', 'grant_type', 'binding', 'release', 'model'] as const
const NUMBER_COLUMNS = ['amount_microusd', 'http_status', 'elapsed_ms', 'first_delivery_ms'] as const
const COLUMNS = ['event_id', 'ts', 'source', 'seq', 'event', ...TEXT_COLUMNS, ...NUMBER_COLUMNS, 'hash', 'body', 'stored_at']

/** 同じ `event_id` の行があるときは、何も書き換えない。 */
const INSERT_EVENT = `INSERT INTO audit_events (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map((_, index) => `?${index + 1}`).join(', ')}) ON CONFLICT(event_id) DO NOTHING`
const SELECT_HASH = 'SELECT hash FROM audit_events WHERE event_id = ?1'
const INSERT_DEAD_LETTER = 'INSERT INTO dead_letters (id, received_at, queue, body, reason) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(id) DO NOTHING'

/** オブジェクトがまだないときだけ作る、という条件。すでにあるオブジェクトは上書きされない。 */
const createOnly = () => new Headers({ 'If-None-Match': '*' })

/**
 * 記録を D1 に書き込み、書き込んだあとに D1 にあるハッシュを、渡した記録の順に返す。
 *
 * 返ったハッシュが記録のハッシュと同じなら、D1 はその記録を持っている。
 * 違うときは、同じ `event_id` で内容の違う記録が先に保存されている。
 */
export async function insertEvents(db: D1Database, events: ValidEvent[], storedAt: string): Promise<string[]> {
  if (events.length === 0) return []
  const insert = db.prepare(INSERT_EVENT)
  const select = db.prepare(SELECT_HASH)
  // 書き込みと読み直しを 1 回の往復で済ませる。batch の中の文は、並べた順に 1 つのトランザクションで実行される。
  const results = await db.batch<{ hash: string }>([
    ...events.map(event => insert.bind(...columnValues(event, storedAt))),
    ...events.map(event => select.bind(event.eventId)),
  ])
  return events.map((_, index) => {
    const row = results[events.length + index]?.results[0]
    // 書き込んだ直後に行がない。保存できたとは言えないので、失敗として扱う。
    if (!row) throw new Error('D1 row is missing after insert')
    return row.hash
  })
}

function columnValues(event: ValidEvent, storedAt: string): (string | number | null)[] {
  const { record } = event
  return [
    event.eventId,
    event.ts,
    event.source,
    event.seq,
    record.event as string,
    ...TEXT_COLUMNS.map(column => {
      const value = record[column]
      return typeof value === 'string' ? value : null
    }),
    ...NUMBER_COLUMNS.map(column => {
      const value = record[column]
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    }),
    event.hash,
    event.json,
    storedAt,
  ]
}

/**
 * 記録を R2 に作り、作ったあとに R2 にあるハッシュを返す。
 * 同じキーのオブジェクトがすでにあるときは上書きせず、そのオブジェクトのハッシュを返す。
 */
export async function putEventObject(bucket: ObjectStore, event: ValidEvent): Promise<string | null> {
  const created = await bucket.put(event.objectKey, event.json, {
    onlyIf: createOnly(),
    customMetadata: { hash: event.hash },
    httpMetadata: { contentType: 'application/json' },
  })
  if (created !== null) return event.hash
  const existing = await bucket.head(event.objectKey)
  // 条件に合わずに作れなかったのに、オブジェクトがない。保存できたとは言えないので、失敗として扱う。
  if (existing === null) throw new Error('R2 object is missing after a conditional put')
  return existing.customMetadata?.hash ?? null
}

/** 保存できなかったメッセージを、D1 の `dead_letters` に残す。 */
export async function insertDeadLetter(db: D1Database, letter: DeadLetter): Promise<void> {
  await db.prepare(INSERT_DEAD_LETTER)
    .bind(`${letter.queue}:${letter.messageId}`, letter.receivedAt, letter.queue, letter.body, letter.reason)
    .run()
}

/**
 * 再試行の上限を超えたメッセージを、R2 にも残す。D1 の行は 30 日で消えるが、R2 のオブジェクトは 365 日残る。
 * キーは `dead-letters/<年>/<月>/<日>/<メッセージ ID>.json` の形で、日付はメッセージが送られた日（UTC）である。
 */
export async function putDeadLetterObject(bucket: ObjectStore, letter: DeadLetter, sentAt: Date): Promise<void> {
  const day = sentAt.toISOString().slice(0, 10).replaceAll('-', '/')
  // 同じメッセージが再び届いたときは、すでにあるオブジェクトをそのまま残す。
  await bucket.put(`dead-letters/${day}/${encodeURIComponent(letter.messageId)}.json`, letter.body, {
    onlyIf: createOnly(),
    customMetadata: { queue: letter.queue, reason: letter.reason },
    httpMetadata: { contentType: 'application/json' },
  })
}
