import { LEDGERS, type LedgerName } from '../../shared/contracts.ts'
import type { Quota } from './quota.ts'

/** 台帳の Durable Object の名前（`ledger-A` など）。監査記録の `source` にも同じ文字列を使う。 */
export function objectNameOf(ledger: LedgerName): string {
  return `ledger-${ledger}`
}

/** Durable Object の名前から台帳の名前を取り出す。台帳の名前でなければ `undefined` を返す。 */
export function ledgerOfObjectName(name: string | undefined): LedgerName | undefined {
  return LEDGERS.find(ledger => objectNameOf(ledger) === name)
}

/** 台帳の Durable Object を呼び出すスタブ。 */
export function quotaOf(exports: Cloudflare.Exports, ledger: LedgerName): DurableObjectStub<Quota> {
  return exports.Quota.getByName(objectNameOf(ledger))
}
