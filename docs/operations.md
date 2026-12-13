# RAG API の運用手順と本番移行の判定表

[本番設計](./production.md)・[DPoP と mTLS](./token-binding.md)・[図解版 PDF](./cloudflare-production.pdf)

目標値と通知条件は初期案である。運用責任者が実測と契約をもとに確定する。記載した監視、台帳、復旧機能は実装・演習前であり、現行の Worker でそのまま使える操作手順ではない。

## 問い合わせから障害箇所を特定する

![HTTP 200 の後に SSE が失敗したケースをリクエスト ID と操作 ID で追跡する例](./figures/tracing.svg)

**例では HTTP 200 の 8.24 秒後に上流が切断した。** 回答の配信は失敗で、費用の確定状態は不明。利用者には同じ質問の自動再送を求めず、上流の明細と台帳を突き合わせる。以下の例の識別子と時刻は架空のもの。

| 順 | どこを見るか | 何を確認するか |
| --- | --- | --- |
| 1 | 利用者の応答ヘッダー | UTC 時刻、ホスト、`X-Request-ID`、あれば `CF-Ray`、HTTP 状態、SSE の最終イベントを聞く。認証ヘッダーと本文は受け取らない |
| 2 | [Workers Logs の Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/) | 前後 5 分で `request_id` が一致する記録を時刻順に表示。最後に成功した工程、失敗理由、Worker の版、Index 世代を確認 |
| 3 | [Security Events](https://developers.cloudflare.com/waf/analytics/security-events/)・外形監視 | Worker に届かず ID がない場合は時刻・ホスト・Ray ID・ルールを照合する。Free のイベントはサンプル。Cloudflare のエラー 1103 では Billing の Spend Management も確認し、支出上限の発動かを切り分ける |
| 4 | AI 事業者の明細・監査用 D1 | `operation_id` で予約、各試行、精算を結ぶ。取得可能ならプロバイダーの要求 ID でも突合。再試行による別 `request_id` と区別する |
| 5 | 当番の記録 | 影響した時間帯、主体数、モデル、金額、対処、再開判断を残す。外部連絡では個人や内部構成を特定できる値を伏せる |

### ログの形式

```json
{
  "ts": "2026-12-13T04:00:08.420Z",
  "event": "sse.error",
  "request_id": "req_7f12",
  "operation_id": "op_922b",
  "grant_ref": "g_0ae3",
  "actor_ref": "v2_03e8",
  "binding": "dpop",
  "release": "r42",
  "index_generation": "b",
  "stage": "generate",
  "provider": "cloudflare",
  "attempt": 1,
  "http_status": 200,
  "outcome": "failed",
  "reason": "upstream_disconnect",
  "elapsed_ms": 8420,
  "charge_state": "unknown"
}
```

| 記録の単位 | 保存する項目 | 残さないもの |
| --- | --- | --- |
| HTTP 送信ごと | Worker が発行したランダムな `request_id`、UTC、Ray ID、環境、バージョン、処理時間、終端結果。ID はエラー応答にも返す | クエリ付き URL、全ヘッダー、Cookie、生 IP、本文 |
| 認可ごと | 発行・更新・失効、ログイン失敗、ロック、proof 拒否の理由コード。主体・クライアント・認可系列はログ専用 HMAC と鍵の版で仮名化 | メール、認可コード、トークン、秘密鍵、proof、証明書、セッション値 |
| 論理操作ごと | `operation_id`、予約・精算額、単価版、工程、モデル、試行、入出力量、検索件数、切替理由、SSE 初回と終端 | 質問、チャンク、ファイル名、回答、SDK 例外の生データ |
| 管理変更ごと | 作業者、承認者、対象、時刻、変更 ID、前後の版、成否。Cloudflare の管理操作ログと CI 履歴も保全 | Secret の値、差分に含まれる認証情報 |

[現在の `console.error(error)`](../app/src/worker.ts) は許可項目だけで作るログに変更する。未処理例外、フレームワーク、SDK、エッジ、外部 AI 側のログもダミーの秘密値で検査する。仮名も保護対象とし、照合権限と閲覧権限を分ける。利用者 ID や要求 ID を監視メトリクスのラベルにしない。

### 監査の欠損を見つける

```mermaid
flowchart LR
  A["Grant / Quota DO<br/>状態と監査記録を保存"] --> B["Queues<br/>再配信あり"]
  B --> C["Audit Worker<br/>event_id で重複排除"]
  C --> D["D1<br/>検索"]
  C --> E["非公開 R2<br/>長期保管"]
  B --> F["DLQ<br/>隔離・通知"]
  F -.->|"原因修正後に再投入"| B
```

| 対象 | 初期設定 | 欠損への対策 |
| --- | --- | --- |
| 調査ログ | [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) は最大 7 日。開始時は全件、ヘッダーを含み得る自動 invocation log は無効 | 送信エラー、CPU 超過、強制終了は基盤メトリクスと未完了の台帳から補う。ログを間引く場合も課金・監査は全件残す |
| 長期調査 | [Workers Logpush](https://developers.cloudflare.com/workers/observability/logs/logpush/) の `workers_trace_events` は `ScriptName`、`EventTimestampMs`、`Outcome`、検査済みの `Logs` に限定。非公開の調査用 R2 に 30 日 | 出力内容を確認してから有効化。`Event` と `Exceptions` は除外。切り詰めや[障害期間の欠落](https://developers.cloudflare.com/logs/logpush/)があり得る。ゾーンの全 HTTP ログとは別 |
| 認可、利用、費用の監査 | 各 DO で状態と一緒に未送信イベントを保存。送信元・連番・一意な `event_id` を付ける。監査用 D1 は 30 日、監査用 R2 は例として 365 日 | Alarm と定期処理が未確認分を再送。両保存先での成功確認後にだけ元の保留を解除。日次で送信元別の連番・件数・ハッシュを照合 |
| 転送失敗 | [Queues は重複配信あり](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)。本体 4 日、隔離キュー（DLQ）14 日、試行間隔 60 秒、再試行 3 回を初期値とする | D1 は主キーで重複排除、R2 は決定的なキーで条件付き作成。既存ならハッシュを照合。保存と受領通知が済んだ項目から個別に ACK。DLQ 1 件で通知 |
| 保管権限 | [R2 Bucket Lock](https://developers.cloudflare.com/r2/buckets/bucket-locks/) と期限後のライフサイクル削除を併用。本文を含む成果物と分離 | ロックの設定変更権限も分離。削除要求・法定期間を確認してから設定する。改ざんやアカウント喪失に備え別管理下にも署名付きの照合結果と暗号化バックアップを保管 |

`waitUntil` の完了や Queue 送信成功だけを監査の保存完了としない。保存先からの受領通知は、台帳の未送信項目の確認だけを許可した内部 RPC を使う。監査イベントには再推論に必要な入力を含めない。将来 202 を返す長時間ジョブを追加する場合は、監査転送とキューを分け、ジョブの所有者検証、状態遷移、再配信時の実行権、結果の有効期限を設ける。

監査用 D1 に `audit_events(event_id, ts, request_id, operation_id, event, stage, outcome, amount_microusd)` を置く場合の調査例。時刻は UTC の ISO 8601 形式。2 種の ID に索引を設け、値はバインドする。

```sql
SELECT ts, request_id, event, stage, outcome, amount_microusd
FROM audit_events
WHERE operation_id = ?1
ORDER BY ts, event_id;
```

## 監視と当番対応

| 指標 | 初期目標 | 測り方 |
| --- | --- | --- |
| 発行成功率 | 直近 30 日で 99.9% 以上 | 正規の交換・更新要求のうち有効なトークンを返した割合。利用者起因の無効な入力は別集計 |
| 回答処理の完了率 | 直近 30 日で 99.9% 以上 | 有効な利用枠内の要求のうち 45 秒以内に JSON が完了、または SSE の `result` が送出された割合。10 万件なら失敗の許容は 100 件 |
| 遅延・品質 | 完了 p95 は 15 秒以内、SSE 初回 p95 は 5 秒以内 | 受付から計測。資料不足は正常応答として別計数し、固定質問の出典一致率と併せて監視 |
| 監査 | 保存の遅れは通常 5 分以内、未解消の欠番 0 | DO 内最古の未確認時刻、転送先の最終到着、連番の照合結果を監視 |

5xx、内部の予算停止、上流 429、タイムアウト、SSE の `error`、終端不明は失敗に数える。正当な契約超過の 429 は別計数する。ユーザー起因と確定できない切断を成功にしない。Worker が応答を送ったことと利用者が受け取ったことは区別する。

Cloudflare の外の 2 拠点から、毎分 DNS・TLS と保護された API の想定拒否、15 分ごとに専用クライアントで発行から固定質問の回答までを確認する。JSON と SSE、採用した送信者方式を交互に試す。合成監視には専用の少額枠を割り当てる。Worker 到達前の障害は外形監視の成功率を別に報告し、内部ログだけで可用性を判定しない。

| 通知条件の例 | 初動担当 | 対処と復帰確認 |
| --- | --- | --- |
| 2 拠点で 2 回連続失敗、または 5 分に 100 件以上で失敗率 2% 超 | 運用当番 | DNS・TLS、WAF、支出上限、直前の変更、依存先を順に確認。影響を分離し、両拠点で復旧確認 |
| 認可漏れ、外部誤送信、台帳の上限超過が 1 件でも発生 | 当番とセキュリティ責任者 | 対象経路を停止し証跡を保全。鍵失効、影響したデータと利用者の特定、必要な通知を判断。再現試験で拒否を確認 |
| ログイン失敗・proof 拒否が同時間帯の通常値の 3 倍かつ 5 分で 50 件以上 | 認証担当 | クライアント版、公開 URL、時計差、証明書更新と不正利用を切り分ける。保護を解除しない |
| 完了 p95 が 15 秒超で 10 分継続、または資料不足率が平常の 2 倍 | API 担当 | 依存先別の遅延、検索件数、世代、切替率、モデルのレート上限を確認。必要なら旧世代へ戻す |
| 未確認の監査が 5 分超、DLQ 発生、Logpush 停止、台帳の結果不明が増加 | データ担当 | 保存先と権限を復旧し、同じ ID で再転送。監査の欠番と費用の差を照合後に再開 |
| 予算の 70・90・100% 到達、または時間別費用が想定の 2 倍 | 費用責任者と当番 | 外部明細と予約を照合し、登録・高額モデルを制限。必要なら [受付を停止](./production.md#請求と緊急停止) |

外部監視とログ集計の通知は本番アカウントに依存しない当番連絡先にも送る。重大事象は 5 分以内に応答、未応答なら副担当へ連絡。利用者影響が続く間は外部ステータスページを 30 分ごとに更新し、復旧後に時系列、損失、改善担当と期限を記録する。

## 検索データを止めずに更新する

![利用中の Index を保持して別世代を準備し、確認後に参照先を切り替える流れ](./figures/index-release.svg)

現行の [upload.ts](../app/scripts/upload.ts) は upsert のみを行い、更新前のチャンクや削除されたファイルを残す。本番では使用中の Index を先に削除しない。

| 順 | 作業 | 合格条件 |
| --- | --- | --- |
| 1. 原本を固定 | 登録用 CI で承認済みコミットをクリーンに取得。許可パス、ライセンス、秘密情報、変更差分を検査 | 原本、コミット、分割設定、Embedding モデル、次元、距離、件数、チェックサムを記録 |
| 2. 新世代へ登録 | 例として `oss-docs-b`、`oss-source-b`、`oss-tests-b` を作成。1,024 次元、cosine。モデル変更時は質問用の設定も同じ世代で固定 | 書き込みは[非同期](https://developers.cloudflare.com/vectorize/reference/client-api/)。[処理済み mutation](https://developers.cloudflare.com/vectorize/get-started/intro/) と各件数、既知 ID の取得、既知質問の結果を確認 |
| 3. 切替 | API の 1 バージョンが 1 世代だけを参照するようバインディング一式を変更。段階公開 | 追加検索でも世代が混在しない。削除対象・権限外の資料が出ず、固定質問の出典と回答品質が基準内 |
| 4. 戻す・廃棄 | 異常時は安全な旧版と対応する旧 Index へ戻す。安定後は保持期限を設けて旧世代、NDJSON、古いバインディングを廃棄 | 削除義務や漏えいで旧世代が危険なら参照を遮断し、修正済み原本から再構築。旧世代には戻さない |

## 復旧の目標と手順

RTO は障害検知から再開までの目標時間、RPO は復旧で失ってよい変更の範囲を表す。以下は検証環境の演習で目指す値。Cloudflare の SLA や実測値ではない。

| 障害 | RTO / RPO の初期目標 | 復旧手順と再開条件 |
| --- | --- | --- |
| コードやルールの誤変更 | 15 分 / 永続状態を維持 | 配分を止めて互換性のある旧版へ戻す。WAF・DNS・Secret は別管理。正常系と認証拒否を両方確認 |
| Index の不具合 | 旧世代へ 15 分、再構築 4 時間 / 公開済みの原本を保持 | 安全な直前世代へ切替。原本から再構築する場合は上表の全項目を再検証 |
| 登録用 D1 の誤更新 | 60 分 / 誤操作直前を目標、復元後の正当な更新を再適用 | 発行と書き込みを停止。現在のブックマークと退避先を確保し、復元点を選択。復元後に停止済みアカウント・権限・証明書を照合 |
| 認可・再利用検査の破損 | 60 分 / 不明な認可を再利用しない | 影響範囲を閉鎖。旧コード・更新系列と既発行トークンを無効化し、proof の受理期間経過と鍵の確認後に再ログイン |
| 予算台帳の破損 | 60 分 / 不明な残高を使わない | 新規受付と再送を停止。対象 DO の復旧点を特定し、監査と上流明細から予約・消費・重複防止情報を再適用。確認できない枠は消費済みとして扱う |
| 監査保管の停止 | 60 分 / 保留中の記録を全件再送 | 送信元と DLQ から再送し、連番とハッシュの欠損 0 を確認。復旧できない区間は事故として記録 |
| アカウント喪失・広域障害 | 別基盤での演習まで未確定 / 日次退避分は最大 24 時間の差を想定 | 別系統で告知。原本、設定、鍵の再発行手順とバックアップを確認。権限・残高・削除履歴が不確かなら復旧を優先し受付を再開しない |

| 復元手段 | 注意点 |
| --- | --- |
| [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) | 対応する本番ストレージで Workers Paid は過去 30 日。復元は同じ DB を上書きする。作業前の退避、対象 DB・UTC 時刻・復元前ブックマークの二者確認を行う |
| [SQLite DO の時点復旧](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) | 過去 30 日、オブジェクト単位。ブックマークを記録し再起動を伴う復元を行う。D1、他の DO、外部課金までは戻らない。復旧用の操作は非公開にする |
| バックアップと訓練 | 日次で暗号化した登録情報・監査記録と構成を別管理下に退避。公開世代の原本は切替前にも保存。四半期ごとに隔離環境で復元し、所要時間、欠番、鍵・権限の確認結果を記録。削除対象の再混入を防ぐ |

## 設定と段階公開

![検証環境から 1%、10%、50%、100% の順に配分し、異常時に制限・復旧・照合する手順](./figures/rollout.svg)

| 順 | 変更箇所 | 導入する内容 |
| --- | --- | --- |
| 1 | [生成元](../app/scripts/config.ts)・[Env 型](../app/src/config.ts) | 本番と検証の設定を分離。既定の `remote: true` による手元からの実データ利用を制限。Worker 名と Index 世代名を独立させる |
| 2 | Auth Worker と [認可関数](../app/src/auth.ts) | 採用方式の発行と検証、Grant・Replay・LoginGuard DO、登録用 D1、秘密鍵の分離。API には検証用公開鍵だけを配布 |
| 3 | [Worker](../app/src/worker.ts) と [RAG](../app/src/rag.ts) | 検証済み主体、本文上限、Quota DO、操作キー、検索範囲、モデルの許可、残り時間、SSE の終了判定、例外の無害化 |
| 4 | 非公開の監査処理 | Queue と DLQ、監査用 D1、R2、受領通知、停止フラグ、外部監視。監査経路を稼働させてから一般の発行・受付を開始 |
| 5 | 変更管理 | WAF・DNS・各サービスの設定を Terraform や API 定義で版管理。ドリフトを検知。担当者は多要素認証、CI は環境と用途別の最小権限トークンを使う |

### Wrangler の設定例

[setup.ts](../app/scripts/setup.ts) は `wrangler.jsonc` を再生成する。次は API 用の生成結果に加える項目の抜粋である。既存の `main`、`compatibility_date`、`compatibility_flags`、`ai`、`vectorize`、`vars` を維持する。DPoP のみなら mTLS ホストを外し、mTLS のみなら DPoP ホストと Replay バインディングを外す。未実装のクラスとリソースがあるため、このままデプロイはできない。

```json
{
  "workers_dev": false,
  "preview_urls": false,
  "routes": [
    { "pattern": "api.example.com", "custom_domain": true },
    { "pattern": "api-mtls.example.com", "custom_domain": true }
  ],
  "limits": { "cpu_ms": 2000 },
  "ratelimits": [
    { "name": "USER_RATE", "namespace_id": "2001", "simple": { "limit": 20, "period": 60 } }
  ],
  "durable_objects": {
    "bindings": [
      { "name": "QUOTA", "class_name": "Quota", "script_name": "rag-state-prod" },
      { "name": "REPLAY", "class_name": "Replay", "script_name": "rag-state-prod" }
    ]
  },
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "invocation_logs": false, "head_sampling_rate": 1 }
  },
  "logpush": true
}
```

| Worker | 公開・権限の境界 | 設定の要点 |
| --- | --- | --- |
| Auth | 認可用ホスト専用。推論キーと検索バインディングを渡さない | 認証方式に応じて `GRANT`、`LOGIN_GUARD`、`REPLAY`、`AUTH_DB`、`LOGIN_RATE`、署名鍵、Turnstile 用 Secret |
| API | 上記の 2 ホスト。署名秘密鍵、管理用 DB、登録用 API トークンは渡さない | `namespace_id` は環境・用途ごとに一意。CPU は実測して調整。Gateway 名・モデルはサーバーで固定 |
| `rag-state-prod` | 公開経路を持たない。内部の呼び出し元に必要な DO だけをバインド | [exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/) で各クラスに `type: durable-object`、`storage: sqlite` を宣言。監査用 Queue の送信側、期限処理と照合用 Cron を設定 |
| Audit | 公開経路を持たない。監査用 D1・R2、受領確認専用の Service Binding | Queue の消費側を設定。DLQ を指定し、`max_concurrency` とバッチ件数を制限 |

本番の [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) は環境別に登録し、開発用の値を流用しない。管理、登録、デプロイ、監査閲覧の権限を分離する。鍵更新では新しい版での疎通を確認してから旧キーを失効させる。

| 変更 | 手順と停止条件 |
| --- | --- |
| 通常のコード | CI で `pnpm check`、`pnpm test`、生成設定の検査、検証環境での結合試験を行う。`wrangler versions upload` と `wrangler versions deploy` で[段階公開](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/)する。初回は旧版がないため、登録クライアントを限定して試す |
| 配分を増やす判断 | 各段階で最低 15 分かつ新しい版の有効な 100 件を観察する初期案。失敗率が旧版より 1 ポイント超悪化、p95 が 2 倍、監査欠損、意図しない課金があれば停止。低流量時は検証用の要求も使う |
| 旧版への復帰 | 互換性のある版を明示して [rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)。DB、Index、ルール、失効済みの鍵は自動復元されない。安全な旧版がなければ修正版を配布 |
| DO、D1、内部 RPC | 新旧の両方で読める項目を先に追加し、読取先変更、移行、旧項目削除の順に分ける。[DO クラスの追加・削除等](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/) は単独の `wrangler deploy` で行う。変更前の版に戻せないため修正を前進させる手順も試す |

## 本番移行の判定表

**現時点では未判定。** 各行の担当者が、対象バージョン、検証環境、日時、証跡へのリンクと判定を残す。適用する要件の未達があれば公開範囲を広げない。

| 責任者 | 実施する試験 | 合格条件 |
| --- | --- | --- |
| セキュリティ | 外部入口、[DPoP・mTLS の試験](./token-binding.md#公開前の試験)、テナント越境、文書中の不正な指示 | 代替 URL の露出、権限外の検索・外部送信、拒否後の課金が全て 0 件 |
| API | 同時送信、別拠点からの再送、SSE の最初の断片直後の切断、日付変更、台帳再起動 | 同じ操作の実行権は最大 1 件。予約総量は割当内。未確定額を自動で返さず、未完の回答を成功扱いしない |
| 運用 | 想定ピークの 2 倍で 15 分、各依存先の障害、特定 DO の停止、モデル切替、監視経路の停止 | 上限までは目標内、超過分は制御して拒否。他の分割に波及せず外部通知が届く |
| データ | 監査転送停止・重複・DLQ、D1・DO 復旧、Index 世代切替、削除済み資料の確認 | 時間目標内で復旧。欠損、二重計上、失効の巻き戻り、削除資料の復活が 0 件 |
| 運用責任者 | 利用者の問い合わせから障害追跡、鍵交換、緊急停止、再開までを当番が演習 | ログで失敗工程と費用を説明でき、秘密値の記録がない。広域障害の残存リスクと連絡体制を承認済み |
