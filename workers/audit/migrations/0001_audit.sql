-- 監査用 D1 のテーブル。Audit Worker と Monitor Worker が、同じデータベースを使う。
-- 時刻は、UTC の ISO 8601（2026-12-13T04:00:08.420Z の形）の文字列で持つ。文字列の比較で期間を絞れる。

-- 監査記録。Audit Worker が Queue から受け取って書き込む。ts から 30 日たった行は、毎日の定期処理で消される。
-- 列にない項目は、body（記録の全体の JSON）から読む。
CREATE TABLE IF NOT EXISTS audit_events (
  event_id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  source TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event TEXT NOT NULL,
  request_id TEXT,
  operation_id TEXT,
  stage TEXT,
  outcome TEXT,
  reason TEXT,
  amount_microusd INTEGER,
  actor_ref TEXT,
  grant_ref TEXT,
  client_id TEXT,
  grant_type TEXT,
  binding TEXT,
  http_status INTEGER,
  elapsed_ms INTEGER,
  first_delivery_ms INTEGER,
  release TEXT,
  model TEXT,
  hash TEXT NOT NULL,
  body TEXT NOT NULL,
  stored_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_events_request_id ON audit_events (request_id);
CREATE INDEX IF NOT EXISTS audit_events_operation_id ON audit_events (operation_id);
CREATE INDEX IF NOT EXISTS audit_events_source_seq ON audit_events (source, seq);
CREATE INDEX IF NOT EXISTS audit_events_ts ON audit_events (ts);
CREATE INDEX IF NOT EXISTS audit_events_event_ts ON audit_events (event, ts);

-- 保存できなかったメッセージ。reason は invalid_json、invalid_shape、invalid_hash、conflict、retries_exhausted のどれかである。
-- id は「Queue の名前:メッセージの ID」で、同じメッセージが再び届いても行は増えない。
CREATE TABLE IF NOT EXISTS dead_letters (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  queue TEXT NOT NULL,
  body TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dead_letters_received_at ON dead_letters (received_at);

-- 台帳ごとの連番を、毎日確かめた結果。gaps は、min_seq から max_seq までのうち D1 にない連番の数である。
CREATE TABLE IF NOT EXISTS audit_checks (
  checked_at TEXT NOT NULL,
  source TEXT NOT NULL,
  min_seq INTEGER,
  max_seq INTEGER,
  count INTEGER NOT NULL,
  gaps INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  PRIMARY KEY (source, checked_at)
);

-- Monitor Worker が見つけた異常。異常 1 つが 1 行で、解消すると resolved_at に時刻が入る。
CREATE TABLE IF NOT EXISTS monitor_alerts (
  key TEXT PRIMARY KEY,
  level TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  last_notified TEXT,
  resolved_at TEXT,
  summary TEXT NOT NULL
);

-- Monitor Worker の定期試験の結果。mode は json か sse である。失敗したときは、止まった段階を stage に、理由のコードを reason に入れる。
CREATE TABLE IF NOT EXISTS monitor_probes (
  ts TEXT NOT NULL,
  mode TEXT NOT NULL,
  ok INTEGER NOT NULL,
  http_status INTEGER,
  elapsed_ms INTEGER NOT NULL,
  stage TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS monitor_probes_ts ON monitor_probes (ts);
