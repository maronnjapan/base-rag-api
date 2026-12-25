import { defineEndpoint } from '../step.js';

/**
 * クライアントを認証し、提示されたグラント（認可コード、リフレッシュトークン、有効にした機能が扱うグラント）を検証して、トークンレスポンスで応答する。
 * レスポンスには、アクセストークンと、`openid` スコープが許可されたときの ID トークンと、発行したときのリフレッシュトークンを含める。
 * DPoP の機能があり、リクエストが DPoP proof を送ったときは、アクセストークンとパブリッククライアントのリフレッシュトークンをその鍵に束縛し、`token_type` を `DPoP` にする。
 * 鍵に束縛した認可コードかリフレッシュトークンは、同じ鍵の DPoP proof を送ったリクエストだけが使える。
 * DPoP の機能があれば、`dpop_bound_access_tokens` を登録したクライアントは、DPoP proof を送ったリクエストでだけトークンを得られる。
 * DPoP の機能があり、設定が認可サーバーに DPoP の nonce を求めるときは、`DPoP` ヘッダーのあるリクエストには、リクエストを解析した後のどのレスポンスにも次の nonce（`DPoP-Nonce`）を付け、認可サーバーが最近発行した nonce の無い DPoP proof を 400 の `use_dpop_nonce` で拒否する。
 * そのときも、`DPoP` ヘッダーの値が二つあるか、空か、空白を含むリクエストへの 400 の `invalid_dpop_proof` と、nonce の秘密が 32 バイトより短いときの 500 には、nonce を付けない。
 * mTLS の機能があれば、`self_signed_tls_client_auth` か `tls_client_auth` を登録したクライアントを、リクエストのクライアント証明書で認証する（証明書が登録と合わなければ 401 の `invalid_client`）。
 * mTLS の機能があれば、`tls_client_certificate_bound_access_tokens` を登録したクライアントのアクセストークンと、そのクライアントがパブリッククライアントのときのリフレッシュトークンを、リクエストのクライアント証明書に束縛する。
 * 証明書に束縛したリフレッシュトークンは、同じ証明書を提示したリクエストだけが使える（ほかのリクエストは 400 の `invalid_grant`）。
 * 設定が送信者制約のあるアクセストークンだけを発行するよう求めるとき（`requireSenderConstrainedAccessTokens`）は、DPoP の鍵にもクライアント証明書にも束縛できないリクエストを 400 の `invalid_request` で拒否する。
 * WAG（draft-02）の機能があれば、`jwt-bearer` グラントで提示された Workload Authorization Grant（`typ` が `oauth-wag+jwt` のアサーション）を、クライアントを認証する前に検証し、登録した Workload Identity Provider が名指しした Agent のアクセストークンで応答する。
 * クライアントの資格情報を送ったリクエストの Workload Authorization Grant は、クライアントを認証した後に検証し、同じアクセストークンで応答する。
 * 失敗したときは OAuth のエラーレスポンスで応答し、トークンレスポンスにもエラーレスポンスにも `Cache-Control: no-store` を付ける。
 *
 * @spec OIDC Core 1.0 §3.1.3
 */
export const endpoint = defineEndpoint({
  id: 'token',
  order: 70,
  label: 'トークンエンドポイント',
  path: '/token',
  methods: ['POST'],
  layer: 'api',
  group: { id: 'authorization-code', label: '認可コードフロー' },
  spec: 'OIDC Core 1.0 §3.1.3',
  rearrangeable: true,
  // The parameters of token(): the request the blocks hand to the mappers,
  // and the headers of every answer (a block of a feature writes DPoP-Nonce).
  initial: ['request', 'responseHeaders'],
  steps: [
    'parse-request',
    'require-dpop-nonce',
    'authenticate-mtls-client',
    'authenticate-client',
    'validate-certificate-grant-binding',
    'bind-client-certificate',
    'verify-dpop-proof',
    'validate-dpop-grant-binding',
    'require-sender-constraint',
    'dispatch-client-credentials',
    'validate-grant-type',
    'validate-refresh-token-grant',
    'validate-authorization-code-grant',
    'select-signing-keys',
    'resolve-subject',
    'decide-refresh-token-issuance',
    'resolve-acr-amr',
    'issue-access-token',
    'issue-id-token',
    'persist-access-token',
    'issue-refresh-token',
    'revoke-rotated-refresh-token',
    'build-token-response',
    'respond',
    'respond-error',
  ],
  errorStep: 'respond-error',
  // The grant is validated by the step of its grant_type: the chain goes from
  // validate-grant-type through the step of each grant it forks to. A grant a
  // feature answers itself (a dispatch step of that feature) goes straight to
  // respond.
  edges: {
    chain: true,
    forks: [
      { at: 'validate-grant-type', branches: [
        { step: 'validate-authorization-code-grant', label: 'authorization_code' },
        { step: 'validate-refresh-token-grant', label: 'refresh_token' },
      ] },
    ],
    fromKind: [
      { kind: 'dispatch', to: 'respond', label: '応答済み' },
    ],
  },
  journeys: [
    { from: 'token', to: 'userinfo', label: 'access_token', kind: 'flow', order: 100 },
  ],
});
