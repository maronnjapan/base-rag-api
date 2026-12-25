/**
 * The values the pushed authorization request endpoint reads from a request, as its steps take them.
 *
 * A mapper only takes the values out of the request: it does not
 * check them, reads no dependency and never throws. The steps check the
 * values (endpoints/par/steps/parse-request.ts).
 */
import type { ProviderRequest } from '../../http.js';
import type { PushedAuthorizationRequestInput } from './endpoints/par/steps/parse-request.js';

/**
 * プッシュされた認可リクエストから、`Content-Type` と `Authorization` のヘッダーの値と、ボディの文字列を取り出す。
 *
 * ボディは一度だけ読む。
 * 読めなかったときは、ボディを `null` にする。
 */
export async function pushedAuthorizationRequestOf(request: ProviderRequest): Promise<PushedAuthorizationRequestInput> {
  return {
    contentType: request.headers['content-type'] ?? null,
    authorization: request.headers.authorization ?? null,
    body: await request.readBody().catch(() => null),
  };
}
