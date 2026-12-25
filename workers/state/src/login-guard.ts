import { DurableObject } from 'cloudflare:workers'
import { LOGIN_GUARD, type LoginGuardRpc } from '../../shared/contracts.ts'

type GuardRow = { failures: number; wait_until: number; last_failure_at: number }

const FORGET_AFTER_MS = LOGIN_GUARD.forgetAfterSeconds * 1000

/**
 * アカウントごとに、連続したログインの失敗を数える。アカウント 1 つが Durable Object 1 つに当たる。
 *
 * 失敗が `failuresBeforeWait` 回続くと、待ち時間が始まる。待ち時間は、失敗が続くたびに 2 倍になり、`maxWaitSeconds` で止まる。
 * ログインに成功すると、数えた回数は消える。最後の失敗から `forgetAfterSeconds` が過ぎたときも、アラームで消える。
 * Durable Object の名前は、Auth Worker がユーザー名から作ったハッシュである。ユーザー名は、ここには届かない。
 */
export class LoginGuard extends DurableObject<Env> implements LoginGuardRpc {
  /** テストが差し替える時計。インスタンスのプロパティは RPC では読み書きできない。 */
  clock: () => number = Date.now

  private readonly sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS guard (id INTEGER PRIMARY KEY CHECK (id = 1), failures INTEGER NOT NULL, wait_until INTEGER NOT NULL, last_failure_at INTEGER NOT NULL)',
    )
  }

  async check(): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const now = this.clock()
    const remainingMs = (this.read(now)?.wait_until ?? 0) - now
    if (remainingMs <= 0) return { allowed: true, retryAfterSeconds: 0 }
    return { allowed: false, retryAfterSeconds: Math.ceil(remainingMs / 1000) }
  }

  async recordFailure(): Promise<{ failures: number; retryAfterSeconds: number }> {
    const now = this.clock()
    const failures = (this.read(now)?.failures ?? 0) + 1
    const retryAfterSeconds = waitSecondsAfter(failures)
    this.sql.exec(
      `INSERT INTO guard (id, failures, wait_until, last_failure_at) VALUES (1, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET failures = excluded.failures, wait_until = excluded.wait_until, last_failure_at = excluded.last_failure_at`,
      failures, now + retryAfterSeconds * 1000, now,
    )
    // 最後の失敗から数え直すので、アラームも設定し直す。
    await this.ctx.storage.setAlarm(now + FORGET_AFTER_MS)
    return { failures, retryAfterSeconds }
  }

  async recordSuccess(): Promise<void> {
    this.sql.exec('DELETE FROM guard')
    await this.ctx.storage.deleteAlarm()
  }

  async alarm(): Promise<void> {
    // `read()` が、期限を過ぎた行を消す。行が残ったときは、期限に合わせてアラームを設定し直す。
    const row = this.read(this.clock())
    if (row) await this.ctx.storage.setAlarm(row.last_failure_at + FORGET_AFTER_MS)
  }

  /** 数えた回数を読む。最後の失敗から `forgetAfterSeconds` が過ぎた行は消し、数えていないものとして扱う。 */
  private read(now: number): GuardRow | undefined {
    const row = this.sql.exec<GuardRow>('SELECT failures, wait_until, last_failure_at FROM guard WHERE id = 1').toArray()[0]
    if (row && now - row.last_failure_at >= FORGET_AFTER_MS) {
      this.sql.exec('DELETE FROM guard')
      return undefined
    }
    return row
  }
}

/** 連続した失敗の回数から、待ち時間（秒）を決める。待ち時間がまだ始まらない回数では 0 を返す。 */
function waitSecondsAfter(failures: number): number {
  if (failures < LOGIN_GUARD.failuresBeforeWait) return 0
  return Math.min(LOGIN_GUARD.firstWaitSeconds * 2 ** (failures - LOGIN_GUARD.failuresBeforeWait), LOGIN_GUARD.maxWaitSeconds)
}
