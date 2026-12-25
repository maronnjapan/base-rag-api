import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reconcileAlerts } from '../src/alerts.ts'
import type { Finding } from '../src/checks.ts'
import { alertRows, FakeNotifier, later, MINUTE, NOW, resetDatabase } from './support.ts'

let notifier: FakeNotifier

beforeEach(async () => {
  await resetDatabase()
  vi.restoreAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  notifier = new FakeNotifier()
})

const backlog: Finding = {
  key: 'ledger-A/audit_backlog',
  level: 'critical',
  target: '監査の滞留（台帳 A）',
  count: '未確認 12 件、最も古い記録は 7 分前',
  lookAt: 'Audit Worker のログを確かめてください。',
  repeat: true,
}

/** NOW から `minutes` 分後に、1 分ごとの確認が走ったことにする。 */
function reconcile(findings: Finding[], minutes = 0, undetermined: string[] = []): Promise<void> {
  return reconcileAlerts(findings, undetermined, { db: env.AUDIT_DB, now: later(minutes * MINUTE), notify: notifier.notify })
}

describe('異常を見つけたとき', () => {
  it('行を作り、発生を 1 回知らせる', async () => {
    await reconcile([backlog])

    expect(notifier.sent).toEqual([{
      subject: 'RAG 監視 発生: 監査の滞留（台帳 A）',
      text: [
        'RAG の監視が、重大な異常を見つけました。',
        '',
        '対象: 監査の滞留（台帳 A）',
        '時刻（UTC）: 2026-12-24 12:00',
        '件数: 未確認 12 件、最も古い記録は 7 分前',
        '調べる場所: Audit Worker のログを確かめてください。',
      ].join('\n'),
    }])
    expect(await alertRows()).toEqual([{
      key: 'ledger-A/audit_backlog',
      level: 'critical',
      first_seen: NOW.toISOString(),
      last_seen: NOW.toISOString(),
      last_notified: NOW.toISOString(),
      resolved_at: null,
      summary: '監査の滞留（台帳 A）',
    }])
  })

  it('通知が届かなかったときは、知らせたことにせず、次の確認でもう一度送る', async () => {
    notifier.failing = true
    await reconcile([backlog])

    expect(notifier.sent).toEqual([])
    expect((await alertRows())[0]).toMatchObject({ last_notified: null, resolved_at: null })

    notifier.failing = false
    await reconcile([backlog], 1)

    expect(notifier.subjects).toEqual(['RAG 監視 発生: 監査の滞留（台帳 A）'])
    expect((await alertRows())[0]).toMatchObject({ first_seen: NOW.toISOString(), last_notified: later(MINUTE).toISOString() })
  })
})

describe('異常が続いているとき', () => {
  it('前の通知から 30 分たつまでは知らせず、30 分たったら継続を知らせる', async () => {
    await reconcile([backlog])
    for (const minutes of [1, 15, 29]) await reconcile([backlog], minutes)

    expect(notifier.sent).toHaveLength(1)
    expect((await alertRows())[0]).toMatchObject({ last_seen: later(29 * MINUTE).toISOString(), last_notified: NOW.toISOString() })

    await reconcile([{ ...backlog, count: '未確認 40 件、最も古い記録は 37 分前' }], 30)

    expect(notifier.sent).toHaveLength(2)
    expect(notifier.sent[1]).toEqual({
      subject: 'RAG 監視 継続: 監査の滞留（台帳 A）',
      text: [
        'RAG の監視が見つけた重大な異常が、まだ続いています。',
        '',
        '対象: 監査の滞留（台帳 A）',
        '時刻（UTC）: 2026-12-24 12:30（最初に見つけた時刻は 2026-12-24 12:00）',
        '件数: 未確認 40 件、最も古い記録は 37 分前',
        '調べる場所: Audit Worker のログを確かめてください。',
      ].join('\n'),
    })
    expect((await alertRows())[0].last_notified).toBe(later(30 * MINUTE).toISOString())

    // 次の通知は、さらに 30 分たってからになる。
    await reconcile([backlog], 59)
    expect(notifier.sent).toHaveLength(2)
    await reconcile([backlog], 60)
    expect(notifier.sent).toHaveLength(3)
  })

  it('継続の通知が届かなかったときは、次の確認でもう一度送る', async () => {
    await reconcile([backlog])
    notifier.failing = true
    await reconcile([backlog], 30)
    notifier.failing = false
    await reconcile([backlog], 31)

    expect(notifier.subjects).toEqual(['RAG 監視 発生: 監査の滞留（台帳 A）', 'RAG 監視 継続: 監査の滞留（台帳 A）'])
    expect((await alertRows())[0].last_notified).toBe(later(31 * MINUTE).toISOString())
  })

  it('くり返さない異常は、30 分たっても知らせない', async () => {
    const stop: Finding = { key: 'ledger-A/stop/intake', level: 'info', target: '受付の停止（台帳 A）', count: '1 件', lookAt: '理由を確かめてください。', repeat: false }
    await reconcile([stop])
    await reconcile([stop], 30)
    await reconcile([stop], 600)

    expect(notifier.subjects).toEqual(['RAG 監視 発生: 受付の停止（台帳 A）'])
    expect(notifier.sent[0].text).toMatch(/^RAG の監視からお知らせします。/)
  })

  it('くり返さない異常でも、前の通知より新しい記録があれば、もう一度知らせる', async () => {
    const letters = (count: number, latestMinutes: number): Finding => ({ key: 'audit/dead_letters', level: 'critical', target: '保存できなかった監査記録', count: `直近 24 時間に ${count} 件`, lookAt: 'dead_letters を確かめてください。', repeat: false, latestAt: later(latestMinutes * MINUTE).toISOString() })
    await reconcile([letters(1, -1)])
    await reconcile([letters(1, -1)], 45)
    expect(notifier.sent).toHaveLength(1)

    // 12:50 に新しい行が増えた。前の通知から 30 分より長くたっているので、すぐに知らせる。
    await reconcile([letters(2, 50)], 51)
    expect(notifier.sent).toHaveLength(2)
    expect(notifier.sent[1].subject).toBe('RAG 監視 継続: 保存できなかった監査記録')
    expect(notifier.sent[1].text).toContain('件数: 直近 24 時間に 2 件')

    // 12:55 にも増えた。前の通知から 30 分たつまでは待つ。
    await reconcile([letters(3, 55)], 56)
    expect(notifier.sent).toHaveLength(2)
    await reconcile([letters(3, 55)], 81)
    expect(notifier.sent).toHaveLength(3)

    // そのあとは、新しい行が増えるまで知らせない。
    await reconcile([letters(3, 55)], 150)
    expect(notifier.sent).toHaveLength(3)
  })

  it('段階が上がったときは、30 分を待たずに知らせる', async () => {
    const budget = (level: Finding['level'], count: string): Finding => ({ key: 'ledger-B/budget', level, target: '予算の消費（台帳 B）', count, lookAt: '使用額を確かめてください。', repeat: false })
    await reconcile([budget('info', '月の予算の 70.0%')])
    await reconcile([budget('info', '月の予算の 80.0%')], 60)
    await reconcile([budget('warning', '月の予算の 90.0%')], 61)
    await reconcile([budget('warning', '月の予算の 95.0%')], 200)
    await reconcile([budget('critical', '月の予算の 100.0%')], 201)

    expect(notifier.sent.map(notification => notification.text.split('\n')[0])).toEqual([
      'RAG の監視からお知らせします。',
      'RAG の監視が、注意が必要な状態を見つけました。',
      'RAG の監視が、重大な異常を見つけました。',
    ])
    expect(notifier.sent[2].text).toContain('件数: 月の予算の 100.0%')
    expect((await alertRows())[0]).toMatchObject({ level: 'critical', first_seen: NOW.toISOString(), last_notified: later(201 * MINUTE).toISOString() })
  })

  it('段階が上がったことを知らせる通知が届かなかったときは、次の確認でもう一度送る', async () => {
    const budget = (level: Finding['level']): Finding => ({ key: 'ledger-B/budget', level, target: '予算の消費（台帳 B）', count: '-', lookAt: '-', repeat: false })
    await reconcile([budget('info')])
    notifier.failing = true
    await reconcile([budget('warning')], 1)
    expect((await alertRows())[0].level).toBe('info')

    notifier.failing = false
    await reconcile([budget('warning')], 2)

    expect(notifier.sent).toHaveLength(2)
    expect((await alertRows())[0].level).toBe('warning')
  })
})

describe('異常が見つからなくなったとき', () => {
  it('解消を 1 回だけ知らせて、行に解消の時刻を入れる', async () => {
    await reconcile([backlog])
    await reconcile([], 12)
    await reconcile([], 13)

    expect(notifier.sent).toHaveLength(2)
    expect(notifier.sent[1]).toEqual({
      subject: 'RAG 監視 解消: 監査の滞留（台帳 A）',
      text: [
        'RAG の監視が見つけた重大な異常は、解消しました。',
        '',
        '対象: 監査の滞留（台帳 A）',
        '時刻（UTC）: 2026-12-24 12:12（最初に見つけた時刻は 2026-12-24 12:00）',
      ].join('\n'),
    })
    expect((await alertRows())[0]).toMatchObject({ resolved_at: later(12 * MINUTE).toISOString(), last_seen: NOW.toISOString() })
  })

  it('解消の通知が届かなかったときは、解消したことにせず、次の確認でもう一度送る', async () => {
    await reconcile([backlog])
    notifier.failing = true
    await reconcile([], 5)
    expect((await alertRows())[0].resolved_at).toBeNull()

    notifier.failing = false
    await reconcile([], 6)

    expect(notifier.subjects).toEqual(['RAG 監視 発生: 監査の滞留（台帳 A）', 'RAG 監視 解消: 監査の滞留（台帳 A）'])
    expect((await alertRows())[0].resolved_at).toBe(later(6 * MINUTE).toISOString())
  })

  it('発生を知らせる前に解消した異常は、解消も知らせない', async () => {
    notifier.failing = true
    await reconcile([backlog])
    notifier.failing = false
    await reconcile([], 1)

    expect(notifier.sent).toEqual([])
    expect((await alertRows())[0].resolved_at).toBe(later(MINUTE).toISOString())
  })

  it('解消したあとで同じ異常を見つけたら、新しい異常として知らせる', async () => {
    await reconcile([backlog])
    await reconcile([], 5)
    await reconcile([backlog], 9)

    expect(notifier.subjects).toEqual(['RAG 監視 発生: 監査の滞留（台帳 A）', 'RAG 監視 解消: 監査の滞留（台帳 A）', 'RAG 監視 発生: 監査の滞留（台帳 A）'])
    expect(await alertRows()).toHaveLength(1)
    expect((await alertRows())[0]).toMatchObject({ first_seen: later(9 * MINUTE).toISOString(), last_notified: later(9 * MINUTE).toISOString(), resolved_at: null })
  })

  it('状態を読めなかった台帳の異常は、解消したと見なさない', async () => {
    const unknown: Finding = { key: 'ledger-B/unknown', level: 'warning', target: '費用が不明の質問（台帳 B）', count: '1 件', lookAt: '-', repeat: true }
    await reconcile([backlog, unknown])

    // 台帳 A を読めなかった。台帳 B の異常は、見つからなくなったので解消する。
    await reconcile([], 1, ['ledger-A/'])

    expect(notifier.subjects).toEqual(['RAG 監視 発生: 監査の滞留（台帳 A）', 'RAG 監視 発生: 費用が不明の質問（台帳 B）', 'RAG 監視 解消: 費用が不明の質問（台帳 B）'])
    const rows = await alertRows()
    expect(rows.find(row => row.key === 'ledger-A/audit_backlog')?.resolved_at).toBeNull()
    expect(rows.find(row => row.key === 'ledger-B/unknown')?.resolved_at).toBe(later(MINUTE).toISOString())
  })
})
