/**
 * CORS for the endpoints browser-based clients call (OAuth 2.1 §4.2): the
 * token endpoint, UserInfo, the protected endpoints of the features, and the
 * metadata documents (discovery, JWKS). Which policy a path has is the `cors`
 * of its route (ProviderRoute, endpoints/handler.ts); serveRoute()
 * (endpoints/serve.ts) puts the headers on every answer of the route. An
 * error the route throws is not one of them: the framework answers it.
 */
import { features } from './features/enabled.js';
import { corsHeadersOf } from './features/feature.js';
import type { ProviderRequest } from './http.js';

/**
 * The origins a browser may call the protected endpoints from: '*' for every
 * origin, or the one origin or the list of origins that may.
 */
export type CorsOrigins = string | readonly string[];

/** The CORS headers of an answer, before the origin of the request is known. */
export interface CorsPolicy {
  /** '*' answers every origin; a string or a list answers only those origins. */
  origins: CorsOrigins;
  allowMethods: readonly string[];
  allowHeaders: readonly string[];
  /** Response headers a browser lets the client read beside the CORS-safelisted ones; none when left out. */
  exposeHeaders?: readonly string[];
  /** Seconds a browser may cache the preflight answer. */
  maxAge: number;
}

/**
 * ルートの `cors` から、CORS の方針を作って返す。
 *
 * - `protected`: クライアントが直接呼ぶエンドポイント（トークンエンドポイント、UserInfo エンドポイントなど）の方針で、`corsOrigins` のオリジンを許可する（OAuth 2.1 §4.2）。
 *   有効な機能が `cors` のフックで挙げたリクエストヘッダーとレスポンスヘッダーも加える。
 * - `public`: 公開の文書（ディスカバリー、JWKS、RFC 8414 の認可サーバーのメタデータ）の方針で、すべてのオリジンに GET を許可する。
 */
export function corsPolicyOf(cors: 'protected' | 'public', corsOrigins: CorsOrigins): CorsPolicy {
  if (cors === 'public') {
    return { origins: '*', allowMethods: ['GET', 'OPTIONS'], allowHeaders: ['Content-Type'], maxAge: 600 };
  }
  const featureHeaders = corsHeadersOf(features);
  return {
    origins: corsOrigins,
    allowMethods: ['POST', 'GET', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type', ...featureHeaders.allowHeaders],
    exposeHeaders: featureHeaders.exposeHeaders,
    maxAge: 600,
  };
}

/**
 * リクエストに返す CORS のヘッダーを作って返す。
 *
 * `Vary: Origin` と、`policy` の許可するメソッド、許可するヘッダー、キャッシュしてよい秒数を必ず入れる。
 * `policy` の `exposeHeaders` に名前があれば、クライアントに読ませるレスポンスヘッダー（`Access-Control-Expose-Headers`）も入れる。
 * `resolveCorsOrigin()` がリクエストの `Origin` を許可すれば、`Access-Control-Allow-Origin` も入れる。
 */
export function corsHeaders(request: ProviderRequest, policy: CorsPolicy): Record<string, string> {
  const origin = resolveCorsOrigin(request.headers.origin, policy.origins);
  return {
    ...(origin && { 'Access-Control-Allow-Origin': origin }),
    Vary: 'Origin',
    'Access-Control-Allow-Methods': policy.allowMethods.join(','),
    'Access-Control-Allow-Headers': policy.allowHeaders.join(','),
    ...(policy.exposeHeaders?.length && { 'Access-Control-Expose-Headers': policy.exposeHeaders.join(',') }),
    'Access-Control-Max-Age': String(policy.maxAge),
  };
}

/**
 * `Access-Control-Allow-Origin` に入れる値を返す。
 *
 * `allowed` が一つの文字列（`*` か一つのオリジン）なら、リクエストの `Origin` にかかわらずその文字列を返す。
 * 配列なら、リクエストの `Origin` が含まれるときだけその値を返し、それ以外は `undefined` を返す（ヘッダーを付けない）。
 */
export function resolveCorsOrigin(requestOrigin: string | undefined, allowed: CorsOrigins): string | undefined {
  if (typeof allowed === 'string') return allowed;
  if (requestOrigin && allowed.includes(requestOrigin)) return requestOrigin;
  return undefined;
}
