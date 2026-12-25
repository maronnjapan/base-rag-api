import { bindings, defineConfig, triggers } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }
import { COMPATIBILITY_DATE, stackOf } from '../shared/stack.ts'

/**
 * Audit Worker の設定。
 *
 * 監査用の Queue から記録を受け取り、D1 と R2 の両方に保存してから、送信元の台帳に受け取りを知らせる。
 */
export default defineConfig(({ mode }) => {
  const { names } = stackOf()
  return {
    worker: {
      name: names.audit,
      compatibilityDate: COMPATIBILITY_DATE,
      entrypoint,
      // 外から届く URL を作らない。
      workersDev: false,
      previewUrls: false,
      // ログは Workers Logs だけに残す。Worker が書いたログは、間引かずにすべて残す。
      logpush: false,
      observability: { enabled: true, logs: { enabled: true, invocationLogs: false, headSamplingRate: 1 } },
      env: {
        AUDIT_DB: bindings.d1({ name: names.auditDb }),
        AUDIT_BUCKET: bindings.r2({ name: names.auditBucket }),
        // 記録を受け取ったことを台帳に知らせる呼び出し。テストでは state Worker が動いていないので外し、偽物を渡して確かめる。
        RECEIPTS: mode === 'test' ? undefined : bindings.worker({ worker: names.state, exportName: 'AuditReceipts' }),
        // 受け取ったメッセージが DLQ のものかどうかを、Queue の名前で見分けるために渡す。
        DEAD_LETTER_QUEUE: bindings.text(names.auditDeadLetterQueue),
      },
      triggers: [
        // 保存できなかった記録は 60 秒後に受け取り直され、3 回くり返しても保存できなければ DLQ に移される。
        triggers.queue({ name: names.auditQueue, deadLetterQueue: names.auditDeadLetterQueue, maxBatchSize: 25, maxConcurrency: 2, maxRetries: 3, retryDelay: 60 }),
        // DLQ の先には移す場所がない。D1 と R2 が長く止まっても消えないように、再試行の回数を上限の 100 回にする。
        triggers.queue({ name: names.auditDeadLetterQueue, maxBatchSize: 10, maxConcurrency: 1, maxRetries: 100, retryDelay: 600 }),
        // 毎日 18:23（UTC）。日本時間では 3:23 で、質問が少ない時間である。
        triggers.scheduled({ schedule: '23 18 * * *' }),
      ],
    },
  }
})
