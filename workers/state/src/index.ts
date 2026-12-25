import { LEDGERS } from '../../shared/contracts.ts'
import { handleControlBatch } from './control.ts'
import { quotaOf } from './ledgers.ts'

/**
 * state Worker。強い整合性が要る状態（予算の台帳、DPoP proof の使用済みの記録、ログインの連続失敗）を持つ。
 *
 * 外から届く URL はない。ほかの Worker は、Durable Object と名前付きエントリーポイントのバインディングで呼ぶ。
 * 運用担当者の指示は、管理用の Queue で受け取る。
 */
export { AuditReceipts, LedgerReader } from './entrypoints.ts'
export { LoginGuard } from './login-guard.ts'
export { Quota } from './quota.ts'
export { Replay } from './replay.ts'

export default {
  async queue(batch, _env, ctx) {
    await handleControlBatch(batch, ledger => quotaOf(ctx.exports, ledger))
  },

  /**
   * すべての台帳で `reconcile()` を呼ぶ。期限の点検は台帳のアラームでも動くが、アラームが動かなかった台帳を、ここで点検し直す。
   */
  async scheduled(controller, _env, ctx) {
    const results = await Promise.allSettled(LEDGERS.map(ledger => quotaOf(ctx.exports, ledger).reconcile(ledger)))
    let failed = 0
    results.forEach((result, index) => {
      const ledger = LEDGERS[index]
      if (result.status === 'fulfilled') {
        console.log(JSON.stringify({ event: 'reconcile.finished', cron: controller.cron, ledger, ...result.value }))
      } else {
        failed += 1
        console.error(JSON.stringify({ event: 'reconcile.failed', cron: controller.cron, ledger, message: String(result.reason) }))
      }
    })
    // 失敗を Cron の実行結果に残す。
    if (failed > 0) throw new Error(`reconcile failed for ${failed} ledger(s)`)
  },
} satisfies ExportedHandler<Env>
