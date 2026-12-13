# アクセストークンを DPoP または mTLS で送信者に結び付ける

[本番設計](./production.md) の認証・認可部分。**発行時に鍵を特定し、利用時にその鍵を持つことを毎回検証する。** DPoP はリクエストごとの署名、mTLS はクライアント証明書を使う。どちらも利用者の本人確認、資料へのアクセス権の検査、利用枠の制御と組み合わせる。

## 方式を選ぶ

![DPoP と mTLS の接続元、発行時の紐づけ、API での照合](./figures/binding.svg)

| 項目 | DPoP（[RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)） | 証明書に結び付ける mTLS（[RFC 8705](https://www.rfc-editor.org/rfc/rfc8705)） |
| --- | --- | --- |
| 主な対象 | ブラウザー、ネイティブアプリ、証明書配布の難しいクライアント | 組織が秘密鍵、証明書の配布、更新、失効を管理できるサーバー |
| トークン交換先 | `https://auth.example.com/oauth/token` | `https://auth-mtls.example.com/oauth/token` |
| API と期待する audience | `https://api.example.com/rag` | `https://api-mtls.example.com/rag` |
| 発行時の紐づけ | proof の公開鍵から `cnf.jkt` を決定 | TLS で検証されたリーフ証明書から `cnf["x5t#S256"]` を決定 |
| API での提示 | `Authorization: DPoP <token>` と `DPoP: <proof>` | `Authorization: Bearer <token>` と発行時と同一のクライアント証明書 |
| 残るリスク | 端末を操作されると秘密鍵を取り出せなくても署名に使われ得る。proof は本文の署名ではない | 証明書の期限切れ・失効や更新失敗が接続断につながる。秘密鍵の共有は利用主体の区別を失わせる |

有効にする方式をクライアント登録、ホスト、発行する audience に固定する。**mTLS の Bearer 表記でも証明書の照合は必須**。一方の検証に失敗した通信をもう一方の方式で試さない。両方の鍵情報を持つトークン、紐づけがないトークン、従来の共有 API キーを本番ホストで拒否する。

[現在の認可関数](../app/src/auth.ts) は `true` または拒否応答を返す。導入時には成功時の返り値を、検証済みの `issuer`、`subject`、`clientId`、`tenantId`、`scopes`、`binding`、`grantId`、有効期限を含む型にする。[worker.ts](../app/src/worker.ts) はこの値から許可 Index、予算の主体、ログ用の仮名を決める。任意のリクエストヘッダーやリクエスト間で共有するグローバル変数に主体を置かない。

### 認可サーバーの選定条件

[workers-oauth-provider v1.4.2 の発行処理](https://github.com/cloudflare/workers-oauth-provider/blob/v1.4.2/src/oauth-provider.ts) は `token_type: 'bearer'` を返す。[標準の分離構成](https://github.com/cloudflare/workers-oauth-provider/tree/v1.4.2)は Service Binding による照会を使う。設定例を適用しただけで、以下の送信者制約や JWT 発行が実現するとは見なせない。既存の [DPoP の例](./rag-api.md#判定を別の方式dpopの検証に変える例) も検証関数の形を示したものだ。

採用する方式で認可コード交換・発行・更新・失効まで対応した認可サーバーを優先する。既存の認可基盤が条件を満たせば発行を委ね、Auth Worker の発行機能は重複して持たない。以下は Auth Worker で担当する場合の契約である。暗号や OAuth 処理には保守されている実装を使い、相互運用・再送・失効の試験とセキュリティレビューを公開条件にする。発行側の対応が完了するまでは対象クライアントを有効にしない。

## 共通の発行・検証条件

| 防御対象 | 実施内容 |
| --- | --- |
| クライアント登録 | 発行者は `https://auth.example.com` に固定する。mTLS の交換先は同じ発行者の専用エンドポイントとして登録し、必要な場合は `mtls_endpoint_aliases` で広告する。クライアント、リダイレクト URI、フロー、スコープ、テナント、送信者方式は事前登録する。自動登録は初期状態で無効。 |
| ログイン | 本人確認には既存の認証基盤を利用し、管理者に多要素認証を必須とする。ブラウザーのログインは Secure、HttpOnly、適切な SameSite の Cookie、CSRF 対策、CSP、セッション ID 再生成を使う。エラーから登録有無を推測させない。 |
| ボット対策 | ログイン画面に Turnstile を置き、[Siteverify](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/) で成功、hostname、action を検証する。失敗時は新規ログインを許可しない。本人確認や認可コードの一度限りの消費は別途実施する。IP とアカウント別の制限に加え、LoginGuard DO で連続失敗に応じた待機を課す。永久ロックを避ける。メールが必要なら宛先・回数・総費用も制限する。 |
| 認可の状態 | 認可コードと更新トークンは高エントロピーな乱数を使い、検証用のハッシュと紐づく状態を Grant DO に置く。1 つの認可とその更新履歴を同じ DO に割り当てる。認可コードは例として 60 秒、1 回限り。更新を許可した場合は毎回新しいトークンに交換し、旧トークンの再利用でその系列を失効する。状態遷移と監査イベントを同じトランザクションで保存する。 |
| アクセストークン | 標準案は [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068) に沿う短命な署名付き JWT。API は `typ=at+jwt`、許可した非対称署名アルゴリズム、既知の `kid` と発行者の公開鍵による署名、`iss`、対象ホストに対応する `aud`、`exp`、`iat`、存在する場合の `nbf`、`jti`、`sub`、`client_id`、`scope`、テナント、`cnf` を検証する。ID トークンや proof をアクセストークンとして扱わない。鍵の取得先をトークン内の URL で選ばない。 |
| 有効期間とログ | 初期値はアクセストークンの寿命 5 分、時刻の許容差 30 秒。発行元、API、監視で時刻ずれを確認する。トークン、proof、Cookie、認可コード、クライアント証明書の生値はデバッグ時も記録しない。 |

## DPoP の検証

```mermaid
sequenceDiagram
  participant C as アプリ
  participant A as Auth Worker
  participant P as API Worker
  participant R as Replay DO
  participant Q as Quota DO
  C->>A: 認可コード要求・PKCE・dpop_jkt
  A-->>C: 本人確認と同意後に認可コード
  C->>A: コード・verifier・交換先用の proof
  A->>R: 交換先での proof の初回使用を記録
  A-->>C: 公開鍵に結び付いたトークン
  C->>P: POST /rag・トークン・新しい proof・操作キー
  P->>P: 署名・権限・宛先・鍵・ath を検証
  P->>R: API での proof の初回使用を記録
  alt 未使用であることを確認
    P->>Q: 本文検査後に重複検出と予算予約
    Q-->>P: 予約できた処理だけに実行権
    P-->>C: JSON または SSE
  else 使用済みまたは検査不能
    P-->>C: 401 または 503
  end
```

### 発行時

| 工程 | 実施内容 |
| --- | --- |
| ① 鍵の作成 | アプリは端末ごとに鍵を生成し、OS の鍵保管領域や Web Crypto の抽出不可鍵を使う。秘密鍵は送らない。ブラウザーでは XSS 対策を併用し、長期トークンを localStorage に常置しない。 |
| ② 認可コード | 認可コードフローに PKCE（S256）、完全一致のリダイレクト URI、使い捨ての `state` を必須とする。OIDC で本人確認する場合は ID トークンの署名、発行者、宛先、`nonce` も確認する。ここでは `dpop_jkt` を要求し、認可コードにも鍵を紐づける。 |
| ③ トークン取得 | トークン交換時にコード、クライアント、リダイレクト URI、verifier と交換先用 proof を検証する。鍵の指紋がコードの `dpop_jkt` と一致することを確認する。交換先では通常 `ath` は不要。検証成功後にコードを原子的に消費して `token_type=DPoP`、`cnf.jkt` 付きアクセストークンを発行する。 |
| ④ 更新 | 更新時も同じ鍵の新しい proof を要求する。端末交換や鍵の紛失時は古い認可を失効して再認証する。proof の検証成功は利用者のログインや機密クライアントの認証を代替しない。 |

### API とトークン交換先での proof 検証

| 確認するもの | 受け付ける条件 |
| --- | --- |
| ヘッダーと署名 | proof は 1 個。JOSE ヘッダーは `typ=dpop+jwt`、許可した非対称 `alg`（例は ES256）、対応する公開 `jwk`。秘密鍵成分、対称鍵、`none`、未対応の必須拡張を拒否し、署名を検証 |
| 鍵 | [RFC 7638](https://www.rfc-editor.org/rfc/rfc7638) の JWK Thumbprint（SHA-256、パディングなし base64url）を計算。API ではトークンの `cnf.jkt` と照合 |
| `htm` と `htu` | 実際の HTTP メソッドと外部公開 HTTPS URI に一致。クエリとフラグメントを除き、RFC 9449 の URI 正規化に従う。内部 RPC の URL、任意の転送ヘッダーを使わない |
| `ath` | API では提示されたアクセストークン文字列の ASCII バイトを SHA-256 でハッシュし、パディングなし base64url で照合。認証スキームと空白を含めない |
| `iat`、`jti` | 例は過去 60 秒以内、未来 5 秒まで。十分ランダムで長さを制限した `jti` を要求。署名等を検証した後、検証先・`jkt`・`jti` の組を固定分割の Replay DO に一意挿入。受理可能期間と時計差を覆う 120 秒以上保持し、期限切れを定期削除 |
| サーバー nonce を要求する場合 | 発行者と API がそれぞれ発行・検証する。不足時は `use_dpop_nonce` と `DPoP-Nonce` を返し、新しい proof を作らせる。交換先は 400、API は 401 と DPoP challenge。再試行は回数を制限 |

使用済み proof は拒否し、保存先が応答しなければ 503。権限不足は 403。認証エラーには状況に応じて `WWW-Authenticate: DPoP` を付ける。**通信再試行時は同じ操作キーと新しい proof を使う。** proof の `jti` は HTTP 送信の再利用防止、`Idempotency-Key` は同じ課金処理の重複防止に使う。

ブラウザーからは `fetch` の POST で SSE を読む。許可した Origin にだけ CORS を返し、`Vary: Origin` を付ける。事前確認で `Authorization, DPoP, Content-Type, Idempotency-Key` を許可する。クライアントに必要な `DPoP-Nonce, WWW-Authenticate, Retry-After, X-Request-ID` を公開し、エラー応答でも読めることを試す。

## mTLS の検証

[Cloudflare 管理 CA での mTLS](https://developers.cloudflare.com/api-shield/security/mtls/) は全プランで利用できる。[証明書の上限](https://developers.cloudflare.com/ssl/client-certificates/)は既定で 1 ゾーン当たり有効な 100 枚。更新期間の新旧重複も数に入れる。独自 CA の持ち込みには Enterprise が必要。Worker が外部に接続するときに使う mTLS バインディングは今回の受信検証には使わない。

| 段階 | 実施内容 | 拒否する条件 |
| --- | --- | --- |
| 登録 | サービスごとに鍵を分け、秘密鍵を安全な鍵保管領域で生成。公開するクライアント ID、許可する証明書、権限、有効期限を登録 | 未登録、期限切れ、別サービスの証明書 |
| Cloudflare | [対象両ホストで mTLS を有効化](https://developers.cloudflare.com/ssl/client-certificates/enable-mtls/)し、下記の WAF ルールを Block で適用 | 証明書の未提示、検証失敗、失効 |
| 発行 | 機械用は Client Credentials を想定。登録と TLS 検証結果を照合し、クライアント認証に加えて証明書に結び付けた短命トークンを発行。更新トークンは発行しない | 認証だけ通り、証明書への紐づけが確認できない |
| API | TLS を終端した Cloudflare が渡す検証結果、トークン、証明書の指紋を検査 | 発行時と別の証明書。別の有効な証明書も拒否 |
| 更新 | 有効期限の 30・14・7 日前に通知。新証明書とそれ専用の新トークンの組で疎通後、旧認可を停止し旧証明書を失効 | 新旧の組み違い、失効済み証明書による再発行 |

[失効確認を含む WAF 条件](https://developers.cloudflare.com/api-shield/security/mtls/configure/) は次のようにする。Cloudflare 管理 CA を前提とする。独自 CA の失効リストは Cloudflare で検査されないため、持ち込み時は追加検証を設計する。

```text
(http.host in {"auth-mtls.example.com" "api-mtls.example.com"} and
 (not cf.tls_client_auth.cert_verified or cf.tls_client_auth.cert_revoked))
```

Worker は元の受信リクエストの [request.cf.tlsClientAuth](https://developers.cloudflare.com/ssl/client-certificates/client-certificate-variables/) を直接検査する。HTTP の証明書転送ヘッダーは根拠にしない。

| 入力 | 照合条件 |
| --- | --- |
| 証明書の状態 | `certPresented === "1"`、`certVerified === "SUCCESS"`、`certRevoked === "0"` の全てが必要。値の欠落や想定外の形式は拒否 |
| `certFingerprintSHA256` | リーフ証明書の DER を SHA-256 でハッシュした値。実環境で表現を確認し、16 進表記なら 64 桁を検査して 32 バイトに復号する。文字列を再ハッシュしない |
| `cnf["x5t#S256"]` | 同じ 32 バイトをパディングなし base64url にしたものと照合する。公開鍵だけのハッシュ、証明書の名前やシリアル番号で代用しない |

## 失効と鍵の更新

| 事象 | 対応 | 影響 |
| --- | --- | --- |
| 通常のログアウト・権限変更 | Grant DO で以後の更新を止める。D1 で管理する権限は発行・更新時に最新状態で照合 | ローカル検証では発行済みトークンが最長 5 分と許容差の間使える。既に開始した通信も別管理 |
| 即時失効が要件 | 各 API 要求で [Service Binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) を通して認可・失効の正本を照会する。認証後の `grantId` と主体に対応した状態を確認。失効は拒否、照会不能は 503 | 発行系が API の同期依存先になる。ローカルの署名検証や送信者検証も維持 |
| 通常の署名鍵更新 | 新公開鍵を全 API に先行配布し、新旧 `kid` の検証を確認後に発行側を変更。旧署名の最終発行から最大寿命と時計差が過ぎてから旧公開鍵を除外 | API は承認済み鍵セットに固定。有効な鍵を持たない場合は停止し、未知の `kid` を理由に無制限に外部取得しない |
| 署名鍵やクライアント鍵の漏えい | 影響範囲の発行・受付を止め、該当鍵、証明書、認可系列を失効。鍵セットと旧版の拒否設定を更新し、再認証・再発行 | 拒否の反映を検証できるまで再開しない。ロールバックで漏えい鍵を復活させない |

## 公開前の試験

| 試験 | 合格条件 |
| --- | --- |
| 送信者の入れ替え | DPoP の別鍵・同じ証明書名の別証明書・別ホスト・共有キーの全てで有料呼び出し 0 件 |
| DPoP の再送 | 同じ proof を 2 拠点から同時送信しても受理は最大 1 件。別の正しい proof と同一操作キーでは生成は増えない |
| DPoP の不整合 | `ath`、`htu`、`htm`、時刻、署名、nonce の各不一致とヘッダー重複を拒否。再利用検査の障害では 503 |
| mTLS の実機試験 | 本番と同じ WAF 設定の検証ホストで未提示・失効・期限切れ・別証明書・偽の転送ヘッダーを拒否。DER からの既知の指紋と Worker の値が一致 |
| 更新と失効 | 認可コードの同時消費は 1 件。旧更新トークンの再利用で系列失効。鍵切替、時刻ずれ、失効反映時間が想定どおり |
| 監査 | 拒否理由とリクエスト ID が残り、トークン・proof・鍵・証明書・質問本文は保存されない。[追跡手順](./operations.md)で検査 |

運用時のセキュリティ判断は [OAuth 2.0 Security Best Current Practice（RFC 9700）](https://www.rfc-editor.org/rfc/rfc9700) と、採用する認可サーバーのサポート範囲に合わせて見直す。
