/**
 * What the revocation endpoint answers, and the failure a step answers with a
 * fixed response.
 */

import type { EndpointResponse } from '../../../../endpoints/response.js';

/** What the revocation endpoint answers on a failure; respondRevocationError() turns it into HTTP. */
export interface RevocationEndpointResponse {
  status: number;
  body: object;
  headers?: Record<string, string>;
}

/** A failure a step answers with a fixed response (a malformed request). */
export class RevocationEndpointError extends Error {
  constructor(readonly response: RevocationEndpointResponse) {
    const details = response.body as { error?: unknown; error_description?: unknown };
    super(String(details.error_description ?? details.error ?? 'revocation endpoint error'));
    this.name = 'RevocationEndpointError';
  }
}

/**
 * レスポンスの記述に、キャッシュを禁じるヘッダーを足して返す。
 *
 * `Cache-Control: no-store` と `Pragma: no-cache` を足すので、失効エンドポイントのレスポンスはキャッシュされない。
 * 記述がすでに持つヘッダーは、そのまま残す。
 *
 * @spec RFC 7009 §2.2
 */
export function noStore(response: EndpointResponse): EndpointResponse {
  return { ...response, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache', ...response.headers } };
}
