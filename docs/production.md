# Cloudflare で運用する RAG API の本番設計

**設計案 · 2026-12-13**　対象は [base-rag-api の現行実装](https://github.com/maronnjapan/base-rag-api/tree/59ee3361f980fab109fc5677db529c93218ee6f6) と、認証・認可を担う新しい Worker。ここで示す設定、認証、監視、復旧手順は導入前の提案である。現行のセットアップだけで公開することは推奨しない。

![公開入口から認証・予算検証、検索と推論、監査記録までの構成図](./figures/architecture.svg)

**[図解版 PDF を開く（8 ページ）](./cloudflare-production.pdf)**

| 読みたい内容 | 参照先 |
| --- | --- |
| 何を採用し、何が停止要因になるか | このページの構成図、障害時の動作、費用制御 |
| 誰に使わせるか、トークンの盗用をどう防ぐか | [DPoP と mTLS の設計・検証手順](./token-binding.md) |
| 何を監視し、障害時にどう戻すか | [運用手順と本番移行の判定表](./operations.md) |
| 現時点で動くコードと API 仕様 | [登録処理](./architecture.md)・[質問への回答](./rag-api.md)・[セットアップ](../README.md) |

## 採用する構成

**公開するのは認可用のホストと `POST /rag`。認可サーバーが一時停止しても、発行済みの短命トークンで質問を続けられるようにする。** API は署名と送信者を手元で検証する。権限、再利用の有無、予算のいずれかを確認できないときは、有料処理を開始しない。

最初は公開可能な OSS を対象とし、ゾーン Free と Workers Paid で始める。利用者向けアプリには DPoP、証明書を管理できるサーバーには mTLS を使う。必要な方式だけを有効にし、接続先を分ける。Cloudflare Access、AI Search、Enterprise 専用機能は前提に含めない。個人情報や非公開コードを扱う場合は、検索対象の分離、処理地域、外部送信、保持・削除の契約を先に確認する。

DO は Durable Object の略で、同一 ID の処理が強い整合性を持つ専用ストレージを共有する。監査と登録の処理に公開 URL は設けない。全 Worker から構造化ログを出し、Cloudflare の外からも到達性を監視する。

### 元の保護案から変える点

| 論点 | 判断と理由 |
| --- | --- |
| 発行と検証 | Auth と API を分離する。毎回の Service Binding によるトークン照会は、発行系の停止が全質問に波及する。標準案では署名済み JWT を API が検証する。失効の猶予を許容できない場合は [オンライン照会](./token-binding.md#失効と鍵の更新) を追加する。 |
| 認証用 KV | 通常の [KV は結果整合](https://developers.cloudflare.com/kv/concepts/how-kv-works/) で、他拠点への反映に 60 秒以上かかり得る。認可コードの一度限りの消費、更新トークンのローテーション、DPoP proof の再利用検出には SQLite を使う DO を割り当てる。 |
| 利用者と全体の上限 | 別々の DO への書き込みの片方だけが成功すると残高がずれる。全体枠を事前に分け、利用者枠、分割した全体枠、処理 ID を同じ DO で更新する。 |
| 推論の保護 | Cloudflare AI Gateway が制御できるのは通過する通信だけ。API の最初の Jev 呼び出しより前に全工程の費用を予約する。 |
| Queues | 現行の同期 JSON と逐次応答の SSE を保つ。まず監査転送に使い、長時間ジョブが必要になった場合は受付・状態照会用 API を分けて追加する。 |
| 監査 | 重要な状態変更と監査イベントを一緒に保存する。Logpush は配送障害中の過去分を再送できないため、障害調査の補助に使う。 |

## 公開範囲と入口

| 対象 | 実施内容 |
| --- | --- |
| 環境分離 | 本番専用の Cloudflare アカウントを推奨する。検証環境と Worker 名、ドメイン、DO、D1、Queue、R2、Vectorize、AI Gateway、外部 API キーを分ける。同じアカウントなら支出上限やモデルの制限は共有され得る。 |
| TLS | [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) だけを本番の入口にする。HTTPS の URL を配布し、最低 TLS 1.2、TLS 1.3 有効、HSTS は短い期間から延長する。HTTP で送った秘密はリダイレクトでは守れない。認証情報付きの HTTP 送信をクライアント側でも禁止する。 |
| 代替 URL | `workers_dev: false` と `preview_urls: false` を両方明示する。後者は [Version URL](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/) を無効にする。[ブランチの Preview と Deployment URL](https://developers.cloudflare.com/workers/previews/) は別に棚卸しし、本番リソースを結び付けない。古い Route、別名、実験用 Worker からも本番データを読めないことを試す。 |
| WAF とキャッシュ | WAF と Worker で公開ホスト、正規化したパス、メソッドを照合する。認証系と回答は Cache Rules でバイパスし、応答も `Cache-Control: no-store`。API とトークン交換にはブラウザー用チャレンジを出さない。Bot Fight Mode や Browser Integrity Check による機械クライアントの誤遮断も確認する。 |

### Free ゾーンでのルール例

両方式を有効にする例。利用しないホストは DNS、Wrangler、許可リストから外す。[カスタムルール](https://developers.cloudflare.com/waf/custom-rules/) は Free で 5 本。既存ルールがある場合は共用枠を確認する。次の 3 本と [mTLS 用の 1 本](./token-binding.md#mtls-の検証) を Block に使い、残り 1 本は緊急停止用に空ける。

| 順 | 条件 | Worker 側の追加制約 |
| --- | --- | --- |
| 1 | API 2 ホストで下記の式に一致 | `OPTIONS` は許可したブラウザーの事前確認だけ。推論しない |
| 2 | `auth.example.com` で公開パスとメソッドの組に該当しない | 例は GET の `/authorize`、`/login`、`/callback`、`/.well-known/oauth-authorization-server`、`/jwks.json` と POST の `/login`、`/consent`、`/oauth/token`、`/oauth/revoke`。ブラウザーから直接交換する場合だけ必要な OPTIONS も許可 |
| 3 | `auth-mtls.example.com` で POST の `/oauth/token`、`/oauth/revoke` 以外 | 登録した機械クライアント専用 |
| 4 | mTLS 2 ホストで証明書未検証または失効済み | 発行時と利用時の証明書の一致も検証 |

```text
(http.host in {"api.example.com" "api-mtls.example.com"} and not (
  http.request.uri.path eq "/rag" and (
    http.request.method eq "POST" or
    (http.host eq "api.example.com" and http.request.method eq "OPTIONS")
  )
))
```

[Free Managed Ruleset](https://developers.cloudflare.com/waf/managed-rules/) を有効にする。SQL や HTML を含む正常な質問で誤遮断を測る。より広い攻撃パターンの検査やホスト別の制限が必要なら Pro の Managed Ruleset とルール枠を比較する。例外は対象ホスト、パス、ルール ID、有効期限を限定する。D1 と DO の SQL は値をバインドする。

[ゾーンのレート制限](https://developers.cloudflare.com/waf/rate-limiting-rules/) は Free の 1 本を `http.request.uri.path in {"/login" "/oauth/token" "/rag"}` に割り当てる。IP ごとに 10 秒で 50 回超を 10 秒 Block する初期案。Free ではこの式でホストを分けられず、同じゾーンの同名パスと共有 IP に影響する。実測して調整する。[Worker の Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) は認証後の主体ごとに 20 回/60 秒、ログインはアカウントごとに 5 回/60 秒から開始する。これらは拠点ごとの近似値である。

### リクエストを通す順序

| 工程 | 実施内容 |
| --- | --- |
| ① 入口 | Worker がリクエストごとに `request_id` を採番する。許可したホスト・パスとメソッド、過大なヘッダー、Content-Type、宣言サイズを安価に検査する。プロキシを自称するヘッダーは識別や URL 復元に使わない。 |
| ② 認証・認可 | アクセストークン、送信者、`rag:query`、テナントと資料への権限を検証する。DPoP の再利用検査を行い、認証済みの主体を使って短期制限をかける。 |
| ③ 本文 | `application/json` の非圧縮本文を読みながら上限を適用する。例は UTF-8 で 32 KiB。Content-Length がない場合も超えた時点で中断する。`query` は空白だけを除外し現行と同じ JavaScript の `length` で最大 4,000、`stream` は任意の真偽値。未知の項目、クエリ文字列、クライアントによるプロバイダーや Index の指定は拒否する。 |
| ④ 予約 | 認可済みの Index、外部送信先、処理回数、入力長、生成上限から最大費用を計算し、重複検出と枠の予約を行う。ここまでに失敗したら Jev、Embedding、検索、生成を呼ばない。 |
| ⑤ 実行・精算 | 予約の所有権を得た処理だけが RAG を開始する。SSE の応答開始も予約後にする。終了状態を確定し、使用量を照合する。応答送信と課金記録が同時に成功する保証はないため、未確定分を照合対象に残す。 |

| 結果 | 応答の方針 |
| --- | --- |
| 形式不正、過大、非対応形式 | 400、413、415。トークン欠落・不正は 401、権限不足は 403。WAF で拒否した場合はエッジの応答が優先 |
| 同じ操作の再送、同じキーで別内容 | 有効な認証と新しい送信者証明を確認してから 409 と元の操作 ID または競合理由を返す。別の利用者の ID や本文は返さない |
| 契約上の利用枠超過 | 429。次の受付可能時刻が分かるときは `Retry-After` を付ける |
| 内部の予算停止、認証状態・台帳・依存先の障害 | 開始前は 503、期限超過は 504。短時間での復旧が見込める場合だけ再試行時刻を示す |
| SSE 開始後の障害 | 接続があれば `error` で終了する。クライアントは `result` を受け取るまで回答を確定しない。切断時の自動再生成は禁止 |

**SSE での正常終了を明示する。** 現行の [Workers AI のストリーム処理](../app/src/llm.ts) は、一部のテキストを受け取った後で接続が閉じると、`[DONE]` がなくても正常終了し得る。採用モデルの終端マーカーや SDK の完了イベントを確認した場合にだけ `result` を送る。途中切断、空応答、上流エラー、出力上限による打ち切りを分けて記録する。

## 検索先と外部への送信

| 工程 | 現行の経路 | 提案する制御 |
| --- | --- | --- |
| 検索先と充足度の判定 | [Jev](../app/src/jev.ts) は `@ai-sdk/gateway` で **Vercel AI Gateway** に送る。後段ではチャンク本文も渡る | 現行の `AI_GATEWAY_API_KEY` は Vercel 用。環境別に分離する。Jev の利用を許可できない資料ではこの経路を無効化し、別の判定方法を検証するまで提供しない |
| 質問の Embedding、Rerank、Workers AI での生成 | [search.ts](../app/src/search.ts)、[rerank.ts](../app/src/rerank.ts)、[llm.ts](../app/src/llm.ts) は `env.AI.run` を使う | 本番では [gateway オプション](https://developers.cloudflare.com/ai-gateway/usage/worker-binding-methods/) を明示し、認証済み Cloudflare AI Gateway に集約する。各モデル・SSE の動作を検証する |
| Vectorize | 候補の metadata にファイル名と本文を含む | 公開範囲ごとに Index を分け、認可済みの集合を作ってから [rag.ts](../app/src/rag.ts) に渡す。検索先判定失敗時の全件検索と追加検索もこの集合内に限る |
| Claude での生成 | Anthropic の API に直接送る | 許可した資料と利用者だけで有効化する。専用キー、予算、監視を用意し、許可がなければ `auto` でも選べないようにする |
| 登録時の Embedding | [登録スクリプト](../app/scripts/cloudflare.ts) から Workers AI REST API へ送る | 登録用 CI の権限と予算を独立させる。オンラインの予約では登録費を制御できない |

`llm.mode: 'cloudflare'` でも Jev への送信は残る。Cloudflare 内で完結する要件がある場合は、検索先と充足度の両方を置き換え、通信先をテストで確認する。データの所在地を限定する場合、配置のヒントだけでは要件を満たせない。

取り込んだ文書、ソース、質問、モデルの回答を信頼しない。根拠を命令と分け、モデルに認可・送信先の変更、任意 URL の取得、ツール実行をさせない。引用番号と出典を検索結果に照合し、表示側は HTML を無害化する。秘密を含む原本は登録前に除外する。検索後のフィルターだけでは、既に Rerank や Jev に送った本文を取り戻せない。

[Authenticated Gateway](https://developers.cloudflare.com/ai-gateway/configuration/authentication/) を使い、応答キャッシュと[本文の保存](https://developers.cloudflare.com/ai-gateway/observability/logging/)は無効にする。外からの `cf-aig-*` は転送せず、必要なメタデータだけをサーバーで作る。Guardrails と DLP は対象モデル、言語、遅延、判定漏れを試してから使う。[Guardrails のストリーミング制約](https://developers.cloudflare.com/ai-gateway/features/guardrails/usage-considerations/)により、経路によって応答がまとめられるか出力のブロックが効かない。**出力検査が必須の資料では、検査完了まで本文を渡さず SSE を無効にする。**

## 費用と同時実行を制御する

### 1 質問の費用を先に予約する

![質問の処理をたどる。最初の有料呼び出し前に費用を予約する](./figures/rag-cost.svg)

[現在の流れ](../app/src/rag.ts) と[同梱設定](../rag.config.ts)から、明示的な再試行を除いた最大呼び出し数を計算できる。

| 課金対象 | 最大回数 | 予約に含めるもの |
| --- | ---: | --- |
| Jev | 3 | 検索先判定 1 回と、初回・追加検索後の評価 2 回。評価には各回最大 6 チャンクを渡す |
| 質問の Embedding | 1 | 追加検索でも同じベクトルを使用 |
| Vectorize | 3 | 許可した Index ごとに最大 1 回。同梱設定は 1,024 次元、各 `topK = 8` |
| Rerank | 2 | 2 回目は初回分も含めた最大 24 候補。回数と候補ごとの長さの両方を制限 |
| 回答生成 | 通常 1、切替時は最大 2 | プロンプト、各モデルの課金対象トークン、1 回の出力上限 2,048。切替を許すなら両方の最大費用を予約 |

登録時の 1,800 文字という分割幅はモデルのトークン上限を保証しない。モデル別に入力、推論用トークン、出力、候補数の上限を設定し、呼び出し直前にも検査する。SDK・Gateway・アプリの自動再試行を初期値 0 にそろえ、実際の送信数をテストする。上限を確認できないモデルや未知の単価では新規処理を許可しない。

```text
予約額 = Σ (工程ごとの最大試行数 × その入力・出力上限での最大単価) + 安全余裕
受付条件 = 確定額 + 予約中の額 + 今回の予約額 ≦ 期間の割当額
```

金額は整数のマイクロ USD で切り上げ、単価表の版と利用期間を保存する。例として 1 件 0.025 USD を予約し、月間の推論枠が 300 USD なら、精算による返却がなければ最大 12,000 件分である。20,000 件/日という回数枠より先に金額枠が効く。これは計算例であり、実単価は [Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/)、[Vectorize](https://developers.cloudflare.com/vectorize/platform/pricing/)、Vercel、Anthropic の対象モデル・契約で置き換える。月初・日付変更をまたぐ処理も開始時の枠で精算し、請求期間とのずれを予備費に含める。

### 同時受付と再送

![予算と回数枠を四分割し、割当先で重複と残高を検査する](./figures/quota.svg)

| 検討点 | 制御方法 |
| --- | --- |
| 枠の分割 | 例として本番の Quota DO を 4 個に固定する。安定した課金主体の ID を秘密鍵付きハッシュで振り分ける。同じ人が端末や OAuth クライアントを変えても同じ枠を使う。機械の場合は登録したサービス ID を使う。各 DO に 5,000 件/日、75 USD/月、同時 5 件を割り当てれば、合計は 20,000 件/日、300 USD/月、同時 20 件。各主体にはさらに 200 件/日、同時 2 件を課す。日と月の境界は UTC。 |
| 利点と代償 | 単一の全体カウンターへの集中と、利用者用と全体用の 2 回の更新を避けられる。偏りがあると他の枠が空いていても一部を停止する。障害中も別の DO に付け替えない。分割数、振り分け鍵、配分は通常のリリースで変えず、変更時は受付を止め、使用済み・予約中・重複判定のデータを移し、総量を検算する。[DO の設計指針](https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/)に沿い実測する。 |
| 重複の判定 | クライアントは論理操作ごとにランダムな `Idempotency-Key` を付ける。利用者、テナント、クライアント、操作、キーの組を一意とし、正規化した入力の HMAC と元の `operation_id` を 24 時間保持する。同じキー・内容なら処理中も完了後も再生成しない。同じキーで内容が異なれば競合とする。生のキー、質問、回答は保存しない。期限後は新規扱いになるためクライアントも再送を打ち切る。 |
| 原子性 | 同一 DO の [SQLite トランザクション](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)内で、停止フラグと上限の確認、処理 ID の一意挿入、回数・予約額・同時実行枠の更新、監査イベントの記入を行う。外部 API との通信をトランザクションに含めない。応答を失った呼び出しが新しい実行権を受け取ることはない。 |

| 台帳の状態 | 遷移の条件と回復処理 |
| --- | --- |
| `reserved` | 枠を確保済み。所有者が一度だけ `running` に更新できたときに限り送信する。開始前に期限切れなら条件付きで取り消し、遅れて届いた開始を拒否 |
| `running` | 呼び出し先と試行番号を記録。切断時は中止を要求し、新しい工程を開始しない。外部処理が止まったかは別に確認 |
| `settled` | 使用量が分かれば成功・失敗を問わず実費相当を確定し差分を返す。同一操作の精算を再送しても 1 回だけ更新 |
| `unknown` | タイムアウトや Worker の中断で結果不明。予約は自動返却せず、同じ処理を再実行しない。実績と照合できなければ最大額で確定。同時枠は停止確認または上流の実行上限と猶予経過後に解放し、上限不明なら担当者に通知 |

期限超過の検出は DO の [Alarm](https://developers.cloudflare.com/durable-objects/api/alarms/) と定期照合で行う。Alarm の重複起動を許容し、状態と世代を条件に更新する。上流が申告額を超えたら過小計上を隠さず差額を記録し、そのモデルを停止する。台帳はアプリが許可する利用量を制御するもので、事業者をまたぐ厳密な請求額や外部処理の一度限りの実行は保証できない。

### 請求と緊急停止

[Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) はアカウント月額最低 5 USD。ゾーンの料金、DO の処理時間・保存、D1、Queue、R2、ログ、Index の新旧併存、登録、監視用推論、外部 AI の費用も見積もる。各予算の 70% で予測を確認、90% で登録・高額モデルを縮小、100% または異常増加時は該当範囲を停止する。ポリシー改定で外部送信先を勝手に増やさない。

| 制御 | 独立して必要な理由 |
| --- | --- |
| API 停止スイッチ | 各 Quota DO に署名・認可した管理処理で停止を記録する。全分割への反映を確認できないときは WAF で API ホストを遮断。実行中の処理、外部キーの直接利用は別途停止 |
| [AI Gateway Policies](https://developers.cloudflare.com/ai-gateway/features/policies/) | 追加防御。推定費用で完了後に計上し、価格不明のモデルを加算しない。変更反映に最大 15 分かかり、評価不能時に通す場合がある。メタデータは検証済み主体から作る |
| [Workers の支出上限](https://developers.cloudflare.com/workers/platform/spend-management/) と [DO の支出上限](https://developers.cloudflare.com/durable-objects/platform/spend-management/) | 別々に設定。Workers 側はアカウントのリクエストと CPU の超過分が対象で、発動すると認証、Cron、Queue 消費も止まる。DO、Workers AI、外部 API などには個別の対策が必要 |
| 外部事業者の上限と利用明細 | 利用可能な上限と通知を設定する。日次で試行回数、モデル、トークン数、金額を照合する。API キーを使った別経路の請求や単価変更も検知する |

## 可用性と冗長性

![認証・台帳・回答モデル・SSE の障害時に処理を継続する条件](./figures/decisions.svg)

[Workers](https://developers.cloudflare.com/workers/reference/how-workers-works/) は Cloudflare の複数拠点で実行される。API をステートレスにし、同じコードを各拠点で処理できるようにする。[DO](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/) は同一 ID に単一の実行主体を持ち、健全なサーバーへの移動を基盤が管理する。移動中の処理失敗に備えて永続化する。これはアプリ側で独立した二つのクラウドを持つ構成とは異なる。

| 故障箇所 | 継続できること | 止めること・復旧条件 |
| --- | --- | --- |
| Auth Worker、本人確認先、登録用 D1 | 有効期限内で、既知の公開鍵・送信者を検証できるトークンでの質問 | 影響を受ける新規発行、更新。D1 の[読み取りレプリカ](https://developers.cloudflare.com/d1/best-practices/read-replication/)は書き込み先の代替にならない |
| Grant、Replay、Quota の個別 DO | 他の分割、影響を受けない方式の処理 | 対象の発行・証明・予約は 503。メモリや KV の残高で続行しない |
| Jev | 検索先の選択だけ失敗なら、予算内で認可済み全 Index を検索 | 充足度判定ができなければ 503。判定省略による回答や「資料不足」への置換をしない |
| Embedding、Vectorize、Rerank | ログイン、既に完了した処理の照合 | 根拠のない生成や無許可の部分検索をしない。検索不能は 503。正常な検索で資料が不足した場合だけ従来の不足回答 |
| 回答モデル | 送信許可、品質試験、予算、残時間の条件を満たし、主系の失敗が明確で本文送出前なら別モデルへ 1 回だけ切替 | 401・403、ポリシー拒否、上限超過、成否不明、最初の `delta` 以降は切替禁止。Workers AI 全体の停止は生成モデルの切替だけでは救えない |
| 監査転送・ログ検索 | 台帳内に監査イベントを永続化できる間は継続 | 保存不能、未転送の最古が 1 時間超、または保存容量の 80% 到達で該当する新規発行・推論を停止。失効・緊急停止は優先 |
| アカウント停止、広域障害 | 別事業者の監視、連絡、復旧用原本 | 自動で無保護の URL に流さない。復旧後に発行・再利用検査・残高・検索を確認して段階再開 |

### 拠点をまたいで共有するもの

```mermaid
flowchart TB
  U["利用者"] --> E["Cloudflare の拠点選択"]
  E --> A["拠点 A の API Worker"]
  E --> B["拠点 B の API Worker"]
  A --> Q["同じ利用者は同じ台帳へ"]
  B --> Q
  Q --> R["予約に成功した処理だけが検索・推論へ"]
  M["Cloudflare 外の監視"] -.->|"公開経路を確認"| E
  M --> N["別系統の通知・障害告知"]
```

図は別拠点で処理された場合の依存関係を示す。利用者側で拠点を指定する必要はない。拠点が変わっても、途中まで送った SSE が自動的に再開される保証はない。台帳や Vectorize に共通の障害がある場合は、拠点の変更だけでは復旧しない。

| 制御 | 初期案 |
| --- | --- |
| 総期限 45 秒 | 認証・予約 3 秒、検索と判定 12 秒、生成と切替 28 秒、終了処理 2 秒。各段で残時間を引き継ぎ、中止 API が使えるときは期限到達で中止する。CPU 上限は通信待ちを含まない |
| 上流障害の連鎖を抑制 | 依存先ごとに直近 20 件中 10 件の接続失敗・5xx で 30 秒停止し、少数の試行で回復を判定する。状態は Quota の分割単位で管理し、全拠点で同時の再試行を避ける |
| 処理能力 | [モデル別レート上限](https://developers.cloudflare.com/workers-ai/platform/limits/)と実測した占有時間の両方から受付量を決める。登録処理と監視が共有する上限も差し引き、ピーク時の負荷試験で更新する |

### 広域障害でも回答継続が必要な場合

標準案は Cloudflare 内の障害分離と復旧を優先する。Cloudflare 全体の停止中も回答を約束する場合は、別事業者の入口・名前解決、認証検証、検索、Embedding、判定、生成、監査までを事前に用意する。代替環境にも同じ送信者制約、データ削除、WAF を適用する。復旧時に残高や proof の履歴を共有できなければ、旧系の書き込み停止を確認し、別 audience で再認証を求め、事前に確保した別枠だけを使う。切替・切戻しの実測まで広域障害の復旧時間は保証対象にしない。

実装の順序、Wrangler の設定例、監視と復旧試験は [運用手順](./operations.md) にまとめた。
