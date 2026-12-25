import type { TokenRequestParams } from '../../../core/index.js';
import { type TokenRequestBody, TokenEndpointError } from '../response.js';
import { step } from '../../step.js';

export const meta = step({
  id: 'parse-request',
  endpoint: 'token',
  kind: 'parse',
  label: 'トークンリクエストを解析する',
  spec: 'RFC 6749 §4.1.3 / §3.2',
  function: 'parseTokenRequest',
  consumes: ['request'],
  produces: ['params', 'authorization'],
  removable: false,
});

/**
 * パラメータの `grant_type` が文字列なら true を返す。
 *
 * true のとき、TypeScript はパラメータを `TokenRequestParams` として扱う（型の絞り込み）。
 * オブジェクトでない値と、必須の `grant_type` がない値には false を返す。
 */
function isTokenRequestParams(
  params: unknown,
): params is TokenRequestParams {
  if (typeof params !== 'object' || params === null) return false;
  const p = params as Record<string, unknown>;
  return typeof p['grant_type'] === 'string';
}

/**
 * `Content-Type` がフォームの形式なら true を返す。
 *
 * トークンリクエストのボディは `application/x-www-form-urlencoded` でなければならない（MUST）。
 * メディアタイプは大文字と小文字を区別せず（RFC 9110 §8.3.1）、`; charset=UTF-8` のようなパラメータが付くことがあるので、値を小文字にし、最初の `;` から後ろを捨ててから比べる。
 *
 * @spec RFC 6749 §4.1.3
 * @spec RFC 6749 付録 B
 * @spec OIDC Core 1.0 §3.1.3.1
 */
function isFormUrlEncoded(contentType: string): boolean {
  const [mediaType = ''] = contentType.toLowerCase().split(';');
  return mediaType.trim() === 'application/x-www-form-urlencoded';
}

/** トークンリクエストから取り出した、まだ検証していない値。 */
export interface TokenRequestInput {
  /** `Content-Type` ヘッダーの値。無ければ `null`。 */
  contentType: string | null;
  /** `Authorization` ヘッダーの値。無ければ `null`。 */
  authorization: string | null;
  /** ボディの文字列。読めなかったときは `null`。 */
  body: string | null;
}

/**
 * ボディと `Authorization` ヘッダーの値を解析して返す。
 *
 * 引数は、リクエストから取り出したままの値である（`tokenRequestOf()`、request.ts）。
 * ボディはフォームの形式（`application/x-www-form-urlencoded`）として読み、パラメータの名前と値の組にして返す。
 * `Authorization` ヘッダーがなければ、空文字列を返す。
 *
 * 次のリクエストは、トークンのパラメータとして使う前に、`TokenEndpointError`（400、`invalid_request`）を投げて拒否する。
 * - ボディが `application/x-www-form-urlencoded` でない。
 * - 同じパラメータが繰り返されている。
 * - `grant_type` がない。
 *
 * @spec RFC 6749 §4.1.3
 * @spec RFC 6749 §3.2
 * @spec OIDC Core 1.0 §3.1.3.1
 * @throws {Error} ボディを読めなかったとき（500 の `server_error` で応答する）
 */
export function parseTokenRequest(input: TokenRequestInput): { params: TokenRequestBody; authorization: string } {
  // ボディが `application/x-www-form-urlencoded` でなければ（`multipart/form-data` や `application/json` など）、解析する前に `invalid_request` で拒否する（RFC 6749 §4.1.3、OIDC Core 1.0 §3.1.3.1）。
  // 解析する前に拒否するので、フォームでないボディがトークンのパラメータとして使われることはない。
  const contentType = input.contentType ?? '';
  if (!isFormUrlEncoded(contentType)) {
    throw new TokenEndpointError({
      status: 400,
      body: { error: 'invalid_request', error_description: 'Token requests must use application/x-www-form-urlencoded' },
    });
  }
  if (input.body === null) throw new Error('The body of the token request could not be read');

  // 同じパラメータが繰り返されていたら、`invalid_request` で拒否する（RFC 6749 §3.2）。
  // 繰り返された値を最後の一つにまとめず、生のボディを `URLSearchParams` で順に読み、重複した名前を見つける。
  const rawBody = input.body;
  const searchParams = new URLSearchParams(rawBody);
  const rawParams: Record<string, string> = {};
  const seen = new Set<string>();
  let duplicateKey: string | undefined;
  for (const [key, value] of searchParams) {
    if (seen.has(key)) {
      duplicateKey = key;
      break;
    }
    seen.add(key);
    rawParams[key] = value;
  }
  const authorization = input.authorization ?? '';

  if (duplicateKey !== undefined) {
    throw new TokenEndpointError({
      status: 400,
      body: { error: 'invalid_request', error_description: `Parameter "${duplicateKey}" must not be repeated` },
    });
  }

  if (!isTokenRequestParams(rawParams)) {
    throw new TokenEndpointError({
      status: 400,
      body: { error: 'invalid_request', error_description: 'Missing required parameter: grant_type' },
    });
  }

  return { params: rawParams, authorization };
}
