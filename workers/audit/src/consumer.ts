import { isLedgerSource, type AuditReceiptsRpc } from '../../shared/contracts.ts'
import { bodyText, parseAuditEvent, type ValidEvent } from './event.ts'
import { insertDeadLetter, insertEvents, putDeadLetterObject, putEventObject, type DeadLetter, type DeadLetterReason, type ObjectStore } from './store.ts'

/** Queue のメッセージのうち、この Worker が使う部分。 */
export interface QueueMessage {
  readonly id: string
  readonly timestamp: Date
  readonly body: unknown
  ack(): void
  retry(options?: { delaySeconds?: number }): void
}

/** 処理が外に頼るもの。テストでは、偽物に差し替える。 */
export interface AuditDeps {
  db: D1Database
  bucket: ObjectStore
  receipts: AuditReceiptsRpc
  now(): Date
}

/** 保存か、受け取りの連絡に失敗したメッセージを、もう一度受け取るまでの秒数。 */
export const RETRY_DELAY_SECONDS = 60

/** 再試行の上限を超えたメッセージを残せなかったときに、もう一度受け取るまでの秒数。 */
export const DEAD_LETTER_RETRY_DELAY_SECONDS = 600

interface Accepted {
  message: QueueMessage
  event: ValidEvent
}

/**
 * 監査用の Queue のメッセージを保存する。
 *
 * 記録が D1 と R2 の両方にあると確かめてから、送信元の台帳に受け取りを知らせ、そのあとでメッセージを Queue から消す。
 * 途中で失敗したメッセージは、60 秒後に受け取り直す。同じ記録を何度受け取っても、保存した内容は変わらない。
 */
export async function handleAuditBatch(queue: string, messages: readonly QueueMessage[], deps: AuditDeps): Promise<void> {
  const receivedAt = deps.now().toISOString()
  const counts = { stored: 0, set_aside: 0, retried: 0 }

  const retry = (message: QueueMessage) => {
    message.retry({ delaySeconds: RETRY_DELAY_SECONDS })
    counts.retried++
  }

  // 保存できない記録は、受け取り直しても結果が変わらない。dead_letters に残して Queue から消し、人が調べられるようにする。
  const setAside = async (message: QueueMessage, reason: DeadLetterReason, event?: ValidEvent) => {
    try {
      await insertDeadLetter(deps.db, { queue, messageId: message.id, receivedAt, body: bodyText(message.body), reason })
    } catch (error) {
      logFailure('dead_letters', error)
      retry(message)
      return
    }
    console.error(JSON.stringify({ event: 'audit.dead_letter', queue, message_id: message.id, reason, event_id: event?.eventId, source: event?.source }))
    message.ack()
    counts.set_aside++
  }

  const accepted: Accepted[] = []
  for (const message of messages) {
    const parsed = await parseAuditEvent(message.body)
    if (parsed.ok) accepted.push({ message, event: parsed.event })
    else await setAside(message, parsed.reason)
  }

  let storedHashes: string[]
  try {
    storedHashes = await insertEvents(deps.db, accepted.map(item => item.event), receivedAt)
  } catch (error) {
    // D1 に書けなかったときは、R2 に進まない。片方にしかない記録を、受け取ったことにしないためである。
    logFailure('d1', error)
    for (const { message } of accepted) retry(message)
    logBatch(queue, messages.length, counts)
    return
  }

  const inBothStores = await Promise.all(accepted.map(async (item, index) => {
    let objectHash: string | null = null
    // D1 のハッシュが違うときは、同じ ID で内容の違う記録が先に保存されている。R2 には進まない。
    if (storedHashes[index] === item.event.hash) {
      try {
        objectHash = await putEventObject(deps.bucket, item.event)
      } catch (error) {
        logFailure('r2', error)
        retry(item.message)
        return false
      }
    }
    if (objectHash === item.event.hash) return true
    // 保存済みの記録は書き換えず、台帳にも知らせない。
    await setAside(item.message, 'conflict', item.event)
    return false
  }))

  const bySource = new Map<string, Accepted[]>()
  for (const item of accepted.filter((_, index) => inBothStores[index])) {
    if (isLedgerSource(item.event.source)) {
      bySource.set(item.event.source, [...(bySource.get(item.event.source) ?? []), item])
    } else {
      // 台帳ではない送信元（API Worker と Auth Worker）は、受け取りの連絡を待っていない。
      item.message.ack()
      counts.stored++
    }
  }
  await Promise.all([...bySource].map(async ([source, items]) => {
    try {
      await deps.receipts.acknowledge(source, [...new Set(items.map(item => item.event.eventId))])
    } catch (error) {
      // 知らせが届かないと、台帳はこの記録を未確認のまま持ち続け、15 分を超えると新しい予約を止める。受け取り直して、もう一度知らせる。
      logFailure('receipts', error)
      for (const { message } of items) retry(message)
      return
    }
    for (const { message } of items) message.ack()
    counts.stored += items.length
  }))

  logBatch(queue, messages.length, counts)
}

/**
 * 再試行の上限を超えて DLQ に移されたメッセージを、D1 と R2 に残す。
 *
 * 当番は、Monitor Worker の通知を受けて `dead_letters` を調べ、台帳から同じ ID で送り直す。
 */
export async function handleDeadLetterBatch(queue: string, messages: readonly QueueMessage[], deps: AuditDeps): Promise<void> {
  const receivedAt = deps.now().toISOString()
  await Promise.all(messages.map(async message => {
    const letter: DeadLetter = { queue, messageId: message.id, receivedAt, body: bodyText(message.body), reason: 'retries_exhausted' }
    try {
      await insertDeadLetter(deps.db, letter)
      await putDeadLetterObject(deps.bucket, letter, message.timestamp)
    } catch (error) {
      // DLQ の先には移す場所がないので、残せるまで受け取り直す。
      logFailure('dead_letters', error)
      message.retry({ delaySeconds: DEAD_LETTER_RETRY_DELAY_SECONDS })
      return
    }
    console.error(JSON.stringify({ event: 'audit.dead_letter', queue, message_id: message.id, reason: letter.reason }))
    message.ack()
  }))
}

function logBatch(queue: string, messages: number, counts: Record<string, number>): void {
  console.log(JSON.stringify({ event: 'audit.batch', queue, messages, ...counts }))
}

/** 失敗した保存先と、エラーの種類を記録する。記録の内容は書かない。 */
function logFailure(store: 'd1' | 'r2' | 'receipts' | 'dead_letters', error: unknown): void {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  console.error(JSON.stringify({ event: 'audit.store_failed', store, error: text.slice(0, 300) }))
}
