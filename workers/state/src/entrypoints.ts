import { WorkerEntrypoint } from 'cloudflare:workers'
import { isLedgerSource, LEDGERS, type AuditReceiptsRpc, type LedgerReaderRpc, type LedgerStatus } from '../../shared/contracts.ts'
import { ledgerOfObjectName, quotaOf } from './ledgers.ts'

/**
 * Audit Worker だけが呼ぶエントリーポイント。
 * Audit Worker には、台帳の Durable Object を直接呼ぶバインディングを渡さない。受け取りの確認だけを、ここから台帳に渡す。
 */
export class AuditReceipts extends WorkerEntrypoint<Env> implements AuditReceiptsRpc {
  async acknowledge(source: string, eventIds: string[]): Promise<{ acknowledged: number }> {
    // 台帳の名前でない文字列で Durable Object を作らないよう、先に確かめる。
    if (typeof source !== 'string' || !isLedgerSource(source)) throw new TypeError('source is not valid')
    return this.ctx.exports.Quota.getByName(source).acknowledge(eventIds, ledgerOfObjectName(source))
  }
}

/** Monitor Worker だけが呼ぶエントリーポイント。4 つの台帳の状態を、A から D の順に返す。 */
export class LedgerReader extends WorkerEntrypoint<Env> implements LedgerReaderRpc {
  async statuses(): Promise<LedgerStatus[]> {
    return Promise.all(LEDGERS.map(ledger => quotaOf(this.ctx.exports, ledger).status(ledger)))
  }
}
