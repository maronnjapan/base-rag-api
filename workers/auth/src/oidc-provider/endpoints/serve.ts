/**
 * How a route answers a request, on every framework: CORS, the HTTP methods
 * of the path, the dependencies of the request, and then the handler of the
 * endpoint. The framework only matches the path.
 */
import { corsHeaders, corsPolicyOf, type CorsOrigins } from '../cors.js';
import type { ProviderRequest, ProviderResponse } from '../http.js';
import { toResponse, type EndpointHandler, type EndpointInput, type ProviderRoute } from './handler.js';

/** What serveRoute() needs of the provider besides the route and the request. */
export interface ServeOptions<Input extends EndpointInput> {
  /** The origins the CORS policy of the protected endpoints allows. */
  corsOrigins: CorsOrigins;
  /**
   * Builds what the handler of the request takes. It runs only for a method
   * the path accepts, and returns undefined when the signing keys cannot be
   * used.
   */
  inputOf: () => Promise<Input | undefined>;
}

/**
 * ルートのパスに届いたリクエストに応答する。
 *
 * 次の順に処理する。
 * - CORS: `cors` のあるルートでは、プリフライト（`OPTIONS`）に 204 で応答し、ほかの応答にも CORS のヘッダーを付ける。
 * - HTTP メソッドの検査: パスで受け付けない HTTP メソッドには、`Allow` ヘッダーを付けて 405 で応答する。
 *   GET を受け付けるパスでは HEAD も受け付け、GET のハンドラーの応答からボディを除いて返す。
 * - 依存の組み立て: `inputOf()` を呼び、署名鍵を使えなければ 503 で応答する。
 * - ハンドラーの実行: そのメソッドのハンドラーの応答を返す。
 *
 * ハンドラーと `inputOf()` が投げたエラーは、そのまま呼び出し側へ伝わる。
 */
export async function serveRoute<Input extends EndpointInput>(
  route: ProviderRoute<Input>,
  request: ProviderRequest,
  options: ServeOptions<Input>,
): Promise<ProviderResponse> {
  if (route.cors === undefined) return answer(route, request, options);
  const cors = corsHeaders(request, corsPolicyOf(route.cors, options.corsOrigins));
  if (request.method === 'OPTIONS') return toResponse({ status: 204, headers: cors });
  const response = await answer(route, request, options);
  return { ...response, headers: { ...response.headers, ...cors } };
}

/** CORS のヘッダーを付ける前の応答を返す。 */
async function answer<Input extends EndpointInput>(
  route: ProviderRoute<Input>,
  request: ProviderRequest,
  options: ServeOptions<Input>,
): Promise<ProviderResponse> {
  const handler = handlerFor(route, request.method);
  if (handler === undefined) {
    return toResponse({ status: 405, headers: { Allow: Object.keys(route.handlers).join(', ') } });
  }
  const input = await options.inputOf();
  if (input === undefined) return signingKeysUnavailable();
  const response = await handler(input);
  return request.method === 'HEAD' ? { ...response, body: null } : response;
}

/**
 * HTTP メソッドのハンドラーを返し、パスで受け付けないメソッドなら `undefined` を返す。
 *
 * GET を受け付けるパスでは、HEAD にも GET のハンドラーを返す。
 * 汎用のサーバーは、GET を受け付けるところで HEAD も受け付けなければならず（RFC 9110 §9.1 の MUST）、HEAD の意味は GET と同じである（RFC 9110 §9.3.2）。
 */
function handlerFor<Input extends EndpointInput>(route: ProviderRoute<Input>, method: string): EndpointHandler<Input> | undefined {
  if (method === 'GET' || method === 'HEAD') return route.handlers.GET;
  if (method === 'POST') return route.handlers.POST;
  return undefined;
}

/**
 * 署名鍵を使えないときの 503 のエラーレスポンスを返す。
 *
 * ボディは `server_error` のエラーの JSON である。
 * 署名鍵を読み込めないとき（鍵のプロバイダの障害など）と、読み込んだ鍵の集合が OP の署名に使えないときに使う。
 */
function signingKeysUnavailable(): ProviderResponse {
  return toResponse({
    status: 503,
    body: { error: 'server_error', error_description: 'Failed to load signing key' },
  });
}
