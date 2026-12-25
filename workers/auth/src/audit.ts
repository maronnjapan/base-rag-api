import { auditBudget, newEventId, sealAuditEvent } from '../../shared/audit.ts'
import type { AuditEvent, AuditEventName } from '../../shared/contracts.ts'
import type { AuthEnv } from './env.ts'

/** 認可の記録に書く項目。トークン、認可コード、パスワード、利用者 ID は書かない。 */
export type AuthAuditFields = Pick<AuditEvent, 'request_id' | 'outcome' | 'reason' | 'actor_ref' | 'grant_ref' | 'client_id' | 'grant_type' | 'binding' | 'http_status'>

export type AuthAudit = (event: AuditEventName, fields: AuthAuditFields) => Promise<void>

/** 認証を通っていない送信者でも起こせる記録。Queue に送る件数を抑える。 */
const REJECTIONS: ReadonlySet<AuditEventName> = new Set(['auth.login_failed', 'auth.login_blocked', 'auth.token_rejected'])
/** 拒否の記録を、Worker の実行環境 1 つが 1 分に Queue へ送る件数の上限。 */
const REJECTIONS_PER_MINUTE = 60

/**
 * ログインと、トークンの発行・拒否・失効を記録する関数を返す。
 *
 * 記録は Workers Logs に出し、監査用の Queue があれば、そこにも送る。
 * Queue への送信に失敗しても、認可の処理は止めない。失敗は Workers Logs に残る。
 */
export function authAuditOf(env: Pick<AuthEnv, 'AUDIT_QUEUE'>): AuthAudit {
  const budget = auditBudget(REJECTIONS_PER_MINUTE)
  return async (event, fields) => {
    const sealed = await sealAuditEvent({ event_id: newEventId(), ts: new Date().toISOString(), source: 'auth', seq: 0, event, ...fields })
    console.log(JSON.stringify(sealed))
    if (!env.AUDIT_QUEUE || (REJECTIONS.has(event) && !budget())) return
    try {
      await env.AUDIT_QUEUE.send(sealed)
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit.send_failed', event_id: sealed.event_id, message: String(error) }))
    }
  }
}
