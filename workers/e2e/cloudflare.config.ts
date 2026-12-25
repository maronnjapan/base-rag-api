import { bindings, defineConfig, exports } from 'cf/config'
import * as entrypoint from '../state/src/index.ts' with { type: 'cf-worker' }
import { COMPATIBILITY_DATE } from '../shared/stack.ts'

/**
 * Worker をつないだテストのための構成。デプロイしない。
 *
 * state Worker のクラス（台帳、DPoP proof の記録）をそのまま動かし、Audit Worker が使う D1 と R2 を足している。
 * API Worker と Audit Worker の処理は、テストが関数として呼ぶ。
 */
export default defineConfig({
  worker: {
    name: 'rag-e2e',
    compatibilityDate: COMPATIBILITY_DATE,
    entrypoint,
    workersDev: false,
    previewUrls: false,
    exports: {
      Quota: exports.durableObject({ storage: 'sqlite' }),
      Replay: exports.durableObject({ storage: 'sqlite' }),
      LoginGuard: exports.durableObject({ storage: 'sqlite' }),
      AuditReceipts: exports.worker(),
      LedgerReader: exports.worker(),
    },
    env: {
      AUDIT_QUEUE: bindings.queue({ name: 'rag-e2e-audit' }),
      AUDIT_DB: bindings.d1({ name: 'rag-e2e-audit' }),
      AUDIT_BUCKET: bindings.r2({ name: 'rag-e2e-audit' }),
    },
  },
})
