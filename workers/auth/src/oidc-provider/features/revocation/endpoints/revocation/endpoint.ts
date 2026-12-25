import { defineEndpoint } from '../../../../endpoints/step.js';

/**
 * クライアントを認証し、そのクライアントに発行されたトークンを失効させて、ボディが空の 200 で応答する。
 * リフレッシュトークンを失効させるときは、同じグラントのアクセストークンも失効させる。
 * ストアにないトークンにも、同じ 200 で応答する。
 * mTLS の機能があれば、`self_signed_tls_client_auth` か `tls_client_auth` を登録したクライアントを、リクエストのクライアント証明書で認証する（証明書が登録と合わなければ 401 の `invalid_client`）。
 * ほかのクライアントに発行されたトークンや不正なリクエストには OAuth のエラーレスポンスで応答し、成功のレスポンスにもエラーレスポンスにも `Cache-Control: no-store` を付ける。
 *
 * @spec RFC 7009 §2
 */
export const endpoint = defineEndpoint({
  id: 'revocation',
  order: 100,
  label: 'トークン失効エンドポイント',
  path: '/revoke',
  methods: ['POST'],
  layer: 'api',
  group: { id: 'token-management', label: 'トークンの管理' },
  spec: 'RFC 7009 §2',
  feature: 'revocation',
  rearrangeable: true,
  // Defined before the first step: the request the block function takes (the mappers of request.ts read it).
  initial: ['request'],
  steps: [
    'parse-request',
    'authenticate-mtls-revocation-client',
    'authenticate-client',
    'resolve-token',
    'revoke-token',
    'respond',
    'respond-error',
  ],
  errorStep: 'respond-error',
  edges: {
    chain: true,
  },
  journeys: [
    { from: 'token', to: 'revocation', label: 'token', kind: 'flow', order: 120 },
  ],
});
