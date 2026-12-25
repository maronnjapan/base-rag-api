import { DurableObject } from 'cloudflare:workers'
import { REPLAY_MIN_TTL_SECONDS, type ReplayRpc } from '../../shared/contracts.ts'

/** キーの長さの上限。これより長いキーは、例外を投げて断る。 */
const MAX_KEY_LENGTH = 512

/** 期限の切れたキーを消す間隔。キーを覚えておく時間の下限と同じにする。 */
const PURGE_INTERVAL_MS = REPLAY_MIN_TTL_SECONDS * 1000

/**
 * DPoP proof を 1 回だけ受け付けるための、使用済みのキーの記録。
 *
 * キーは、API Worker が proof の検証先、鍵、`jti` から作った値である。この Durable Object は、キーの中身を解釈しない。
 * 覚えているキーがある間は、アラームが一定の間隔で、期限の切れたキーを消す。
 */
export class Replay extends DurableObject<Env> implements ReplayRpc {
  /** テストが差し替える時計。インスタンスのプロパティは RPC では読み書きできない。 */
  clock: () => number = Date.now

  private readonly sql: SqlStorage
  /** このインスタンスが、キーを消すアラームを設定したかどうか。 */
  private alarmSet = false

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, keep_until INTEGER NOT NULL) WITHOUT ROWID')
  }

  async consume(key: string, expiresAt: number): Promise<boolean> {
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) throw new TypeError('key is not valid')
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) throw new TypeError('expiresAt is not valid')

    const now = this.clock()
    const nowSeconds = Math.floor(now / 1000)
    const keepUntil = Math.max(Math.ceil(expiresAt), nowSeconds + REPLAY_MIN_TTL_SECONDS)
    // キーがなければ入れる処理を、1 つの SQL 文で済ませる。期限が切れてまだ消されていないキーは、覚えていないものとして入れ直す。
    const fresh = this.sql.exec(
      `INSERT INTO seen (key, keep_until) VALUES (?, ?)
        ON CONFLICT (key) DO UPDATE SET keep_until = excluded.keep_until WHERE seen.keep_until <= ?
        RETURNING key`,
      key, keepUntil, nowSeconds,
    ).toArray().length > 0

    if (!this.alarmSet) {
      this.alarmSet = true
      await this.ctx.storage.setAlarm(now + PURGE_INTERVAL_MS)
    }
    return fresh
  }

  async alarm(): Promise<void> {
    const now = this.clock()
    this.sql.exec('DELETE FROM seen WHERE keep_until <= ?', Math.floor(now / 1000))
    const { remaining } = this.sql.exec<{ remaining: number }>('SELECT COUNT(*) AS remaining FROM seen').one()
    this.alarmSet = remaining > 0
    if (this.alarmSet) await this.ctx.storage.setAlarm(now + PURGE_INTERVAL_MS)
  }
}
