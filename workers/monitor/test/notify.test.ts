import { beforeEach, describe, expect, it, vi } from 'vitest'
import { channelsOf, deliver, renderNotification, type Notification } from '../src/notify.ts'

beforeEach(() => {
  vi.restoreAllMocks()
})

const notification: Notification = { subject: 'RAG 監視 発生: 権限違反', text: 'RAG の監視が、重大な異常を見つけました。\n\n対象: 権限違反' }
const WEBHOOK_URL = 'https://hooks.example.com/services/T000/B000/secret-path'

/** 呼ばれた内容を覚える、fetch の代わり。 */
function fakeFetch(respond: () => Response | Promise<Response> = () => new Response('ok')) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return respond()
  }
  return { calls, fetcher }
}

function fakeEmail(fail = false) {
  const sent: { from: string; to: string; subject: string; text: string }[] = []
  return {
    sent,
    binding: {
      async send(message: { from: string; to: string; subject: string; text: string }) {
        if (fail) throw new Error('destination address is not verified')
        sent.push(message)
        return { messageId: 'id-1' }
      },
    },
  }
}

describe('通知の文', () => {
  it('発生の通知に、対象、時刻、件数、調べる場所を書く', () => {
    expect(renderNotification({
      phase: 'opened',
      level: 'warning',
      target: '回答の遅延',
      count: '直近 10 分の回答 180 件で、所要時間の 95 パーセンタイルは 18.2 秒',
      lookAt: '検索と生成のどちらに時間がかかったかを調べてください。',
      at: '2026-12-24T16:05:00.000Z',
      firstSeen: '2026-12-24T16:05:00.000Z',
    })).toEqual({
      subject: 'RAG 監視 発生: 回答の遅延',
      text: [
        'RAG の監視が、注意が必要な状態を見つけました。',
        '',
        '対象: 回答の遅延',
        '時刻（UTC）: 2026-12-24 16:05',
        '件数: 直近 10 分の回答 180 件で、所要時間の 95 パーセンタイルは 18.2 秒',
        '調べる場所: 検索と生成のどちらに時間がかかったかを調べてください。',
      ].join('\n'),
    })
  })

  it('継続の通知に、最初に見つけた時刻も書く', () => {
    const { subject, text } = renderNotification({ phase: 'continuing', level: 'critical', target: '権限違反', count: '直近 1 時間に 2 件', lookAt: '受付を止めてください。', at: '2026-12-24T16:35:10.000Z', firstSeen: '2026-12-24T16:05:00.000Z' })

    expect(subject).toBe('RAG 監視 継続: 権限違反')
    expect(text.split('\n')).toEqual([
      'RAG の監視が見つけた重大な異常が、まだ続いています。',
      '',
      '対象: 権限違反',
      '時刻（UTC）: 2026-12-24 16:35（最初に見つけた時刻は 2026-12-24 16:05）',
      '件数: 直近 1 時間に 2 件',
      '調べる場所: 受付を止めてください。',
    ])
  })

  it('解消の通知には、対象と時刻だけを書く', () => {
    const { subject, text } = renderNotification({ phase: 'resolved', level: 'info', target: '受付の停止（台帳 A）', at: '2026-12-25T01:00:00.000Z', firstSeen: '2026-12-24T16:05:00.000Z' })

    expect(subject).toBe('RAG 監視 解消: 受付の停止（台帳 A）')
    expect(text.split('\n')).toEqual([
      'RAG の監視がお知らせした状態は、終わりました。',
      '',
      '対象: 受付の停止（台帳 A）',
      '時刻（UTC）: 2026-12-25 01:00（最初に見つけた時刻は 2026-12-24 16:05）',
    ])
  })
})

describe('通知の送り先', () => {
  it('何も設定していなければ、送り先はない', () => {
    expect(channelsOf({})).toEqual([])
    expect(channelsOf({ ALERT_WEBHOOK_URL: '', ALERT_EMAIL_TO: '', ALERT_EMAIL_FROM: '' })).toEqual([])
  })

  it('Webhook の URL が https で始まるときだけ、Webhook に送る', () => {
    expect(channelsOf({ ALERT_WEBHOOK_URL: WEBHOOK_URL }).map(channel => channel.name)).toEqual(['webhook'])
    expect(channelsOf({ ALERT_WEBHOOK_URL: 'none' })).toEqual([])
    expect(channelsOf({ ALERT_WEBHOOK_URL: 'http://hooks.example.com/plain' })).toEqual([])
  })

  it('メールは、バインディングと、宛先と送信元のアドレスがそろっているときだけ送る', () => {
    const { binding } = fakeEmail()
    const addresses = { ALERT_EMAIL_TO: 'oncall@example.com', ALERT_EMAIL_FROM: 'monitor@example.com' }

    expect(channelsOf({ ALERT_EMAIL: binding, ...addresses }).map(channel => channel.name)).toEqual(['email'])
    expect(channelsOf(addresses)).toEqual([])
    expect(channelsOf({ ALERT_EMAIL: binding, ALERT_EMAIL_TO: 'oncall@example.com', ALERT_EMAIL_FROM: '' })).toEqual([])
  })

  it('Webhook には、text だけを持つ JSON を POST する', async () => {
    const { calls, fetcher } = fakeFetch()

    expect(await deliver(channelsOf({ ALERT_WEBHOOK_URL: WEBHOOK_URL }, fetcher), notification)).toBe(true)

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(WEBHOOK_URL)
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ text: notification.text })
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal)
  })

  it('メールは、決めた宛先と送信元で、件名と本文を送る', async () => {
    const { sent, binding } = fakeEmail()

    expect(await deliver(channelsOf({ ALERT_EMAIL: binding, ALERT_EMAIL_TO: 'oncall@example.com', ALERT_EMAIL_FROM: 'monitor@example.com' }), notification)).toBe(true)

    expect(sent).toEqual([{ from: 'monitor@example.com', to: 'oncall@example.com', subject: notification.subject, text: notification.text }])
  })
})

describe('通知の結果', () => {
  it('Webhook がエラーを返したときは、届かなかったことにする。ログに URL は残さない', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { fetcher } = fakeFetch(() => new Response('upstream error', { status: 503 }))

    expect(await deliver(channelsOf({ ALERT_WEBHOOK_URL: WEBHOOK_URL }, fetcher), notification)).toBe(false)

    expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.parse(error.mock.calls[0][0] as string)).toEqual({ event: 'monitor.notify_failed', channel: 'webhook', reason: 'http_503' })
  })

  it('Webhook を呼べなかったときも、届かなかったことにする。ログに URL は残さない', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetcher = async (url: string) => {
      throw new TypeError(`Failed to connect to ${url}`)
    }

    expect(await deliver(channelsOf({ ALERT_WEBHOOK_URL: WEBHOOK_URL }, fetcher), notification)).toBe(false)

    const logged = error.mock.calls.map(call => String(call[0])).join('\n')
    expect(logged).toContain('"reason":"TypeError"')
    expect(logged).not.toContain('hooks.example.com')
    expect(logged).not.toContain('secret-path')
  })

  it('送り先が 2 つあるときは、片方に届けば、届いたことにする', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { fetcher } = fakeFetch(() => new Response('', { status: 500 }))
    const { sent, binding } = fakeEmail()
    const channels = channelsOf({ ALERT_WEBHOOK_URL: WEBHOOK_URL, ALERT_EMAIL: binding, ALERT_EMAIL_TO: 'oncall@example.com', ALERT_EMAIL_FROM: 'monitor@example.com' }, fetcher)

    expect(channels.map(channel => channel.name)).toEqual(['webhook', 'email'])
    expect(await deliver(channels, notification)).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it('どの送り先にも届かなければ、届かなかったことにする', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { fetcher } = fakeFetch(() => new Response('', { status: 500 }))
    const { binding } = fakeEmail(true)
    const channels = channelsOf({ ALERT_WEBHOOK_URL: WEBHOOK_URL, ALERT_EMAIL: binding, ALERT_EMAIL_TO: 'oncall@example.com', ALERT_EMAIL_FROM: 'monitor@example.com' }, fetcher)

    expect(await deliver(channels, notification)).toBe(false)
    expect(error).toHaveBeenCalledTimes(2)
  })

  it('送り先がないときは、ログに残して、届いたことにする', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await deliver([], notification)).toBe(true)

    expect(JSON.parse(log.mock.calls[0][0] as string)).toEqual({ event: 'monitor.notify_skipped', reason: 'no_channel', subject: notification.subject, text: notification.text })
  })
})
