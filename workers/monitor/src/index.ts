import type { LedgerReaderRpc } from '../../shared/contracts.ts'
import { runChecks, runProbeJob } from './jobs.ts'
import { channelsOf, deliver } from './notify.ts'
import { CRON_PROBE } from './schedule.ts'
import { THRESHOLDS } from './thresholds.ts'

/**
 * Monitor Worker。
 *
 * 1 分ごとに異常を探して当番に知らせ、15 分ごとに、トークンの取得から回答までを試験する。
 * 外から届く URL は持たないので、`fetch` は定義しない。
 */
export default {
  async scheduled(controller, env) {
    const job = controller.cron === CRON_PROBE ? 'probe' : 'checks'
    try {
      if (job === 'probe') await probe(controller.scheduledTime, env)
      else await checks(env)
    } catch (error) {
      // 監査用 D1 を読み書きできないときに、ここに来る。ログに残してから投げ直し、呼び出しの結果も失敗にする。
      const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      console.error(JSON.stringify({ event: 'monitor.job_failed', job, error: text.slice(0, 300) }))
      throw error
    }
  },
} satisfies ExportedHandler<Env>

function probe(scheduledTime: number, env: Env): Promise<unknown> {
  return runProbeJob({
    db: env.AUDIT_DB,
    config: {
      issuer: env.ISSUER,
      apiUrl: env.API_URL,
      apiAudience: env.API_AUDIENCE,
      clientId: env.PROBE_CLIENT_ID,
      clientSecret: env.PROBE_CLIENT_SECRET ?? '',
      query: env.PROBE_QUERY,
    },
    fetch: (url, init) => fetch(url, init),
    timeoutMs: THRESHOLDS.probe.timeoutMs,
    scheduledTime,
    now: new Date(),
  })
}

function checks(env: Env): Promise<void> {
  const channels = channelsOf(env)
  return runChecks({
    db: env.AUDIT_DB,
    // 呼び出せるメソッドは contracts.ts の LedgerReaderRpc で決めている。state Worker の型は読み込まないので、ここで読み替える。
    ledgers: env.LEDGERS as unknown as LedgerReaderRpc,
    now: new Date(),
    notify: notification => deliver(channels, notification),
  })
}
