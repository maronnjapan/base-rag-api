import type { AuditEvent, AuditEventName, QUOTA } from '../../../shared/contracts.ts'

/** 台帳の上限と期限。本番では `QUOTA` の値を使う。テストは、小さい値に差し替えて上限を確かめる。 */
export type QuotaLimits = { readonly [Name in keyof typeof QUOTA]: number }

/** 監査記録の項目のうち、状態の変化ごとに決める項目。ID、時刻、送信元、連番は、保存するときに付く。 */
export type AuditFields = Pick<
  AuditEvent,
  'request_id' | 'operation_id' | 'stage' | 'outcome' | 'reason' | 'amount_microusd' | 'price_version' | 'actor_ref' | 'model' | 'operator'
>

/** 台帳の処理が、1 つのトランザクションの中で使う値。 */
export interface LedgerTx {
  sql: SqlStorage
  /** 処理を始めた時刻（Unix epoch ミリ秒）。1 つのトランザクションの中では、同じ時刻を使う。 */
  now: number
  limits: QuotaLimits
  /** 監査記録を、状態の変更と同じトランザクションで保存する。 */
  audit(event: AuditEventName, fields: AuditFields): void
}
