import { bindings, defineConfig, exports, triggers } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }
import type { AuditEvent } from '../shared/contracts.ts'
import { COMPATIBILITY_DATE, stackOf } from '../shared/stack.ts'

/**
 * state Worker の構成。
 *
 * 名前は環境変数から決まる（`../shared/stack.ts`）。構築スクリプトが `production.env` から渡す。
 * Secret も、ほかの Worker へのバインディングも使わないので、手元の開発とテストでも同じ構成で動く。
 */
const { names } = stackOf()

export default defineConfig({
  worker: {
    name: names.state,
    compatibilityDate: COMPATIBILITY_DATE,
    entrypoint,
    // 外から届く URL を作らない。ほかの Worker は、バインディングで呼ぶ。
    workersDev: false,
    previewUrls: false,
    logpush: false,
    observability: { enabled: true, logs: { enabled: true, invocationLogs: false, headSamplingRate: 1 } },
    exports: {
      Quota: exports.durableObject({ storage: 'sqlite' }),
      Replay: exports.durableObject({ storage: 'sqlite' }),
      LoginGuard: exports.durableObject({ storage: 'sqlite' }),
      AuditReceipts: exports.worker(),
      LedgerReader: exports.worker(),
    },
    env: {
      // 台帳が監査記録を送る Queue。メッセージ 1 件が、監査記録 1 件である。
      AUDIT_QUEUE: bindings.queue<AuditEvent>({ name: names.auditQueue }),
    },
    triggers: [
      // 運用の指示は件数が少なく、受付の停止のように急ぐものがある。少ない件数を、長く待たずに、1 つずつ処理する。
      triggers.queue({ name: names.controlQueue, maxBatchSize: 5, maxBatchTimeout: 1, maxConcurrency: 1, maxRetries: 3, retryDelay: 10 }),
      // 5 分ごとに、すべての台帳で期限を点検する。
      triggers.scheduled({ schedule: '*/5 * * * *' }),
    ],
  },
})
