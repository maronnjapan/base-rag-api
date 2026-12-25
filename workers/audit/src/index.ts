import type { AuditReceiptsRpc } from '../../shared/contracts.ts'
import { handleAuditBatch, handleDeadLetterBatch, type AuditDeps } from './consumer.ts'
import { runDaily } from './daily.ts'

/**
 * Audit Worker。
 *
 * 監査用の Queue と、その DLQ からメッセージを受け取る。毎日 1 回、期限を過ぎた行を消して、台帳の連番を確かめる。
 * 外から届く URL は持たないので、`fetch` は定義しない。
 */
export default {
  async queue(batch, env) {
    const deps: AuditDeps = {
      db: env.AUDIT_DB,
      bucket: env.AUDIT_BUCKET,
      // 呼び出せるメソッドは contracts.ts の AuditReceiptsRpc で決めている。state Worker の型は読み込まないので、ここで読み替える。
      receipts: env.RECEIPTS as unknown as AuditReceiptsRpc,
      now: () => new Date(),
    }
    // 2 つの Queue を同じ Worker で受け取るので、Queue の名前で処理を分ける。
    if (batch.queue === env.DEAD_LETTER_QUEUE) await handleDeadLetterBatch(batch.queue, batch.messages, deps)
    else await handleAuditBatch(batch.queue, batch.messages, deps)
  },

  async scheduled(controller, env) {
    await runDaily(env.AUDIT_DB, new Date(controller.scheduledTime))
  },
} satisfies ExportedHandler<Env>
