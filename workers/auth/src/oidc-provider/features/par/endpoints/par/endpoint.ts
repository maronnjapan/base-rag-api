import { defineEndpoint } from '../../../../endpoints/step.js';

/**
 * 認証したクライアントが送った認可リクエストのパラメータを、認可エンドポイントと同じ規則で検証して保存する。
 * 201 で、`/authorize` に渡す `request_uri` とその有効期間（`expires_in`）を返す。
 *
 * 失敗したときはトークンエンドポイントと同じ形の JSON のエラーで応答し（クライアントの認証の失敗は 401、それ以外は 400）、リダイレクトはしない。
 * DPoP の機能があれば、プッシュされた `dpop_jkt` の形を `DPoP` ヘッダーの有無にかかわらず確かめ（JWK Thumbprint の形でなければ 400 の `invalid_request`）、リクエストに `DPoP` ヘッダーがあれば、その鍵を `dpop_jkt` として保存するリクエストに入れる。
 * DPoP の機能があり、設定が認可サーバーに DPoP の nonce を求めるときは、`DPoP` ヘッダーのあるリクエストには、リクエストを解析した後のどのレスポンスにも次の nonce（`DPoP-Nonce`）を付け、認可サーバーが最近発行した nonce の無い DPoP proof を 400 の `use_dpop_nonce` で拒否する。
 * そのときも、`DPoP` ヘッダーの値が二つあるか、空か、空白を含むリクエストへの 400 の `invalid_dpop_proof` と、nonce の秘密が 32 バイトより短いときの 500 には、nonce を付けない。
 * mTLS の機能があれば、`self_signed_tls_client_auth` か `tls_client_auth` を登録したクライアントを、リクエストのクライアント証明書で認証する（証明書が登録と合わなければ 401 の `invalid_client`）。
 *
 * `--enable par` または `--fapi2` を指定したときに生成される。
 *
 * @spec RFC 9126 §2
 */
export const endpoint = defineEndpoint({
  id: 'par',
  order: 110,
  label: 'PAR エンドポイント',
  path: '/par',
  methods: ['POST'],
  layer: 'api',
  group: { id: 'pushed-authorization', label: 'PAR（RFC 9126）' },
  spec: 'RFC 9126 §2',
  feature: 'par',
  rearrangeable: true,
  // Defined before the first step: the request the block function takes (the mappers of request.ts read it),
  // and the response headers the handler holds (a step writes DPoP-Nonce to them).
  initial: ['request', 'responseHeaders'],
  steps: [
    'parse-request',
    'require-pushed-dpop-nonce',
    'authenticate-mtls-pushing-client',
    'authenticate-client',
    'bind-pushed-dpop-key',
    'validate-request',
    'store-request',
    'respond',
    'respond-error',
  ],
  errorStep: 'respond-error',
  edges: {
    chain: true,
  },
  journeys: [
    { from: 'par', to: 'authorize', label: 'request_uri', kind: 'flow', order: 10 },
  ],
});
