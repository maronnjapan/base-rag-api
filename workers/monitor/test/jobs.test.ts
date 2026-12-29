import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { probeModeAt, runChecks, runProbeJob, type ProbeJobDeps } from '../src/jobs.ts'
import type { ProbeConfig } from '../src/probe.ts'
import { ago, alertRows, FakeNotifier, later, ledgersWith, MINUTE, NOW, probeRows, resetDatabase, seedEvents } from './support.ts'

beforeEach(async () => {
  await resetDatabase()
  vi.restoreAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const config: ProbeConfig = {
  issuer: 'https://auth.example.com',
  apiUrl: 'https://rag-api.example.com/rag',
  apiAudience: 'https://rag-api.example.com',
  clientId: 'rag-monitor',
  clientSecret: 'probe-secret',
  query: '導入の手順を教えてください。',
}

/** トークンを発行し、質問に答えるサーバーの代わり。`apiStatus` を変えると、API が失敗する。 */
function servers(apiStatus = 200) {
  const requests: { url: string; body: string }[] = []
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    requests.push({ url, body: String(init.body) })
    if (url === 'https://auth.example.com/token') return Response.json({ access_token: 'access-token', token_type: 'DPoP' })
    if (apiStatus !== 200) return Response.json({ error: 'temporarily_unavailable' }, { status: apiStatus })
    const { stream } = JSON.parse(String(init.body)) as { stream: boolean }
    return stream ? new Response('event: result\ndata: {"answer":"a"}\n\n') : Response.json({ answer: 'a' })
  }
  return { requests, fetch }
}

function probeDeps(overrides: Partial<ProbeJobDeps> = {}): ProbeJobDeps {
  return { db: env.AUDIT_DB, config, fetch: servers().fetch, timeoutMs: 5_000, scheduledTime: NOW.getTime(), now: NOW, ...overrides }
}

describe('15 分ごとの定期試験', () => {
  it('結果を monitor_probes に 1 行残す', async () => {
    const result = await runProbeJob(probeDeps())

    expect(result).toMatchObject({ ok: true })
    const rows = await probeRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ ts: NOW.toISOString(), ok: 1, http_status: 200, stage: null, reason: null })
    expect(rows[0].elapsed_ms).toBeGreaterThanOrEqual(0)
  })

  it('失敗したときは、止まった段階と理由のコードを残す', async () => {
    await runProbeJob(probeDeps({ fetch: servers(503).fetch }))

    expect((await probeRows())[0]).toMatchObject({ ok: 0, http_status: 503, stage: 'api', reason: 'temporarily_unavailable' })
  })

  it('試験のたびに、JSON の応答と SSE の応答を入れ替える', async () => {
    const quarter = 15 * MINUTE
    expect([0, 1, 2, 3].map(slot => probeModeAt(NOW.getTime() + slot * quarter))).toEqual(['json', 'sse', 'json', 'sse'])

    const { requests, fetch } = servers()
    await runProbeJob(probeDeps({ fetch }))
    await runProbeJob(probeDeps({ fetch, scheduledTime: NOW.getTime() + quarter, now: later(quarter) }))

    expect((await probeRows()).map(row => [row.mode, row.ok])).toEqual([['json', 1], ['sse', 1]])
    expect(requests.filter(request => request.url === config.apiUrl).map(request => JSON.parse(request.body).stream)).toEqual([false, true])
  })

  it('クライアントのシークレットが空のときは、試験をせずに、ログを 1 行だけ残す', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const { requests, fetch } = servers()

    expect(await runProbeJob(probeDeps({ fetch, config: { ...config, clientSecret: '' } }))).toBeNull()

    expect(requests).toEqual([])
    expect(await probeRows()).toEqual([])
    expect(log.mock.calls.map(call => JSON.parse(call[0] as string))).toEqual([{ event: 'monitor.probe_skipped', reason: 'no_client_secret' }])
  })

  it('ログに、シークレットとトークンを残さない', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await runProbeJob(probeDeps())
    await runProbeJob(probeDeps({ fetch: servers(500).fetch, now: later(15 * MINUTE) }))

    const logged = [...log.mock.calls, ...error.mock.calls].map(call => String(call[0])).join('\n')
    expect(logged).toContain('"event":"monitor.probe"')
    expect(logged).not.toContain('probe-secret')
    expect(logged).not.toContain('access-token')
  })
})

describe('1 分ごとの確認', () => {
  it('台帳と D1 から見つけた異常を、まとめて知らせる', async () => {
    const notifier = new FakeNotifier()
    await seedEvents([{ event: 'api.rejected', ts: ago(MINUTE), reason: 'scope_violation' }])

    await runChecks({ db: env.AUDIT_DB, ledgers: ledgersWith({ B: { unknown: 1 } }), now: NOW, notify: notifier.notify })

    expect(notifier.subjects.sort()).toEqual(['RAG 監視 発生: 権限違反', 'RAG 監視 発生: 費用が不明の質問（台帳 B）'])
    expect((await alertRows()).map(row => [row.key, row.level, row.resolved_at])).toEqual([
      ['access/scope_violation', 'critical', null],
      ['ledger-B/unknown', 'warning', null],
    ])
  })

  it('異常がなければ、何も知らせない', async () => {
    const notifier = new FakeNotifier()

    await runChecks({ db: env.AUDIT_DB, ledgers: ledgersWith(), now: NOW, notify: notifier.notify })

    expect(notifier.sent).toEqual([])
    expect(await alertRows()).toEqual([])
  })

  it('定期試験が 2 回続けて失敗すると知らせ、成功すると解消を知らせる', async () => {
    const notifier = new FakeNotifier()
    const check = (now: Date) => runChecks({ db: env.AUDIT_DB, ledgers: ledgersWith(), now, notify: notifier.notify })
    const quarter = 15 * MINUTE

    await runProbeJob(probeDeps({ fetch: servers(503).fetch }))
    await check(later(MINUTE))
    expect(notifier.sent).toEqual([])

    await runProbeJob(probeDeps({ fetch: servers(503).fetch, scheduledTime: NOW.getTime() + quarter, now: later(quarter) }))
    await check(later(quarter + MINUTE))
    expect(notifier.subjects).toEqual(['RAG 監視 発生: 定期試験の失敗'])
    expect(notifier.sent[0].text).toContain('件数: 2 回続けて失敗（最後の試験は、段階が api、理由が temporarily_unavailable）')

    await runProbeJob(probeDeps({ scheduledTime: NOW.getTime() + 2 * quarter, now: later(2 * quarter) }))
    await check(later(2 * quarter + MINUTE))
    expect(notifier.subjects).toEqual(['RAG 監視 発生: 定期試験の失敗', 'RAG 監視 解消: 定期試験の失敗'])
  })

  it('台帳を読めない間は、その台帳の異常を解消したことにしない', async () => {
    const notifier = new FakeNotifier()
    await runChecks({ db: env.AUDIT_DB, ledgers: ledgersWith({ A: { auditPending: 4, auditOldestPendingMs: 6 * MINUTE } }), now: NOW, notify: notifier.notify })

    await runChecks({ db: env.AUDIT_DB, ledgers: { statuses: async () => { throw new Error('state worker is down') } }, now: later(MINUTE), notify: notifier.notify })

    expect(notifier.subjects).toEqual(['RAG 監視 発生: 監査の滞留（台帳 A）', 'RAG 監視 発生: 状態を読めない台帳（台帳 A、B、C、D）'])
    expect((await alertRows()).map(row => [row.key, row.resolved_at])).toEqual([['ledger-A/audit_backlog', null], ['ledgers/unreadable', null]])

    // 台帳を読めるようになり、滞留もなくなった。
    await runChecks({ db: env.AUDIT_DB, ledgers: ledgersWith(), now: later(2 * MINUTE), notify: notifier.notify })

    expect(notifier.subjects.slice(2).sort()).toEqual(['RAG 監視 解消: 状態を読めない台帳（台帳 A、B、C、D）', 'RAG 監視 解消: 監査の滞留（台帳 A）'])
  })
})
