/**
 * The values the UserInfo endpoint reads from a request, as its steps take
 * them.
 *
 * A mapper only takes the values out of the request: it does not
 * check them, reads no dependency and never throws. The steps check the
 * values (steps/parse-access-token.ts).
 */
import type { ProviderRequest } from '../../http.js';
import type { UserInfoRequestInput } from './steps/parse-access-token.js';

/**
 * UserInfo リクエストから、メソッド、`Authorization` と `Content-Type` のヘッダーの値、ボディの文字列を取り出す。
 *
 * ボディを読むのは POST のときだけで、一度だけ読む。
 * POST でなければボディを空文字列にし、読めなかったときは `null` にする。
 */
export async function userInfoRequestOf(request: ProviderRequest): Promise<UserInfoRequestInput> {
  return {
    method: request.method,
    authorization: request.headers.authorization ?? null,
    contentType: request.headers['content-type'] ?? null,
    body: request.method === 'POST' ? await request.readBody().catch(() => null) : '',
  };
}
