/**
 * 台帳 1 つが SQLite に持つテーブル。
 *
 * 利用者 ID、質問の本文、トークンは保存しない。保存するのは、API Worker が渡した鍵付きハッシュと仮名だけである。
 * 時刻は Unix epoch ミリ秒、金額は整数のマイクロ USD で保存する。
 */
export const SCHEMA = `
  -- 台帳の名前（A から D）と、監査記録に最後に付けた連番。行は 1 つだけである。
  CREATE TABLE IF NOT EXISTS ledger (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL,
    audit_seq INTEGER NOT NULL DEFAULT 0
  );

  -- 質問 1 件の予約と、その状態。month は予約した月（UTC）で、精算はこの月の予算に対して記録される。
  -- attempts は、費用が発生する呼び出しを許可した回数である。
  CREATE TABLE IF NOT EXISTS operations (
    operation_id TEXT PRIMARY KEY,
    operation_key TEXT NOT NULL UNIQUE,
    input_hash TEXT NOT NULL,
    actor_ref TEXT NOT NULL,
    request_id TEXT NOT NULL,
    price_version TEXT NOT NULL,
    state TEXT NOT NULL,
    reserved_microusd INTEGER NOT NULL,
    charged_microusd INTEGER,
    month TEXT NOT NULL,
    stage TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    reserved_at INTEGER NOT NULL,
    start_by INTEGER NOT NULL,
    run_until INTEGER,
    unknown_at INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS operations_by_state ON operations (state, reserved_at);

  -- 月（UTC）ごとの、確定した金額の合計。operations の行を消したあとも残る。
  CREATE TABLE IF NOT EXISTS months (
    month TEXT PRIMARY KEY,
    settled_microusd INTEGER NOT NULL
  ) WITHOUT ROWID;

  -- 日（UTC）ごとの、受け付けた件数。台帳の全体と、利用者ごとに数える。
  CREATE TABLE IF NOT EXISTS ledger_days (
    day TEXT PRIMARY KEY,
    accepted INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS actor_days (
    day TEXT NOT NULL,
    actor_ref TEXT NOT NULL,
    accepted INTEGER NOT NULL,
    PRIMARY KEY (day, actor_ref)
  ) WITHOUT ROWID;

  -- 運用担当者が記録した停止。scope は intake か、model: にモデルの名前を続けた文字列である。
  CREATE TABLE IF NOT EXISTS stops (
    scope TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    operator TEXT NOT NULL,
    since INTEGER NOT NULL
  ) WITHOUT ROWID;

  -- 監査記録。payload は hash を除いた記録の JSON である。
  -- 受け取りの確認が届くと acked_at に時刻が入る。それまで、行は消されない。
  CREATE TABLE IF NOT EXISTS audit_outbox (
    seq INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    resend_at INTEGER NOT NULL,
    acked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS audit_outbox_oldest ON audit_outbox (created_at) WHERE acked_at IS NULL;
  CREATE INDEX IF NOT EXISTS audit_outbox_resend ON audit_outbox (resend_at) WHERE acked_at IS NULL;
`
