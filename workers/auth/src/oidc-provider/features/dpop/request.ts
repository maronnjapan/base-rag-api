/**
 * The values the DPoP checks read from a request, as the steps of the dpop
 * feature take them.
 *
 * A mapper only takes the values out of the request: it does not
 * check them, reads no dependency and never throws. The steps check the
 * values (proof.ts).
 */
import type { ProviderRequest } from '../../http.js';
import type { DpopProofInput } from './proof.js';

/**
 * リクエストから、`DPoP` ヘッダーの値とメソッドを取り出す。
 *
 * `DPoP` ヘッダーが無ければ、値を `null` にする。
 */
export function dpopProofOf(request: ProviderRequest): DpopProofInput {
  return { dpop: request.headers.dpop ?? null, method: request.method };
}
