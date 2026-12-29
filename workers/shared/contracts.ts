/**
 * Worker どうしが呼び合うときの型と、共通の定数。
 *
 * ここに書いた値は、設計書（docs/Cloudflare本番設計/）の初期値である。
 * 変えるときは、この 1 か所を変える。
 */

// ---------------------------------------------------------------------------
// 権限（スコープ）と、検索できる資料の範囲
// ---------------------------------------------------------------------------

/** API を呼ぶ権限。アクセストークンの `scope` に、これがなければ 403 を返す。 */
export const SCOPE_QUERY = 'rag:query'

/**
 * 検索できる資料の種類ごとのスコープ。
 * キーは `rag.config.ts` の `indexes` の名前で、値はそのインデックスを検索できるスコープである。
 */
export const INDEX_SCOPES: Record<string, string> = {
  docs: 'rag:docs',
  source: 'rag:source',
  tests: 'rag:tests',
}

/** 認可サーバーが受け付ける、このシステムのスコープの一覧。 */
export const RAG_SCOPES: readonly string[] = [SCOPE_QUERY, ...Object.values(INDEX_SCOPES)]

// ---------------------------------------------------------------------------
// 送信者（API Worker が検証した結果）
// ---------------------------------------------------------------------------

export type SenderBinding = 'dpop' | 'mtls'

/** API Worker が、アクセストークンと送信者の証明を検証して得た値。 */
export interface Principal {
  /** 利用者 ID。アプリのトークンでは利用者の `sub`、管理サーバーのトークンではクライアント ID。 */
  subject: string
  clientId: string
  /** 所属先。トークンの `org` クレーム。ないときは `default`。 */
  tenant: string
  /** 認可の識別子。アクセストークンの `jti`。 */
  tokenId: string
  scopes: string[]
  /** 検索できるインデックスの名前（`rag.config.ts` の `indexes` の名前）。 */
  indexes: string[]
  binding: SenderBinding
  /** アクセストークンの期限（Unix epoch 秒）。 */
  expiresAt: number
}

// ---------------------------------------------------------------------------
// 予算の台帳（state Worker の Quota）
// ---------------------------------------------------------------------------

/** 台帳の名前。利用者 ID の鍵付きハッシュで、どれか 1 つに決まる。 */
export const LEDGERS = ['A', 'B', 'C', 'D'] as const
export type LedgerName = (typeof LEDGERS)[number]

/** 金額は、整数のマイクロ USD（100 万分の 1 USD）で扱う。 */
export const MICRO_USD = 1_000_000

export const QUOTA = {
  /** 質問 1 件で予約する金額。上限いっぱいまで使ったときの金額（API Worker の `prices.ts` の `maximumCost()`）が収まる値にする。 */
  reservationMicroUsd: 150_000,
  /** 台帳 1 つの、1 か月（UTC）の予算。 */
  ledgerMonthlyMicroUsd: 75 * MICRO_USD,
  /** 台帳 1 つが、1 日（UTC）に受け付ける件数。 */
  ledgerDailyCount: 5_000,
  /** 台帳 1 つで、同時に実行できる件数。 */
  ledgerConcurrency: 5,
  /** 利用者 1 人が、1 日（UTC）に受け付けてもらえる件数。 */
  actorDailyCount: 200,
  /** 利用者 1 人が、同時に実行できる件数。 */
  actorConcurrency: 2,
  /** 予約してから、この時間のうちに開始を記録しなければ、予約は取り消される。 */
  startWithinMs: 10_000,
  /** 開始からこの時間を過ぎても終了の記録がなければ、費用が不明（unknown）として扱われる。受付から 45 秒の制限に、猶予の 15 秒を足した値。 */
  runWithinMs: 60_000,
  /** 費用が不明のまま、この時間を過ぎた質問は、予約した金額の全額で精算される。 */
  unknownSettlesAfterMs: 24 * 60 * 60 * 1000,
  /** 受け取りの確認がこの時間を超えて届かない監査記録があると、その台帳は新しい予約を止める。 */
  auditBacklogStopsAfterMs: 15 * 60 * 1000,
  /** 再送の判定に使う記録を残す時間。 */
  idempotencyRetentionMs: 24 * 60 * 60 * 1000,
} as const

export type OperationState = 'reserved' | 'running' | 'cancelled' | 'unknown' | 'settled'

/** 費用が発生する呼び出しの段階。呼び出す前に、台帳に記録する。 */
export type Stage = 'route' | 'embed' | 'search' | 'rerank' | 'assess' | 'generate'

export type LimitName = 'ledger_monthly_budget' | 'ledger_daily_count' | 'ledger_concurrency' | 'actor_daily_count' | 'actor_concurrency'

export interface ReserveRequest {
  ledger: LedgerName
  /** 質問 1 件を表す値。利用者、所属先、クライアント、対象の操作、Idempotency-Key から作った鍵付きハッシュ。 */
  operationKey: string
  /** 質問の内容の鍵付きハッシュ。同じ operationKey で内容の違う再送を見分ける。 */
  inputHash: string
  /** 利用者の仮名（鍵付きハッシュ）。利用者ごとの上限を数えるのに使う。 */
  actorRef: string
  requestId: string
  amountMicroUsd: number
  /** 見積もりに使った単価表の版。 */
  priceVersion: string
}

export type ReserveResponse =
  /** 予約できた。`startBy`（Unix epoch ミリ秒）までに `start()` を呼ぶ。 */
  | { outcome: 'reserved'; operationId: string; startBy: number }
  /** 同じ operationKey の質問が、すでに記録されている。 */
  | { outcome: 'duplicate'; operationId: string; state: OperationState; sameInput: boolean }
  /** 上限に達している。再開の時刻が分かるときは `retryAfterSeconds` を返す。 */
  | { outcome: 'limited'; limit: LimitName; retryAfterSeconds: number | null }
  /** 受付を止めている。 */
  | { outcome: 'stopped'; reason: string }

export type SettleOutcome = 'completed' | 'insufficient' | 'failed' | 'aborted'

export interface SettleRequest {
  operationId: string
  /** 実際にかかった金額。予約した金額を超える値も、そのまま記録される。 */
  amountMicroUsd: number
  outcome: SettleOutcome
  /** 失敗や中断の理由。成功のときは省く。 */
  reason?: string
}

export interface OperationView {
  operationId: string
  state: OperationState
  reservedMicroUsd: number
  /** 確定した金額。確定していなければ `null`。 */
  chargedMicroUsd: number | null
  stage: Stage | null
}

/** 受付と呼び出しを止める対象。`intake` は新しい予約、`model:<名前>` はそのモデルの呼び出し。 */
export type StopScope = 'intake' | `model:${string}`

export interface LedgerStatus {
  ledger: LedgerName
  month: string
  monthlyBudgetMicroUsd: number
  settledMicroUsd: number
  /** 確定していない予約（reserved、running、unknown）の合計。 */
  heldMicroUsd: number
  acceptedToday: number
  running: number
  unknown: number
  /** 受け取りの確認が届いていない監査記録の件数と、いちばん古いものの経過時間。 */
  auditPending: number
  auditOldestPendingMs: number | null
  stops: { scope: StopScope; reason: string; operator: string; since: number }[]
}

/**
 * state Worker の Durable Object `Quota` が公開するメソッド。
 * 台帳 1 つが、Durable Object 1 つ（名前は `ledger-A` など）に当たる。
 */
export interface QuotaRpc {
  reserve(request: ReserveRequest): Promise<ReserveResponse>
  /** 開始を記録する。`started` が true になるのは、reserved の質問で最初の 1 回だけである。 */
  start(operationId: string): Promise<{ started: boolean; state: OperationState }>
  /** 費用が発生する呼び出しの前に、段階を記録する。`proceed` が false のときは、呼び出さずに処理を終える。 */
  checkpoint(operationId: string, stage: Stage, model: string | null): Promise<{ proceed: boolean; reason: string | null }>
  settle(request: SettleRequest): Promise<OperationView>
  /** 実行したが費用が分からない、と記録する。予約した金額は確保されたまま残る。 */
  markUnknown(operationId: string, reason: string): Promise<OperationView>
  /** 開始していない予約を取り消す。開始した質問には何もしない。 */
  cancel(operationId: string, reason: string): Promise<OperationView>
  status(ledger: LedgerName): Promise<LedgerStatus>
}

/** state Worker の Durable Object `Replay` が公開するメソッド。DPoP proof を 1 回だけ受け付けるために使う。 */
export interface ReplayRpc {
  /** `key` を `expiresAt`（Unix epoch 秒）まで覚える。初めての `key` なら true、覚えている `key` なら false を返す。 */
  consume(key: string, expiresAt: number): Promise<boolean>
}

/** Replay の Durable Object の数。DPoP の鍵（jkt）のハッシュで、どれか 1 つに決まる。 */
export const REPLAY_SHARDS = 16

/** DPoP proof の `jti` を覚えておく時間の下限（秒）。 */
export const REPLAY_MIN_TTL_SECONDS = 120

/** state Worker の Durable Object `LoginGuard` が公開するメソッド。アカウントごとに、連続したログインの失敗を数える。 */
export interface LoginGuardRpc {
  /** いまログインを試してよいかを返す。 */
  check(): Promise<{ allowed: boolean; retryAfterSeconds: number }>
  recordFailure(): Promise<{ failures: number; retryAfterSeconds: number }>
  recordSuccess(): Promise<void>
}

export const LOGIN_GUARD = {
  /** この回数だけ続けて失敗すると、待ち時間が始まる。 */
  failuresBeforeWait: 5,
  /** 最初の待ち時間（秒）。失敗が続くたびに 2 倍になる。 */
  firstWaitSeconds: 60,
  /** 待ち時間の上限（秒）。 */
  maxWaitSeconds: 900,
  /** 最後の失敗からこの時間が過ぎると、数えた回数は消える。 */
  forgetAfterSeconds: 24 * 60 * 60,
} as const

/** state Worker の名前付きエントリーポイント `AuditReceipts`。Audit Worker だけが呼ぶ。 */
export interface AuditReceiptsRpc {
  /** 監査記録を D1 と R2 に保存できたことを、送信元の台帳に知らせる。 */
  acknowledge(source: string, eventIds: string[]): Promise<{ acknowledged: number }>
}

/** state Worker の名前付きエントリーポイント `LedgerReader`。Monitor Worker だけが呼ぶ。 */
export interface LedgerReaderRpc {
  statuses(): Promise<LedgerStatus[]>
}

// ---------------------------------------------------------------------------
// 監査記録
// ---------------------------------------------------------------------------

export type AuditEventName =
  | 'quota.reserved'
  | 'quota.started'
  | 'quota.settled'
  | 'quota.cancelled'
  | 'quota.unknown'
  | 'admin.stop_set'
  | 'admin.stop_cleared'
  | 'api.finished'
  | 'api.rejected'
  | 'auth.login_succeeded'
  | 'auth.login_failed'
  | 'auth.login_blocked'
  | 'auth.token_issued'
  | 'auth.token_rejected'
  | 'auth.token_revoked'

/**
 * 監査用の Queue に送る記録。
 *
 * 質問の本文、資料の本文、回答、トークン、IP アドレスは入れない。
 * 利用者は、鍵付きハッシュの仮名（`actor_ref`）で表す。
 */
export interface AuditEvent {
  /** 状態の変化 1 つを表す ID。`evt_` で始まる。 */
  event_id: string
  /** 記録した時刻（UTC、ISO 8601）。 */
  ts: string
  /** 送信元。台帳は `ledger-A` など、API Worker は `api`、Auth Worker は `auth`。 */
  source: string
  /** 送信元ごとの連番。台帳は 1 から 1 ずつ増やす。連番を持たない送信元は 0。 */
  seq: number
  event: AuditEventName
  request_id?: string
  operation_id?: string
  stage?: string
  outcome?: string
  reason?: string
  amount_microusd?: number
  price_version?: string
  actor_ref?: string
  /** 認可の仮名。アクセストークンの `jti` から作る。発行の記録と、API の記録を結び付けるのに使う。 */
  grant_ref?: string
  client_id?: string
  grant_type?: string
  binding?: SenderBinding
  http_status?: number
  elapsed_ms?: number
  first_delivery_ms?: number
  release?: string
  index_generation?: string
  model?: string
  operator?: string
  /** `hash` を除いた項目を、キーの順に並べた JSON の SHA-256（16 進）。 */
  hash: string
}

/** 台帳が送った記録かどうか。台帳の記録だけが、連番と受け取りの確認を持つ。 */
export function isLedgerSource(source: string): boolean {
  return /^ledger-[A-D]$/.test(source)
}

// ---------------------------------------------------------------------------
// 運用の指示（管理用の Queue に送るメッセージ）
// ---------------------------------------------------------------------------

/**
 * 運用担当者が `cf queues messages push` で管理用の Queue に送る指示。state Worker が受け取る。
 * state Worker には外から届く URL がないので、指示はこの Queue だけで受け付ける。
 */
export type ControlMessage =
  /** 受付か、モデルの呼び出しを止める。 */
  | { command: 'stop'; ledgers: LedgerName[] | 'all'; scope: StopScope; reason: string; operator: string }
  /** 止めた受付か、モデルの呼び出しを再開する。 */
  | { command: 'resume'; ledgers: LedgerName[] | 'all'; scope: StopScope; operator: string }
  /** 費用が不明の質問を、確かめた金額で精算する。`amountMicroUsd` を省くと、予約した金額の全額で精算する。 */
  | { command: 'resolve_unknown'; ledger: LedgerName; operationId: string; amountMicroUsd?: number; operator: string }
  /** 受け取りの確認が届いていない監査記録を、同じ ID で送り直す。 */
  | { command: 'resend_audit'; ledgers: LedgerName[] | 'all'; operator: string }
