import { env } from 'cloudflare:workers'
import { beforeAll, describe, expect, it } from 'vitest'
import migration from '../migrations/0001_oidc_provider.sql?raw'
import { BROWSER_SESSION_MAX_AGE_SECONDS, deleteExpiredRows } from '../src/cleanup.ts'
import { SCHEMA_SQL } from '../src/oidc-provider/db/schema.js'
import { applySchema } from './support.ts'

beforeAll(applySchema)

async function count(table: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>()
  return row?.n ?? 0
}

describe('期限が切れた行の削除', () => {
  it('期限が切れた行だけを消す', async () => {
    const now = 2_000_000_000
    const insert = (sql: string, ...params: (string | number)[]) => env.DB.prepare(sql).bind(...params).run()
    await insert('INSERT INTO client_assertion_jtis (id, expired_at) VALUES (?, ?), (?, ?)', 'old', now - 1, 'new', now + 60)
    await insert("INSERT INTO codes (id, expired_at, grant_id, payload) VALUES (?, ?, 'g', '{}'), (?, ?, 'g', '{}'), (?, ?, 'g', '{}')", 'old', now - 7200, 'recent', now - 60, 'new', now + 60)
    await insert("INSERT INTO access_tokens (id, sub, exp, client_id, token_hash, payload) VALUES (?, 's', ?, 'c', 'h1', '{}'), (?, 's', ?, 'c', 'h2', '{}')", 'old', now - 7200, 'new', now + 60)
    await insert("INSERT INTO refresh_tokens (id, exp, grant_id, payload) VALUES (?, ?, 'g', '{}'), (?, ?, 'g', '{}')", 'old', now - 7200, 'new', now + 60)
    await insert('INSERT INTO browser_sessions (session_id, subject, auth_time) VALUES (?, ?, ?), (?, ?, ?)', 'old', 's', now - BROWSER_SESSION_MAX_AGE_SECONDS - 1, 'new', 's', now - 60)
    await insert('INSERT INTO browser_session_clients (session_id, client_id) VALUES (?, ?), (?, ?)', 'old', 'c', 'new', 'c')

    const deleted = await deleteExpiredRows(env.DB, now)

    expect(deleted).toMatchObject({ client_assertion_jtis: 1, codes: 1, access_tokens: 1, refresh_tokens: 1, browser_sessions: 1, browser_session_clients: 1 })
    expect(await count('client_assertion_jtis')).toBe(1)
    // 期限から 1 時間たっていない認可コードは、まだ残す。
    expect(await count('codes')).toBe(2)
    expect(await count('access_tokens')).toBe(1)
    expect(await count('refresh_tokens')).toBe(1)
    expect(await count('browser_sessions')).toBe(1)
    expect(await count('browser_session_clients')).toBe(1)
  })
})

describe('D1 のマイグレーション', () => {
  it('OP が生成したスキーマと同じ内容である', () => {
    // maronn-oidc でコードを作り直したら、db/schema.sql の差分を新しいマイグレーションとして足す。
    expect(migration.trim()).toBe(SCHEMA_SQL.trim())
  })
})
