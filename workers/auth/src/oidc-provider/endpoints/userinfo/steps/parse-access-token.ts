import { UserInfoEndpointError } from '../response.js';
import { step } from '../../step.js';

export const meta = step({
  id: 'parse-access-token',
  endpoint: 'userinfo',
  kind: 'parse',
  label: 'Bearer トークンを読み取る',
  spec: 'RFC 6750 §2.1 / §2.2',
  function: 'parseUserInfoRequest',
  consumes: ['userInfoRequest', 'dpopAccessToken'],
  optional: ['dpopAccessToken'],
  produces: ['accessToken'],
  removable: false,
});

/** UserInfo リクエストから取り出した、まだ検証していない値（`userInfoRequestOf()`、request.ts）。 */
export interface UserInfoRequestInput {
  /** リクエストのメソッド。 */
  method: string;
  /** `Authorization` ヘッダーの値。無ければ `null`。 */
  authorization: string | null;
  /** `Content-Type` ヘッダーの値。無ければ `null`。 */
  contentType: string | null;
  /** ボディの文字列。読めなかったときは `null`。 */
  body: string | null;
}

/**
 * リクエストからアクセストークンを読み取って返す。
 *
 * 次の二つの方法に対応する。
 * - `Authorization: Bearer` ヘッダー（RFC 6750 §2.1、REQUIRED）
 * - POST のフォームのボディの `access_token` パラメータ（RFC 6750 §2.2、OPTIONAL）
 *
 * クライアントは、1 つのリクエストで複数の方法を使ってはならない（MUST NOT、RFC 6750 §2）。
 * URL のクエリパラメータ（RFC 6750 §2.3）は OAuth 2.1 が禁止しているので、意図して対応していない。
 *
 * @throws {UserInfoEndpointError} トークンがないとき（401 の `invalid_token` で、どのチャレンジもエラーを伝えない、RFC 6750 §3.1）。
 * @throws {UserInfoEndpointError} 二つの方法を同時に使ったとき（400 の `invalid_request` で、`Bearer` のチャレンジがそのエラーを伝える、RFC 9449 §7.2）。
 * @throws {UserInfoEndpointError} ヘッダーやボディを読めないとき（チャレンジの付かない 400 の `invalid_request`）。
 */
export function parseUserInfoRequest(input: UserInfoRequestInput): string {
  const headerToken = readBearerToken(input.authorization ?? '');
  let bodyToken = '';
  if (input.method === 'POST') {
    const contentType = input.contentType ?? '';
    const mediaType = contentType.toLowerCase().split(';')[0]?.trim() ?? '';
    if (mediaType === 'application/x-www-form-urlencoded') {
      // ボディを読めなかったリクエストは、チャレンジを付けずに拒否する。
      if (input.body === null) {
        throw new UserInfoEndpointError({ status: 400, body: { error: 'invalid_request' } });
      }
      // メディアタイプを正規化したうえで、フォームのボディをここで解析する。
      // `Content-Type` の書き方（大文字と小文字、パラメータ）によらず、同じボディを同じように読むためである。
      const body = Object.fromEntries(new URLSearchParams(input.body));
      const candidate = body['access_token'];
      if (typeof candidate === 'string') {
        bodyToken = candidate;
      }
    }
  }

  const methodCount = (headerToken ? 1 : 0) + (bodyToken ? 1 : 0);
  if (methodCount > 1) {
    // クライアントは、1 つのリクエストで複数の方法を使ってはならない（MUST NOT、RFC 6750 §2）。
    // ヘッダーもフォームのボディも Bearer の方法（RFC 6750 §2.1 / §2.2）で、認証しようとしたスキームは決まるので、`Bearer` のチャレンジだけにエラーを入れる（RFC 9449 §7.2）。
    throw new UserInfoEndpointError(
      {
        status: 400,
        body: { error: 'invalid_request', error_description: 'Multiple access token methods are not allowed' },
      },
      { error: 'invalid_request' },
    );
  }
  const accessToken = headerToken || bodyToken;
  if (!accessToken) {
    // 認証情報のないリクエストへのチャレンジには `error` と `error_description` を付けない（RFC 6750 §3.1、RFC 9449 §7.2）。
    throw new UserInfoEndpointError(
      { status: 401, body: { error: 'invalid_token', error_description: 'Access token is required' } },
      'without-error',
    );
  }
  return accessToken;
}

/**
 * `Authorization` ヘッダの値から Bearer のトークンを返す。
 *
 * スキームは大文字と小文字を区別せずに照合し（RFC 7235 §2.1）、スキームの後ろの空白はいくつあってもすべて飛ばす（`"Bearer" 1*SP b64token`）。
 * トークンの値は変えずにそのまま返す。
 * Bearer 以外のスキームや、トークンの無い値には空文字を返す。
 *
 * @spec RFC 6750 §2.1
 */
function readBearerToken(authorizationHeader: string): string {
  return /^Bearer +(.*)$/i.exec(authorizationHeader)?.[1] ?? '';
}
