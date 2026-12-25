import type { Level } from './checks.ts'

/**
 * 当番への通知。本文には、対象、時刻、件数、調べる場所だけを書く。
 * 秘密の値と、利用者を表す値は書かない。
 */

export type Phase = 'opened' | 'continuing' | 'resolved'

export interface Notice {
  phase: Phase
  level: Level
  target: string
  /** 件数と調べる場所は、解消の通知では省く。 */
  count?: string
  lookAt?: string
  /** 通知する時刻（UTC、ISO 8601）。 */
  at: string
  /** 異常を最初に見つけた時刻（UTC、ISO 8601）。 */
  firstSeen: string
}

export interface Notification {
  /** メールの件名。 */
  subject: string
  text: string
}

/** メールの送信のうち、この Worker が使う部分。本番では、宛先を当番のアドレスに限ったバインディングを渡す。 */
export interface EmailSender {
  send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>
}

export interface NotifyEnv {
  /** 通知を POST する URL。`https://` で始まらない値のときは、送らない。 */
  ALERT_WEBHOOK_URL?: string
  ALERT_EMAIL?: EmailSender
  ALERT_EMAIL_TO?: string
  ALERT_EMAIL_FROM?: string
}

export interface Channel {
  name: 'webhook' | 'email'
  send(notification: Notification): Promise<void>
}

const LEAD: Record<Phase, Record<Level, string>> = {
  opened: {
    critical: 'RAG の監視が、重大な異常を見つけました。',
    warning: 'RAG の監視が、注意が必要な状態を見つけました。',
    info: 'RAG の監視からお知らせします。',
  },
  continuing: {
    critical: 'RAG の監視が見つけた重大な異常が、まだ続いています。',
    warning: 'RAG の監視が見つけた注意が必要な状態が、まだ続いています。',
    info: 'RAG の監視がお知らせした状態が、まだ続いています。',
  },
  resolved: {
    critical: 'RAG の監視が見つけた重大な異常は、解消しました。',
    warning: 'RAG の監視が見つけた注意が必要な状態は、解消しました。',
    info: 'RAG の監視がお知らせした状態は、終わりました。',
  },
}

const SUBJECT: Record<Phase, string> = { opened: '発生', continuing: '継続', resolved: '解消' }

/** `2026-12-24T16:05:00.000Z` を `2026-12-24 16:05` にする。 */
const minuteOf = (iso: string) => iso.slice(0, 16).replace('T', ' ')

export function renderNotification(notice: Notice): Notification {
  const time = notice.phase === 'opened' ? minuteOf(notice.at) : `${minuteOf(notice.at)}（最初に見つけた時刻は ${minuteOf(notice.firstSeen)}）`
  const lines = [LEAD[notice.phase][notice.level], '', `対象: ${notice.target}`, `時刻（UTC）: ${time}`]
  if (notice.count !== undefined) lines.push(`件数: ${notice.count}`)
  if (notice.lookAt !== undefined) lines.push(`調べる場所: ${notice.lookAt}`)
  return { subject: `RAG 監視 ${SUBJECT[notice.phase]}: ${notice.target}`, text: lines.join('\n') }
}

/** Webhook の応答を待つ時間（ミリ秒）。応答がなくても、次の定期処理が始まる前に終わらせる。 */
const WEBHOOK_TIMEOUT_MS = 10_000

/** 設定されている送り先を返す。Webhook とメールの両方が設定されていれば、両方に送る。 */
export function channelsOf(env: NotifyEnv, fetcher: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init)): Channel[] {
  const channels: Channel[] = []
  const webhookUrl = env.ALERT_WEBHOOK_URL?.trim() ?? ''
  if (webhookUrl.startsWith('https://')) {
    channels.push({
      name: 'webhook',
      async send({ text }) {
        const response = await fetcher(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        })
        await response.body?.cancel()
        if (!response.ok) throw new HttpStatusError(response.status)
      },
    })
  }
  const { ALERT_EMAIL: email, ALERT_EMAIL_TO: to, ALERT_EMAIL_FROM: from } = env
  if (email && to && from) {
    channels.push({
      name: 'email',
      async send({ subject, text }) {
        await email.send({ from, to, subject, text })
      },
    })
  }
  return channels
}

class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`http_${status}`)
    this.name = 'HttpStatusError'
  }
}

/**
 * 通知を、設定されている送り先のすべてに送る。1 つでも届けば true を返す。
 *
 * 送り先が 1 つも設定されていないときは、通知の内容をログに残して true を返す。
 * false を返すと、呼び出し元は次の定期処理でもう一度送る。
 */
export async function deliver(channels: Channel[], notification: Notification): Promise<boolean> {
  if (channels.length === 0) {
    console.log(JSON.stringify({ event: 'monitor.notify_skipped', reason: 'no_channel', subject: notification.subject, text: notification.text }))
    return true
  }
  const results = await Promise.all(channels.map(async channel => {
    try {
      await channel.send(notification)
      return true
    } catch (error) {
      // エラーの文には Webhook の URL が入ることがあるので、種類と HTTP ステータスだけを残す。
      const reason = error instanceof HttpStatusError ? error.message : error instanceof Error ? error.name : 'unknown'
      console.error(JSON.stringify({ event: 'monitor.notify_failed', channel: channel.name, reason }))
      return false
    }
  }))
  return results.some(Boolean)
}
