import { createScheduledController } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index.ts'
import { CRON_CHECKS, CRON_PROBE } from '../src/schedule.ts'
import { alertRows, probeRows, resetDatabase } from './support.ts'

beforeEach(async () => {
  await resetDatabase()
  vi.restoreAllMocks()
})

describe('Worker の入口', () => {
  it('1 分ごとの Cron では、異常を探して、通知の状態を D1 に書く', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await worker.scheduled(createScheduledController({ cron: CRON_CHECKS, scheduledTime: Date.now() }), env)

    // テストでは台帳への呼び出しを外しているので、台帳を読めないという異常だけが見つかる。
    expect((await alertRows()).map(row => [row.key, row.level, row.resolved_at])).toEqual([['ledgers/unreadable', 'critical', null]])
    expect(await probeRows()).toEqual([])
    // 送り先を設定していないので、通知はログに残る。
    const events = log.mock.calls.map(call => JSON.parse(call[0] as string).event)
    expect(events).toEqual(['monitor.notify_skipped', 'monitor.alert', 'monitor.checked'])
  })

  it('15 分ごとの Cron では、定期試験をする。シークレットがなければ、試験をしない', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await worker.scheduled(createScheduledController({ cron: CRON_PROBE, scheduledTime: Date.now() }), env)

    expect(log.mock.calls.map(call => JSON.parse(call[0] as string))).toEqual([{ event: 'monitor.probe_skipped', reason: 'no_client_secret' }])
    expect(await probeRows()).toEqual([])
    expect(await alertRows()).toEqual([])
  })

  it('監査用 D1 を読めないときは、失敗をログに残して、呼び出しを失敗させる', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await env.AUDIT_DB.exec('DROP TABLE monitor_alerts')

    await expect(worker.scheduled(createScheduledController({ cron: CRON_CHECKS, scheduledTime: Date.now() }), env)).rejects.toThrow(/monitor_alerts/)

    const failed = error.mock.calls.map(call => JSON.parse(call[0] as string)).find(line => line.event === 'monitor.job_failed')
    expect(failed).toMatchObject({ event: 'monitor.job_failed', job: 'checks' })
    expect(failed.error).toContain('monitor_alerts')
  })

  it('テストでは、シークレットとメールの送信を使わない', () => {
    expect(env.PROBE_CLIENT_SECRET).toBe('')
    expect(env.ALERT_WEBHOOK_URL).toBe('')
    expect(env.ALERT_EMAIL).toBeUndefined()
    expect(env.LEDGERS).toBeUndefined()
    // 質問を送る URL は、アクセストークンの宛先に /rag を付けた値である。
    expect(env.API_URL).toBe(`${env.API_AUDIENCE}/rag`)
    expect(env.PROBE_CLIENT_ID).not.toBe('')
    expect(env.PROBE_QUERY).not.toBe('')
  })
})
