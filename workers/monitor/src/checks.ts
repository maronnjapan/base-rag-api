import { LEDGERS, MICRO_USD, type LedgerName, type LedgerReaderRpc, type LedgerStatus } from '../../shared/contracts.ts'
import { THRESHOLDS } from './thresholds.ts'

/**
 * 当番に知らせる異常を探す。
 *
 * 台帳の状態は state Worker から、回答と監査の記録は監査用 D1 から読む。条件は thresholds.ts にある。
 * 通知に書く文には、秘密の値と、利用者を表す値を入れない。
 */

export type Level = 'info' | 'warning' | 'critical'

/** 見つかった異常 1 件。 */
export interface Finding {
  /** 異常を見分ける名前。同じ異常は、何度見つけても同じ名前になる。 */
  key: string
  level: Level
  /** 通知の「対象」に書く、異常の名前と範囲。 */
  target: string
  /** 通知の「件数」に書く内容。 */
  count: string
  /** 通知の「調べる場所」に書く文。 */
  lookAt: string
  /** 異常が続いている間、通知を 30 分おきにくり返すかどうか。 */
  repeat: boolean
  /**
   * 条件に当てはまった記録のうち、いちばん新しいものの時刻。
   * 通知をくり返さない異常でも、前の通知より新しい記録があれば、もう一度知らせる。
   */
  latestAt?: string
}

export interface LedgerCheck {
  findings: Finding[]
  /** 状態を読めなかった台帳の、異常の名前の先頭。この先頭を持つ異常は、解消したかどうかを判定できない。 */
  undetermined: string[]
}

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE

const percent = (ratio: number) => `${(ratio * 100).toFixed(1)}%`
const usd = (microUsd: number, digits = 2) => `${(microUsd / MICRO_USD).toFixed(digits)} USD`
const span = (ms: number) => (ms % HOUR === 0 ? `${ms / HOUR} 時間` : `${ms / MINUTE} 分`)
const since = (now: Date, ms: number) => new Date(now.getTime() - ms).toISOString()

/** 予算の段階ごとの、費用の担当者が最初にすること。 */
const BUDGET_ACTIONS: Record<Level, string> = {
  info: '残りの日数と 1 日ごとの使用額から、月末の使用額を予測してください。',
  warning: '新しい受付を減らし、確定していない金額を調べてください。',
  critical: 'この台帳は、新しい予約を受け付けていません。予約済みの質問の精算が続いていることを確かめてください。',
}

// ---------------------------------------------------------------------------
// 台帳の状態から分かる異常
// ---------------------------------------------------------------------------

export async function checkLedgers(reader: LedgerReaderRpc): Promise<LedgerCheck> {
  let statuses: LedgerStatus[] = []
  try {
    statuses = await reader.statuses()
  } catch (error) {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    console.error(JSON.stringify({ event: 'monitor.ledgers_unreadable', error: text.slice(0, 200) }))
  }

  const findings: Finding[] = []
  const unreadable: LedgerName[] = []
  for (const ledger of LEDGERS) {
    const status = statuses.find(item => item.ledger === ledger)
    if (status) findings.push(...ledgerFindings(status))
    else unreadable.push(ledger)
  }
  if (unreadable.length > 0) {
    findings.push({
      key: 'ledgers/unreadable',
      level: 'critical',
      target: `状態を読めない台帳（台帳 ${unreadable.join('、')}）`,
      count: `${unreadable.length} 台帳`,
      lookAt: 'state Worker のログを確かめてください。状態を読めない間は、その台帳の予算、監査の滞留、停止を監視できません。',
      repeat: true,
    })
  }
  return { findings, undetermined: unreadable.map(ledger => `ledger-${ledger}/`) }
}

function ledgerFindings(status: LedgerStatus): Finding[] {
  const source = `ledger-${status.ledger}`
  const label = `台帳 ${status.ledger}`
  const findings: Finding[] = []

  const used = status.settledMicroUsd + status.heldMicroUsd
  const ratio = status.monthlyBudgetMicroUsd > 0 ? used / status.monthlyBudgetMicroUsd : 0
  const step = THRESHOLDS.budget.findLast(item => ratio >= item.ratio)
  if (step) {
    findings.push({
      key: `${source}/budget`,
      level: step.level,
      target: `予算の消費（${label}）`,
      count: `月の予算の ${percent(ratio)}（${usd(used)} / ${usd(status.monthlyBudgetMicroUsd)}）`,
      lookAt: BUDGET_ACTIONS[step.level],
      // 月が変わるまで続くので、段階が上がったときだけ知らせる。
      repeat: false,
    })
  }

  if (status.auditOldestPendingMs !== null && status.auditOldestPendingMs > THRESHOLDS.auditBacklogMs) {
    findings.push({
      key: `${source}/audit_backlog`,
      level: 'critical',
      target: `監査の滞留（${label}）`,
      count: `未確認 ${status.auditPending} 件、最も古い記録は ${Math.floor(status.auditOldestPendingMs / MINUTE)} 分前`,
      lookAt: 'Audit Worker のログで event が audit.store_failed の行を確かめ、監査用 D1 と R2 に書き込めるかを調べてください。台帳と保存先の件数の差も確かめてください。15 分を超えると、この台帳は新しい予約を止めます。',
      repeat: true,
    })
  }

  if (status.unknown > 0) {
    findings.push({
      key: `${source}/unknown`,
      level: 'warning',
      target: `費用が不明の質問（${label}）`,
      count: `${status.unknown} 件`,
      lookAt: `監査用 D1 の audit_events で、source が ${source}、event が quota.unknown の行から操作 ID と時刻を調べ、AI Gateway の記録と、TypeSafe AI と Anthropic の管理画面にある使用量を照らし合わせてください。金額が分かったら、管理用の Queue に resolve_unknown を送って精算してください。`,
      repeat: true,
    })
  }

  for (const stop of status.stops) {
    findings.push({
      key: `${source}/stop/${stop.scope}`,
      level: 'info',
      target: stop.scope === 'intake' ? `受付の停止（${label}）` : `モデルの呼び出しの停止（${label}、${stop.scope.slice('model:'.length)}）`,
      count: '1 件',
      lookAt: `停止した理由は、監査用 D1 の audit_events で、source が ${source}、event が admin.stop_set の行を確かめてください。`,
      // 担当者が決めて止めた状態なので、1 回だけ知らせる。
      repeat: false,
    })
  }

  return findings
}

// ---------------------------------------------------------------------------
// 監査用 D1 の記録から分かる異常
// ---------------------------------------------------------------------------

export async function checkRecords(db: D1Database, now: Date): Promise<Finding[]> {
  const found = await Promise.all([
    failureRate(db, now),
    latency(db, now),
    signatureRejections(db, now),
    scopeViolations(db, now),
    deadLetters(db, now),
    sequenceGaps(db),
    overReservation(db, now),
    probeFailures(db),
  ])
  return found.flat()
}

/**
 * 失敗率の計算に入れない質問。設計書は、契約の上限を超えた質問を集計の対象から除くと決めている。
 * 利用者ごとの上限（名前が actor_ で始まる）で断った質問と、同じ Idempotency-Key で送り直されて実行しなかった質問が当てはまる。
 */
const NOT_COUNTED = `(COALESCE(outcome, '') = 'duplicate' OR (COALESCE(outcome, '') = 'limited' AND COALESCE(reason, '') GLOB 'actor_*'))`

/** 回答失敗の増加。資料が不足していたという回答（insufficient）は、成功に数える。 */
async function failureRate(db: D1Database, now: Date): Promise<Finding[]> {
  const { windowMs, minQuestions, rate } = THRESHOLDS.failureRate
  const row = await db
    .prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN outcome IN ('completed', 'insufficient') THEN 0 ELSE 1 END), 0) AS failed FROM audit_events WHERE event = 'api.finished' AND ts >= ?1 AND NOT ${NOT_COUNTED}`)
    .bind(since(now, windowMs))
    .first<{ total: number; failed: number }>()
  const total = row?.total ?? 0
  const failed = row?.failed ?? 0
  if (total < minQuestions || failed / total <= rate) return []
  return [{
    key: 'answers/failure_rate',
    level: 'critical',
    target: '回答失敗の増加',
    count: `直近 ${span(windowMs)}の質問 ${total} 件のうち、失敗 ${failed} 件（${percent(failed / total)}）`,
    lookAt: '監査用 D1 の audit_events で、event が api.finished の行を stage、reason、release ごとに数え、失敗した工程、公開した版、依存先を確かめてください。',
    repeat: true,
  }]
}

/**
 * 回答の遅延。回答を返し終えた質問の、受付から最後の結果までの時間を見る。失敗した質問は、回答失敗の増加で知らせる。
 * 95 パーセンタイルは、小さい順に並べて、件数の 95% に当たる順位の値である。
 */
async function latency(db: D1Database, now: Date): Promise<Finding[]> {
  const { windowMs, p95Ms, minSamples } = THRESHOLDS.latency
  const row = await db
    .prepare(`WITH recent AS (SELECT elapsed_ms, ROW_NUMBER() OVER (ORDER BY elapsed_ms) AS position, COUNT(*) OVER () AS total FROM audit_events WHERE event = 'api.finished' AND ts >= ?1 AND outcome IN ('completed', 'insufficient') AND elapsed_ms IS NOT NULL) SELECT elapsed_ms AS p95, total FROM recent WHERE position = (total * 95 + 99) / 100`)
    .bind(since(now, windowMs))
    .first<{ p95: number; total: number }>()
  if (!row || row.total < minSamples || row.p95 <= p95Ms) return []
  return [{
    key: 'answers/latency',
    level: 'warning',
    target: '回答の遅延',
    count: `直近 ${span(windowMs)}の回答 ${row.total} 件で、所要時間の 95 パーセンタイルは ${(row.p95 / 1000).toFixed(1)} 秒`,
    lookAt: '監査用 D1 の audit_events で、event が api.finished の行の stage、first_delivery_ms、elapsed_ms から、検索と生成のどちらに時間がかかったかを調べてください。',
    repeat: true,
  }]
}

/**
 * 署名拒否の急増。API が送信者の証明かトークンを理由に断った件数と、認可サーバーが proof かクライアント認証を理由に断った件数を合わせる。
 * 通常の件数には、1 時間前の同じ長さの時間の件数を使う。
 */
async function signatureRejections(db: D1Database, now: Date): Promise<Finding[]> {
  const { windowMs, minCount, ratio, compareAgoMs } = THRESHOLDS.signatureRejections
  const statement = db.prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE ts >= ?1 AND ts < ?2 AND ((event = 'api.rejected' AND (reason GLOB 'dpop_*' OR reason GLOB 'mtls_*' OR reason GLOB 'token_*')) OR (event = 'auth.token_rejected' AND reason IN ('invalid_dpop_proof', 'invalid_client')))`)
  const [current, previous] = (await db.batch<{ count: number }>([
    statement.bind(since(now, windowMs), now.toISOString()),
    statement.bind(since(now, compareAgoMs + windowMs), since(now, compareAgoMs)),
  ])).map(result => result.results[0]?.count ?? 0)
  // 1 時間前が 0 件のときは倍率を計算できないので、件数だけで判定する。
  if (current < minCount || (previous > 0 && current < ratio * previous)) return []
  return [{
    key: 'access/signature_rejections',
    level: 'warning',
    target: '署名拒否の急増',
    count: `直近 ${span(windowMs)}に ${current} 件（${span(compareAgoMs)}前の ${span(windowMs)}間は ${previous} 件）`,
    lookAt: '監査用 D1 の audit_events で、event が api.rejected と auth.token_rejected の行を reason と client_id ごとに数え、端末の時刻、公開 URL、アプリの版、鍵の更新の履歴を確かめてください。',
    repeat: true,
  }]
}

/** 権限違反。1 件でもあれば、すぐに知らせる。 */
async function scopeViolations(db: D1Database, now: Date): Promise<Finding[]> {
  const { windowMs } = THRESHOLDS.scopeViolation
  const row = await db
    .prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE event = 'api.rejected' AND reason = 'scope_violation' AND ts >= ?1`)
    .bind(since(now, windowMs))
    .first<{ count: number }>()
  if (!row || row.count < 1) return []
  return [{
    key: 'access/scope_violation',
    level: 'critical',
    target: '権限違反',
    count: `直近 ${span(windowMs)}に ${row.count} 件`,
    lookAt: '受付を止めてください。そのあと、監査用 D1 の audit_events で、event が api.rejected、reason が scope_violation の行の grant_ref、actor_ref、client_id から、該当する認可、鍵、資料、利用者を特定してください。',
    repeat: true,
  }]
}

/**
 * 保存できなかった監査記録。DLQ に移されたメッセージと、検査で断ったメッセージである。
 * 行は対応が済んだあとも残るので、通知は時間ではくり返さず、新しい行が増えたときにだけ、もう一度知らせる。
 */
async function deadLetters(db: D1Database, now: Date): Promise<Finding[]> {
  const { windowMs } = THRESHOLDS.deadLetters
  const row = await db
    .prepare('SELECT COUNT(*) AS count, MAX(received_at) AS latest FROM dead_letters WHERE received_at >= ?1')
    .bind(since(now, windowMs))
    .first<{ count: number; latest: string | null }>()
  if (!row || row.count < 1) return []
  return [{
    key: 'audit/dead_letters',
    level: 'critical',
    target: '保存できなかった監査記録',
    count: `直近 ${span(windowMs)}に ${row.count} 件`,
    lookAt: '監査用 D1 の dead_letters で reason と body を確かめてください。reason が retries_exhausted の記録は、保存先を直してから、管理用の Queue に resend_audit を送って、台帳から送り直してください。',
    repeat: false,
    latestAt: row.latest ?? undefined,
  }]
}

/**
 * 連番の異常。Audit Worker が毎日書く確認の結果のうち、台帳ごとの最新の行を読む。
 * 次の確認まで結果は変わらないので、通知は時間ではくり返さない。
 */
async function sequenceGaps(db: D1Database): Promise<Finding[]> {
  const { results } = await db
    .prepare('SELECT source, checked_at, min_seq, max_seq, count, gaps FROM audit_checks AS latest WHERE ok = 0 AND checked_at = (SELECT MAX(checked_at) FROM audit_checks WHERE source = latest.source)')
    .all<{ source: string; checked_at: string; min_seq: number | null; max_seq: number | null; count: number; gaps: number }>()
  return results.map(row => {
    // 連番が欠けていなくても、同じ連番の記録が 2 つ以上あると、確認は失敗になる。
    const kinds = (row.max_seq ?? 0) - (row.min_seq ?? 0) + 1 - row.gaps
    const repeated = row.min_seq === null ? 0 : row.count - kinds
    return {
      key: `audit/sequence/${row.source}`,
      level: 'critical',
      target: `監査記録の連番の異常（${row.source.replace('ledger-', '台帳 ')}）`,
      count: `連番 ${row.min_seq} から ${row.max_seq} までの範囲で、欠けている連番 ${row.gaps} 件、重複している記録 ${repeated} 件（保存されている記録は ${row.count} 件）`,
      lookAt: `監査用 D1 の audit_checks で確認の結果を、audit_events で source が ${row.source} の行の seq を確かめてください。欠けている記録は、管理用の Queue に resend_audit を送って、台帳から送り直してください。`,
      repeat: false,
      latestAt: row.checked_at,
    }
  })
}

/** 費用の急増。予約した金額を超えて精算された質問が 1 件でもあれば知らせる。 */
async function overReservation(db: D1Database, now: Date): Promise<Finding[]> {
  const { windowMs, amountMicroUsd } = THRESHOLDS.overReservation
  const row = await db
    .prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE event = 'quota.settled' AND ts >= ?1 AND amount_microusd > ?2`)
    .bind(since(now, windowMs), amountMicroUsd)
    .first<{ count: number }>()
  if (!row || row.count < 1) return []
  return [{
    key: 'cost/over_reservation',
    level: 'critical',
    target: '費用の急増',
    count: `直近 ${span(windowMs)}に、予約した金額（${usd(amountMicroUsd, 3)}）を超えた精算が ${row.count} 件`,
    lookAt: `監査用 D1 の audit_events で、event が quota.settled、amount_microusd が ${amountMicroUsd} を超える行の operation_id を調べ、同じ operation_id の api.finished の行で model（最後に呼び出したモデル）を確かめてください。そのモデルの利用を制限し、単価、呼び出しの回数、確保している金額も照らし合わせてください。`,
    repeat: true,
  }]
}

/** 定期試験の失敗。直近の試験が、決めた回数だけ続けて失敗していれば知らせる。 */
async function probeFailures(db: D1Database): Promise<Finding[]> {
  const { consecutiveFailures } = THRESHOLDS.probe
  const { results } = await db
    .prepare('SELECT ok, stage, reason FROM monitor_probes ORDER BY ts DESC LIMIT ?1')
    .bind(consecutiveFailures)
    .all<{ ok: number; stage: string | null; reason: string | null }>()
  if (results.length < consecutiveFailures || results.some(row => row.ok !== 0)) return []
  const [last] = results
  return [{
    key: 'probe/failed',
    level: 'critical',
    target: '定期試験の失敗',
    count: `${consecutiveFailures} 回続けて失敗（最後の試験は、段階が ${last.stage}、理由が ${last.reason}）`,
    lookAt: '監査用 D1 の monitor_probes で stage と reason を確かめ、トークンの取得、API の呼び出し、回答のどこで止まったかを調べてください。',
    repeat: true,
  }]
}
