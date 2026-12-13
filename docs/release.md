# 12　検索データの更新

[全体像](./production.md)　／　**更新・公開**　／　12 資料の入れ替え → [13 プログラムの公開](#13プログラムを段階的に公開する)

## 検索データを止めずに更新する

説明書のルート登録例を書き換えたとします。更新途中の資料が回答に混ざらないよう、現在の検索データ一式を **世代 A** として残し、変更後の一式を **世代 B** として別に作ります。質問を処理する途中で世代を変えません。

![世代 A を公開したまま B を検証し、合格後に B へ切り替える。A が安全な間だけ戻せる](./figures/index-release.svg)

### 切り替えまでの手順

| 作業 | 実施内容 | 次へ進む条件 |
| --- | --- | --- |
| 原本の固定 | 承認した版から説明書・実装・テストを取得 | 公開範囲、ライセンス、秘密情報、変更差分を検査済み |
| 新しい世代の登録 | B 専用の検索先を作り資料を登録 | すべての書き込みが反映され、件数と既知の資料 ID が一致 |
| 検索結果の試験 | B 限定で同じ質問と権限外の質問を実行 | 新しい登録例を引用でき、削除済み・権限外の資料が出ない |
| 参照先の切り替え | API の新版が B の一式だけを参照するように設定 | 初回と追加検索の世代が一致し、ログから版を追える |

### 以前の資料を残してよいか

| 旧世代の状態 | 障害時に取れる対応 |
| --- | --- |
| 公開しても安全で、現在の API と互換性がある | 旧世代とそれを参照するプログラムをセットで戻す |
| 削除対象や漏えいした情報を含む | 旧世代への参照を直ちに遮断し、修正した原本から再構築 |

安定後は保管期限に従い、古い検索先、登録用ファイル、旧世代への接続設定を廃棄します。削除が必要なら旧版と新版の並行公開を避け、危険な資料を参照できない状態にしてから更新します。

<details>
<summary>登録処理と Vectorize の検査</summary>

現行の [upload.ts](../app/scripts/upload.ts) は追加・上書きを行い、更新前の断片や削除したファイルが残る可能性があります。原本・コミット・分割設定・モデル・次元・距離・件数と照合用ハッシュを世代ごとに記録します。登録専用の実行権限と費用枠を使い、質問 API に登録権限を渡しません。

B の検索先の例は `oss-docs-b`、`oss-source-b`、`oss-tests-b` です。現行設定と同じ 1,024 次元、コサイン類似度を想定します。モデルを替えるときは質問の数値化も同じ版に固定します。[書き込みが非同期](https://developers.cloudflare.com/vectorize/reference/client-api/)なので、[処理済みの変更 ID](https://developers.cloudflare.com/vectorize/get-started/intro/)、各件数、既知 ID での読み出し、固定質問での検索結果を検査します。

</details>

## 13　プログラムを段階的に公開する

**更新・公開**　／　参照先を検証済み → 新しい版に任せる質問を少しずつ増やす

検索データ B と組み合わせた API を、まず検証環境で試します。既に本番版がある場合は新しい版に渡す割合を少しずつ増やします。**初回の公開では利用者を限定して試します。**

![通常の変更は 1%、10%、50%、100% と拡大する。異常時は配分の拡大を止め、復旧と再試験を行う](./figures/rollout.svg)

### 各段階の進め方

[段階公開](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/)では、各段階で最低 15 分かつ新版の有効な 100 件を観測する初期案です。流量が少なければ専用の試験用質問で補います。異常が一つでもあれば拡大を停止します。

| 比較する指標 | 配分の拡大を止める条件 |
| --- | --- |
| 回答の失敗率 | 旧版より 1 パーセントポイント超悪化 |
| 回答完了までの時間 | p95 が旧版の 2 倍以上 |
| 監査記録の欠損 | 1 件以上 |
| 想定しない課金 | 1 件以上 |
| 権限外の資料の参照 | 1 件以上 |

[プログラムを旧版へ戻す操作](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)でデータベース、検索データ、入口のルール、失効した鍵は復元されません。互換性を確認し、安全な版に戻せなければ修正版を公開します。

### 本番公開の判定

**この設計は未実装・未判定です。** 担当者は対象の版・環境・実施日時・証跡・結果を記録します。該当する試験に合格するまで公開範囲を広げません。

| 試験の場面 | 合格条件 | 担当 |
| --- | --- | --- |
| 代替 URL から質問を送る | 本番のデータに到達しない | セキュリティ |
| [トークンと別の鍵・証明書を使う](./token-binding.md#公開前の試験) | 拒否され、有料処理 0 件 | 認証 |
| 資料に権限を広げる指示を含める | 権限外の検索・送信 0 件 | API |
| 同じ質問を複数拠点から同時に再送する | 実行の許可は最大 1 件で、予約の合計は割当内 | API |
| 最初の回答断片の直後に接続を切る | 成功に数えず、使用量不明なら予約を保持 | API |
| 想定ピークの 2 倍を 15 分流す | 上限内は目標を満たし、超過分は制御して拒否 | 運用 |
| 一つの台帳を停止する | 他の台帳で処理を継続し、当番に通知が届く | 運用 |
| 監査記録を重複して再送する | 欠番と二重計上がともに 0 件 | データ |
| 誤更新したデータを復元する | 時間目標内で復元し、失効や削除を巻き戻さない | データ |
| 利用者から配信失敗の問い合わせを受ける | 本文を開かずに失敗工程と費用を説明できる | 運用 |

<details>
<summary>導入時の変更箇所と構成管理</summary>

まず[設定生成](../app/scripts/config.ts)と[環境の型](../app/src/config.ts)を変更します。検証環境から本番のデータや秘密値を参照できないようにし、Worker 名と資料の世代名を分けます。

| 変更する Worker | 必要な対応 |
| --- | --- |
| Auth Worker | 認可の発行・失効、連続失敗と署名再使用の検査、登録用 D1、署名鍵の分離 |
| [API Worker](../app/src/worker.ts) | 検証済み利用者、操作キー、本文上限、台帳、[検索と生成の経路](./answer.md)、配信の終了判定、ログを実装 |
| 台帳用 Worker | 公開経路を持たず、認可と予算の永続化、受領確認、期限切れの検出を担当 |
| 監査用 Worker | 転送と欠番検査を先に動かし、検証後に一般の質問を受け付ける |
| 監視用 Worker | 集計の監視、定期試験、通知を実装。停止・再開の演習で確認 |

WAF・DNS・リソース設定を版管理して設定差分を検出します。担当者には多要素認証を要求し、自動処理には環境と用途別の最小権限を与えます。通常の変更は `pnpm check`、`pnpm test`、生成設定と結合試験を通して `wrangler versions upload` と `wrangler versions deploy` で公開します。

台帳、D1、内部通信は新旧が読める項目を追加し、読取先の変更、データ移行、旧項目の削除の順に分けます。[DO クラスの追加・削除など](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/)は単独の `wrangler deploy` で行い、旧版へ戻せない場合の修正を試します。

</details>

<details>
<summary>設定例　API Worker の Wrangler と権限の分離</summary>

[setup.ts](../app/scripts/setup.ts) は `wrangler.jsonc` を再生成する。次は API 用の生成結果に加える項目の抜粋である。`main`、`compatibility_date`、`compatibility_flags`、`ai` は維持し、`vectorize` と `vars` は本番世代と許可したモデルに合わせる。DPoP のみなら mTLS ホストを外し、mTLS のみなら DPoP ホストと Replay バインディングを外す。未実装のクラスとリソースがあるため、このままデプロイはできない。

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
  "logpush": false
}
```

| Worker | 公開・権限の境界 | 設定の要点 |
| --- | --- | --- |
| Auth | 認可用ホスト専用。推論キーと検索バインディングを渡さない | 認証方式に応じて `GRANT`、`LOGIN_GUARD`、`REPLAY`、`AUTH_DB`、`LOGIN_RATE`、署名鍵、Turnstile 用 Secret |
| API | 上記の 2 ホスト。署名秘密鍵、管理用 DB、登録用 API トークンは渡さない | `namespace_id` は環境・用途ごとに一意。CPU は実測して調整。Gateway 名・モデルはサーバーで固定 |
| `rag-state-prod` | 公開経路を持たない。内部の呼び出し元に必要な DO だけをバインド | [exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/) で各クラスに `type: durable-object`、`storage: sqlite` を宣言。監査用 Queue の送信側、期限処理と照合用 Cron を設定 |
| Audit | 公開経路を持たない。監査用 D1・R2、受領確認専用の Service Binding | Queue の消費側を設定。DLQ を指定し、`max_concurrency` とバッチ件数を制限 |
| Monitor | 公開経路を持たない。監視集計の読み出しと当番への通知だけを許可 | 定期実行時刻と送信先を指定。固定質問の試験用クライアントは専用の少額枠に制限 |

本番の [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) は環境別に登録し、開発用の値を流用しない。管理、登録、デプロイ、監査閲覧の権限を分離する。鍵更新では新しい版での疎通を確認してから旧キーを失効させる。

</details>

### 構成図で振り返る

受付から回答までの接続先を一枚にまとめました。上段の Auth Worker は利用許可を発行し、中段の API Worker は署名や証明書と予算を確かめてから回答します。下段は、両方の処理で発生した変更を保存する経路です。

![Cloudflare 内の構成図。入口から二つの Worker に分かれ、台帳で許可を得た質問だけが Vectorize と Workers AI を使う。監査記録はキューから D1 と R2 に保存する](./figures/components.svg)

**公開の判断**　失敗した試験は該当工程に戻って修正し、再試験します。 → [01　設計の全体像に戻る](./production.md)
