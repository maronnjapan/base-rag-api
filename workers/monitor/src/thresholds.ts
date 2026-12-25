import { QUOTA } from '../../shared/contracts.ts'

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE

/**
 * 当番に知らせる条件。
 *
 * 値は、設計書（docs/Cloudflare本番設計/10-11_障害の検知と復旧.md）の初期条件である。
 * 条件を変えるときは、この 1 か所を変える。
 */
export const THRESHOLDS = {
  /** 月の予算のうち、確定した金額と確保した金額の合計が占める割合。低い順に並べる。 */
  budget: [
    { ratio: 0.7, level: 'info' },
    { ratio: 0.9, level: 'warning' },
    { ratio: 1, level: 'critical' },
  ],
  /** 受け取りの確認が届いていない監査記録のうち、いちばん古いものの経過時間。これを超えると知らせる。 */
  auditBacklogMs: 5 * MINUTE,
  /** 回答の失敗。`windowMs` の間の質問が `minQuestions` 件以上あり、失敗の割合が `rate` を超えると知らせる。 */
  failureRate: { windowMs: 5 * MINUTE, minQuestions: 100, rate: 0.02 },
  /**
   * 回答の遅延。`windowMs` の間の所要時間の 95 パーセンタイルが `p95Ms` を超えると知らせる。
   * 回答が `minSamples` 件より少ないときは判定しない。件数が少ないと、遅い回答が 1 件あるだけで条件に当てはまるためである。
   */
  latency: { windowMs: 10 * MINUTE, p95Ms: 15_000, minSamples: 20 },
  /** 署名の拒否。`windowMs` の間の件数が `minCount` 以上で、`compareAgoMs` 前の同じ長さの時間の `ratio` 倍以上なら知らせる。 */
  signatureRejections: { windowMs: 5 * MINUTE, minCount: 50, ratio: 3, compareAgoMs: HOUR },
  /** 権限違反。`windowMs` の間に 1 件でもあれば知らせる。 */
  scopeViolation: { windowMs: HOUR },
  /** 保存できなかった監査記録。`windowMs` の間に 1 件でもあれば知らせる。 */
  deadLetters: { windowMs: 24 * HOUR },
  /** 予約した金額を超えた精算。`windowMs` の間に、`amountMicroUsd` を超える精算が 1 件でもあれば知らせる。 */
  overReservation: { windowMs: HOUR, amountMicroUsd: QUOTA.reservationMicroUsd },
  /** 定期試験。`consecutiveFailures` 回続けて失敗すると知らせる。1 回の試験は `timeoutMs` で打ち切る。 */
  probe: { consecutiveFailures: 2, timeoutMs: 45_000 },
  /** 異常が続いている間、通知をくり返す間隔。 */
  renotifyMs: 30 * MINUTE,
} as const
