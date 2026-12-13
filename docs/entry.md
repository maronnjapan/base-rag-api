# 02　どの通信を受け付けるか

[全体像](./production.md)　／　**受付・認証**　／　入口の検査

質問を送る窓口は `POST /rag` です。例えば、アプリから「ルートはどう登録するの？」と質問する場合、この URL に質問文を送ります。公開する窓口を決め、想定外の通信を AI の処理に届く前に止めます。

Cloudflare の WAF は、リクエストの宛先や送信頻度を調べる入口のフィルターです。通過した通信は、認証を担当する **Auth Worker** と、質問を担当する **API Worker** のいずれかが受け取ります。認証後に発行する短時間の利用許可をアクセストークンと呼びます。

![公開 URL を WAF で絞り、認証用と質問用の Worker に振り分ける](./figures/entry.svg)

## 公開する宛先

アプリと、証明書を管理できるサーバーには別の入口を用意します。以下の各行は公開ホスト名の例です。使わないホストは作成しません。

| ホスト名 | 接続元 | 受け付ける目的 |
| --- | --- | --- |
| `auth.example.com` | 利用者のアプリ | ログインと利用許可の発行・更新・失効 |
| `api.example.com` | 利用者のアプリ | 質問の送信とブラウザーの事前確認 |
| `auth-mtls.example.com` | 管理サーバー | 証明書を提示して利用許可を取得・失効 |
| `api-mtls.example.com` | 管理サーバー | 証明書を提示して質問を送信 |

### 入口を迂回できないようにする

[カスタムドメイン](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) に限定し、各 Worker でもホスト、パス、メソッドを照合します。HTTPS を必須とし、最低 TLS 1.2 に設定します。ブラウザーが HTTPS を使い続ける HSTS は短い期間から始めます。認証情報を HTTP に送ってからリダイレクトする運用は避けます。

| 公開経路 | 本番での扱い |
| --- | --- |
| `workers.dev` | `workers_dev: false` で無効化 |
| [バージョン別 URL](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/) | `preview_urls: false` で無効化 |
| [ブランチのプレビューとそのデプロイ URL](https://developers.cloudflare.com/workers/previews/) | 本番データ・本番用の秘密鍵を結び付けない |
| 旧ドメインや別名 | 不要な経路を外し、本番に届かないことを試験 |

## 連続送信を抑える

入口では送信元 IP、ログイン時はアカウント、質問時は認証済み利用者に対して短期制限を設けます。以下は各制限の初期値です。複数拠点の合計回数や厳密な予算は、この制限だけでは守れません。

| 制限の対象 | 初期値 | 適用箇所 |
| --- | --- | --- |
| 同じ送信元 IP | 10 秒に 50 回超で 10 秒遮断 | [ゾーンのレート制限](https://developers.cloudflare.com/waf/rate-limiting-rules/) |
| 同じアカウントのログイン | 60 秒に 5 回 | Auth Worker |
| 同じ利用者の質問 | 60 秒に 20 回 | API Worker |

[Worker のレート制限](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) は拠点ごとの近似値です。会社や携帯回線で IP が共有されることも踏まえ、誤遮断を測定します。質問とトークン交換にはブラウザー向けのチャレンジを出しません。

## 質問本文の検査

入口で形式と宣言サイズを確認し、送信者を検証してから本文を読みます。受信時に採番したリクエスト ID は、その通信を調べるための番号です。エラー応答にも `X-Request-ID` として付けます。

| 通信の検査項目 | 受理する条件 | 不合格時 |
| --- | --- | --- |
| 形式 | 非圧縮の `application/json` | 415 |
| 本文サイズ | 読みながら計測し、宣言の有無にかかわらず 32 KiB まで | 413 |

次に、受け取った JSON の中身を検査します。

| JSON の項目 | 受理する条件 | 不合格時 |
| --- | --- | --- |
| `query` | 空白だけではない文字列で、JavaScript の `length` が 4,000 以下 | 400 |
| `stream` | 省略または真偽値。true は回答を少しずつ受け取る指定 | 400 |
| その他の項目 | モデルや検索先など、利用者が決められない項目を含まない | 400 |

<details>
<summary>設定例を確認する　Free ゾーンの WAF ルールと判定式</summary>

[カスタムルール](https://developers.cloudflare.com/waf/custom-rules/) は Free で 5 本です。4 本を次の遮断条件に使い、1 本は受付の緊急停止用に残します。既存ルールと合わせて数えます。

| ルール | 適用先 | 遮断条件 |
| --- | --- | --- |
| 質問の宛先 | API の 2 ホスト | 下記の式で、質問と必要な事前確認以外を拒否 |
| アプリの認証 | `auth.example.com` | 登録したパスとメソッドの組以外を拒否 |
| サーバーの認証 | `auth-mtls.example.com` | POST の `/oauth/token`、`/oauth/revoke` 以外を拒否 |
| 証明書 | 証明書専用の 2 ホスト | [証明書の検証失敗または失効](./token-binding.md#mtls-の検証) |

```text
(http.host in {"api.example.com" "api-mtls.example.com"} and not (
  http.request.uri.path eq "/rag" and (
    http.request.method eq "POST" or
    (http.host eq "api.example.com" and http.request.method eq "OPTIONS")
  )
))
```

アプリ認証の GET は `/authorize`、`/login`、`/callback`、`/.well-known/oauth-authorization-server`、`/jwks.json`、POST は `/login`、`/consent`、`/oauth/token`、`/oauth/revoke` を想定します。ブラウザーから直接交換する場合だけ必要な OPTIONS を許可します。

Free のレート制限 1 本は `http.request.uri.path in {"/login" "/oauth/token" "/rag"}` に使います。同一ゾーン内の同名パスも対象になります。[Free Managed Ruleset](https://developers.cloudflare.com/waf/managed-rules/) の誤検知は SQL や HTML を含む正当な質問で検査します。例外はホスト、パス、ルール ID、有効期限を限定します。Bot Fight Mode と Browser Integrity Check の影響も確認します。

認証と回答のキャッシュはバイパスし、応答は `Cache-Control: no-store` とします。WAF で遮断されると Worker の ID が付かず、エッジの応答が優先されます。

</details>

**次の工程**　宛先が正しくても、他人の利用許可を示しているかもしれません。 → [03　質問を送った人の権限を確かめる](./token-binding.md)
