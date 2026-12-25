import type { LedgerReaderRpc } from '../../shared/contracts.ts'
import { reconcileAlerts } from './alerts.ts'
import { checkLedgers, checkRecords } from './checks.ts'
import type { Notification } from './notify.ts'
import { runProbe, type ProbeConfig, type ProbeDeps, type ProbeMode, type ProbeResult } from './probe.ts'

/** 定期処理が外に頼るもの。テストでは、偽物に差し替える。 */
export interface ChecksDeps {
  db: D1Database
  ledgers: LedgerReaderRpc
  now: Date
  /** 通知を送る。届いたら true を返す。 */
  notify(notification: Notification): Promise<boolean>
}

/** 1 分ごとの確認。異常を探し、必要なものを当番に知らせる。 */
export async function runChecks(deps: ChecksDeps): Promise<void> {
  const [ledgers, records] = await Promise.all([checkLedgers(deps.ledgers), checkRecords(deps.db, deps.now)])
  const findings = [...ledgers.findings, ...records]
  await reconcileAlerts(findings, ledgers.undetermined, deps)
  console.log(JSON.stringify({ event: 'monitor.checked', findings: findings.length }))
}

export interface ProbeJobDeps extends ProbeDeps {
  db: D1Database
  /** `clientSecret` が空のときは、試験をしない。試験用のクライアントを登録していない環境のためである。 */
  config: ProbeConfig
  /** 定期処理が予定されていた時刻（Unix epoch ミリ秒）。 */
  scheduledTime: number
  now: Date
}

const PROBE_INTERVAL_MS = 15 * 60 * 1000

/** 試験のたびに、JSON の応答と SSE の応答を入れ替える。予定の時刻から決めるので、前回の結果を読まなくてよい。 */
export function probeModeAt(scheduledTime: number): ProbeMode {
  return Math.floor(scheduledTime / PROBE_INTERVAL_MS) % 2 === 0 ? 'json' : 'sse'
}

/**
 * 15 分ごとの定期試験。結果を `monitor_probes` に 1 行ずつ残す。
 * 当番への通知は、1 分ごとの確認が、この表を読んで決める。
 */
export async function runProbeJob(deps: ProbeJobDeps): Promise<ProbeResult | null> {
  if (deps.config.clientSecret.trim() === '') {
    console.log(JSON.stringify({ event: 'monitor.probe_skipped', reason: 'no_client_secret' }))
    return null
  }
  const result = await runProbe(deps.config, probeModeAt(deps.scheduledTime), deps)
  await deps.db
    .prepare('INSERT INTO monitor_probes (ts, mode, ok, http_status, elapsed_ms, stage, reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
    .bind(deps.now.toISOString(), result.mode, result.ok ? 1 : 0, result.httpStatus, result.elapsedMs, result.stage, result.reason)
    .run()
  const line = JSON.stringify({ event: 'monitor.probe', mode: result.mode, ok: result.ok, http_status: result.httpStatus, elapsed_ms: result.elapsedMs, stage: result.stage, reason: result.reason })
  if (result.ok) console.log(line)
  else console.error(line)
  return result
}
