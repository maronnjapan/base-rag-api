import { step } from '../../../endpoints/step.js';
import { tokenEndpointErrorOf } from '../error-responses.js';
import { authorizationServerNonceOf, requireDpopNonce } from '../server-nonce.js';
import type { ProviderDependencies } from '../../../dependencies.js';
import type { ResponseHeaders } from '../../../endpoints/response.js';
import type { DpopProofInput } from '../proof.js';

export const meta = step({
  id: 'require-dpop-nonce',
  endpoint: 'token',
  feature: 'dpop',
  kind: 'validate',
  label: 'DPoP proof に認可サーバーの nonce を求め、次の nonce を渡す',
  spec: 'RFC 9449 §8 / §8.2 / §11.3',
  function: 'requireTokenDpopNonce',
  consumes: ['request', 'responseHeaders'],
  produces: ['dpopNonceCheckedAt'],
  removable: false,
  after: ['parse-request'],
  before: ['authenticate-client'],
});

/**
 * 設定が認可サーバーに DPoP の nonce を求めるとき、`DPoP` ヘッダーのあるトークンリクエストへのレスポンスに次の nonce を付け、DPoP proof の nonce を確かめて、受け付けた時刻を返す。
 *
 * 設定の `dpopNonceRequiredAtAuthorizationServer` が false なら何もせず、`undefined` を返す（nonce を渡さず、DPoP proof の `nonce` も確かめない）。
 * `DPoP` ヘッダーの無いリクエストにも `undefined` を返す。
 * true なら、`DPoP` ヘッダーが一つの値（空でなく、空白もコンマも含まない）のリクエストには、このブロックから後のどのレスポンス（トークンレスポンスもエラーレスポンスも。秘密が 32 バイトより短いときの 500 を除く）にも認可サーバーの新しい nonce を `DPoP-Nonce` ヘッダーで付け、DPoP proof に `nonce` が無いか、認可サーバーが最近発行した nonce でなければ拒否する（`requireDpopNonce()`。RFC 9449 §8 / §8.2 / §11.3）。
 * `DPoP` ヘッダーの値が二つあるか、空か、空白を含むリクエストは、nonce を付けずに `invalid_dpop_proof` で拒否する。
 * `nonce` を読むために DPoP proof を署名を確かめずに分解するので、`DPoP` ヘッダーが一つの DPoP proof の形でない（JWS のコンパクト形式でない、JOSE ヘッダーの `typ` が `dpop+jwt` でない、`alg` か `jwk` が無い、`crit` がある）リクエストも、ここで拒否する。
 * クライアントの認証の前に実行するので、nonce で拒否したリクエストのクライアントアサーション（`private_key_jwt`）の `jti` は消費しない。
 * クライアントは、同じクライアントアサーションと、渡された nonce を入れた DPoP proof でやり直せる。
 * DPoP proof の署名とほかのクレームは、クライアントの認証の後の DPoP proof の検査（`verifyDpopTokenRequest()`）が、`nonce` と一緒に確かめる。
 * その検査は、ここで返す時刻（`nonce` を受け付けた時刻、Unix epoch 秒）で `nonce` を確かめるので、ここを通った `nonce` を、クライアントの認証の間に古くなったとして拒否することはない。
 *
 * @spec RFC 9449 §8
 * @spec RFC 9449 §8.2
 * @spec RFC 9449 §11.3
 * @throws {TokenEndpointError} 400 の `use_dpop_nonce`: DPoP proof の `nonce` を受け付けないとき。400 の `invalid_dpop_proof`: `DPoP` ヘッダーが一つの DPoP proof の形でないとき
 * @throws {Error} 秘密が 32 バイトより短いとき、設定の `dpopNonceLifetimeSeconds` が 0 以上の有限の数でないとき（設定の誤り。500 の `server_error` で応答する）
 */
export async function requireTokenDpopNonce(
  deps: Pick<ProviderDependencies, 'config' | 'dpopNonceSecret'>,
  input: Pick<DpopProofInput, 'dpop'>,
  responseHeaders: ResponseHeaders,
): Promise<number | undefined> {
  const server = authorizationServerNonceOf(deps.config);
  if (server === undefined) return undefined;
  try {
    return await requireDpopNonce(deps, input, server, responseHeaders);
  } catch (error) {
    throw tokenEndpointErrorOf(error);
  }
}
