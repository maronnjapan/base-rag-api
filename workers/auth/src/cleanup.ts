import type { D1Database } from '@cloudflare/workers-types'

/**
 * 期限が切れた行を D1 から消す。
 *
 * OP は、期限が切れた行を自分では消さない（`oidc-provider/db/schema.sql` の冒頭の説明）。
 * 消さずに置くと、D1 の行が増え続ける。Cron から 1 時間に 1 回この関数を呼ぶ。
 *
 * 認可コードとトークンは、期限から 1 時間たってから消す。
 * 使用済みの認可コードとリフレッシュトークンは、もう一度使われたことを見つけるために残してあるが、期限が切れたあとは提示されても拒否されるので、消してよい。
 */
const GRACE_SECONDS = 60 * 60

/** ブラウザーのログイン状態を残す長さ。これより前にログインした利用者は、もう一度ログインする。 */
export const BROWSER_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60

export async function deleteExpiredRows(db: D1Database, now: number = Math.floor(Date.now() / 1000)): Promise<Record<string, number>> {
  const statements: [table: string, sql: string, param: number][] = [
    // 認可リクエスト、ログインの結果などは、transactions の行と一緒に消える（外部キーの ON DELETE CASCADE）。
    ['transactions', 'DELETE FROM transactions WHERE expired_at <= ?', now],
    ['client_assertion_jtis', 'DELETE FROM client_assertion_jtis WHERE expired_at <= ?', now],
    ['codes', 'DELETE FROM codes WHERE expired_at <= ?', now - GRACE_SECONDS],
    ['refresh_tokens', 'DELETE FROM refresh_tokens WHERE exp <= ?', now - GRACE_SECONDS],
    ['access_tokens', 'DELETE FROM access_tokens WHERE exp <= ?', now - GRACE_SECONDS],
    ['pushed_authorization_requests', 'DELETE FROM pushed_authorization_requests WHERE expires_at_ms <= ?', now * 1000],
    ['browser_session_clients', 'DELETE FROM browser_session_clients WHERE session_id IN (SELECT session_id FROM browser_sessions WHERE auth_time <= ?)', now - BROWSER_SESSION_MAX_AGE_SECONDS],
    ['browser_sessions', 'DELETE FROM browser_sessions WHERE auth_time <= ?', now - BROWSER_SESSION_MAX_AGE_SECONDS],
  ]
  const deleted: Record<string, number> = {}
  for (const [table, sql, param] of statements) {
    const result = await db.prepare(sql).bind(param).run()
    deleted[table] = result.meta.changes
  }
  return deleted
}
