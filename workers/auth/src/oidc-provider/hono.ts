/**
 * The provider on Hono: the one file of the provider that knows the framework.
 *
 * It registers the paths of the provider, turns the request of Hono into the
 * values the provider takes (toProviderRequest()), and sends the values the
 * provider answers with (toHonoResponse()). Everything between the two mappers
 * (CORS, the HTTP methods of a path, the endpoints, the screens) is the
 * provider's own (app.ts) and runs on any framework.
 *
 * To move to another framework, write this file for it: register the same
 * paths and write the same two mappers.
 */
import type { Context, Hono } from 'hono';
import type { StatusCode } from 'hono/utils/http-status';
import { createProvider, type OidcProviderAppOptions } from './app.js';
import type { ProviderRequest, ProviderResponse } from './http.js';

export type ApplyOidcOptions = OidcProviderAppOptions;

/**
 * 既存の Hono のアプリに OP を組み込む。
 *
 * OP の各パスを、すべての HTTP メソッドを受け付けるルートとして登録する。
 * 受け付けない HTTP メソッドへの 405 とプリフライトへの応答は OP が返すので、ここではメソッドを選ばない。
 * 処理の途中で投げられたエラーは、Hono のエラーハンドラー（`app.onError()`）へ伝わる。
 * そのときの応答はアプリのものなので、OP の CORS のヘッダーは付かない。
 *
 * @example
 * ```ts
 * import { Hono } from 'hono';
 * import { applyOidc } from './oidc-provider/hono.js';
 *
 * const app = new Hono();
 * app.get('/', (c) => c.text('Hello World'));
 * applyOidc(app, { signingKeyProvider: yourProvider });
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyOidc(app: Hono<any>, options: ApplyOidcOptions): void {
  const provider = createProvider(options);
  for (const route of provider.routes) {
    app.all(route.path, async (c) => toHonoResponse(c, await provider.handle(route, toProviderRequest(c))));
  }
}

/**
 * Hono のリクエストを、OP が受け取る値に変換して返す。
 *
 * HEAD は GET にして渡す。
 * Hono は、ミドルウェアが終わった後に HEAD の応答からボディを除くので、ボディから `ETag` を作る `hono/etag` は、HEAD にも GET と同じ値を付ける。
 */
function toProviderRequest(c: Context): ProviderRequest {
  return {
    method: c.req.method === 'HEAD' ? 'GET' : c.req.method,
    query: new URL(c.req.url).search,
    headers: c.req.header(),
    readBody: () => c.req.text(),
    env: c.env,
  };
}

/**
 * OP の応答を、Hono のレスポンスに変換して返す。
 *
 * アプリのミドルウェアが先に設定したヘッダーも残す。
 * 同じ名前のヘッダーは OP の値にし、`Set-Cookie` だけは両方を残す。
 * ヘッダーを `c.header()` で一つずつ書くのは、`c.body()` の引数で渡すと、ミドルウェアが `c.res` に設定したヘッダー（`hono/cors` など）が OP の値を上書きするからである。
 */
function toHonoResponse(c: Context, { status, headers, cookies, body }: ProviderResponse): Response {
  for (const [name, value] of Object.entries(headers)) c.header(name, value);
  for (const cookie of cookies) c.header('Set-Cookie', cookie, { append: true });
  return c.newResponse(body, status as StatusCode);
}
