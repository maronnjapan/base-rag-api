import { bindings, defineConfig, triggers } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }
import { COMPATIBILITY_DATE, stackOf } from '../shared/stack.ts'
import { CRON_CHECKS, CRON_PROBE } from './src/schedule.ts'

/** この構成は Node.js で評価されるので、環境変数を読める。 */
const environment = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}

/** 定期試験で送る質問。どの資料を登録していても答えられるように、資料を選ばない質問にしている。 */
const PROBE_QUERY = '導入の手順を教えてください。'

/**
 * Monitor Worker の構成。
 *
 * 1 分ごとに台帳と監査用 D1 を読んで異常を当番に知らせ、15 分ごとに、トークンの取得から回答までを試験する。
 */
export default defineConfig(({ mode }) => {
  const stack = stackOf()
  const { names } = stack
  const test = mode === 'test'
  // 通知のメールは、宛先と送信元の両方が決まっているときだけ使う。テストでは、環境変数があっても使わない。
  const email = !test && stack.alertEmailTo && stack.alertEmailFrom ? { to: stack.alertEmailTo, from: stack.alertEmailFrom } : undefined
  return {
    worker: {
      name: names.monitor,
      compatibilityDate: COMPATIBILITY_DATE,
      entrypoint,
      // 外から届く URL を作らない。
      workersDev: false,
      previewUrls: false,
      // ログは Workers Logs だけに残す。Worker が書いたログは、間引かずにすべて残す。
      logpush: false,
      observability: { enabled: true, logs: { enabled: true, invocationLogs: false, headSamplingRate: 1 } },
      env: {
        // Audit Worker と同じ D1。回答と監査の記録を読み、通知の状態と試験の結果を書く。
        AUDIT_DB: bindings.d1({ name: names.auditDb }),
        // 台帳の状態を読む呼び出し。テストでは state Worker が動いていないので外し、偽物を渡して確かめる。
        LEDGERS: test ? undefined : bindings.worker({ worker: names.state, exportName: 'LedgerReader' }),
        ISSUER: bindings.text(stack.issuer),
        API_URL: bindings.text(`${stack.apiAudience}/rag`),
        API_AUDIENCE: bindings.text(stack.apiAudience),
        // 定期試験に使うクライアント。認可サーバーに、Client Credentials と DPoP を使うクライアントとして登録しておく。
        PROBE_CLIENT_ID: bindings.text(environment.RAG_MONITOR_CLIENT_ID || `${stack.prefix}-monitor`),
        PROBE_QUERY: bindings.text(PROBE_QUERY),
        // テストでは Secret を使わず、空の値にする。空のときは、定期試験も Webhook への通知もしない。
        PROBE_CLIENT_SECRET: test ? bindings.text('') : bindings.secret(),
        ALERT_WEBHOOK_URL: test ? bindings.text('') : bindings.secret(),
        // メールを送れる宛先を、当番のアドレスだけに限る。
        ALERT_EMAIL: email ? bindings.sendEmail({ destinationAddress: email.to, allowedSenderAddresses: [email.from] }) : undefined,
        ALERT_EMAIL_TO: bindings.text(email?.to ?? ''),
        ALERT_EMAIL_FROM: bindings.text(email?.from ?? ''),
      },
      triggers: [triggers.scheduled({ schedule: CRON_CHECKS }), triggers.scheduled({ schedule: CRON_PROBE })],
    },
  }
})
