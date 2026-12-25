import { RevocationError, TokenError } from '../../../../../core/index.js';
import { RevocationEndpointError, noStore } from '../response.js';
import { step } from '../../../../../endpoints/step.js';
import type { EndpointResponse } from '../../../../../endpoints/response.js';

export const meta = step({
  id: 'respond-error',
  endpoint: 'revocation',
  feature: 'revocation',
  kind: 'respond',
  label: 'OAuth のエラーレスポンスで応答する',
  spec: 'RFC 7009 §2.2.1',
  function: 'respondRevocationError',
  consumes: [],
  produces: [],
  removable: false,
});

/**
 * ステップの失敗に、OAuth のエラーレスポンスで応答する。
 *
 * 投げられた値によって、次のように応答する。
 * - `RevocationEndpointError`: ステップが決めたレスポンス（400 の不正なリクエスト）を、そのヘッダーとともにそのまま返す。
 * - `TokenError` と `RevocationError`: そのステータスコード（`invalid_client` は 401、ほかは 400）と `error`、`error_description` で応答し、401 のときは `WWW-Authenticate` ヘッダーを付ける。
 * - それ以外: 500 の `server_error` で応答する。
 *
 * どのレスポンスにも `Cache-Control: no-store` を付ける。
 *
 * @spec RFC 7009 §2.2.1
 * @spec RFC 6749 §5.2
 */
export function respondRevocationError(error: unknown): EndpointResponse {
  if (error instanceof RevocationEndpointError) {
    return noStore(error.response);
  }
  if (error instanceof TokenError || error instanceof RevocationError) {
    return noStore({
      status: error.statusCode,
      body: { error: error.error, error_description: error.errorDescription },
      headers: error.wwwAuthenticate ? { 'WWW-Authenticate': error.wwwAuthenticate } : undefined,
    });
  }
  return noStore({ status: 500, body: { error: 'server_error' } });
}
