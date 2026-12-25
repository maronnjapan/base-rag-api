/**
 * The contract between a framework and the endpoints of the provider.
 *
 * A request goes through three steps, and only the first and the last know
 * the framework:
 *
 *   1. The file of the framework (hono.ts, nextjs.ts, ...) turns the request
 *      of the framework into a ProviderRequest (http.ts), which is plain values.
 *   2. serveRoute() (serve.ts) answers it with the ProviderRoute of its path:
 *      CORS, the methods of the path, the dependencies, and then the
 *      EndpointHandler of the method. The answer is a ProviderResponse
 *      (http.ts), which is plain values too.
 *   3. The file of the framework sends that answer with the framework.
 *
 * An endpoint exports its ProviderRoute (tokenRoute of token/pipeline.ts,
 * authorizeRoute of the screen routing layer of authorize/). Its handlers take
 * the values of the request out with a mapper (request.ts), run the steps with
 * them, and turn what the steps return into a ProviderResponse. Neither this
 * file nor any endpoint imports a framework, so the same endpoints run on
 * every one of them.
 */
import type { ProviderDependencies } from '../dependencies.js';
import type { ProviderEdge } from '../edge.js';
import type { ProviderRequest, ProviderResponse } from '../http.js';
import type { EndpointResponse, ResponseHeaders } from './response.js';

export type { ProviderDependencies } from '../dependencies.js';
export type { ProviderEdge } from '../edge.js';
export type { ProviderRequest, ProviderResponse } from '../http.js';
export type { EndpointResponse, ResponseHeaders } from './response.js';
export type { TokenBinding } from '../token-binding.js';

/** What the provider hands to the handler of an endpoint for one request. */
export interface EndpointInput {
  /** The request, of which a mapper (request.ts) takes out the values the steps read. */
  request: ProviderRequest;
  /** The dependencies of the provider for this request (createProviderDependencies() of app.ts). */
  deps: ProviderDependencies;
  /** The functions of the app that read the request, which the steps must not take (edge.ts). */
  edge: ProviderEdge;
}

/** Answers the requests of one HTTP method of a route. */
export type EndpointHandler<Input extends EndpointInput = EndpointInput> = (input: Input) => ProviderResponse | Promise<ProviderResponse>;

/** One path the provider answers. */
export interface ProviderRoute<Input extends EndpointInput = EndpointInput> {
  /** The path, without a trailing slash and without parameters. */
  path: string;
  /**
   * The handler of each HTTP method the path accepts. The handler of GET
   * answers HEAD too, and any other method is answered with 405.
   */
  handlers: {
    readonly GET?: EndpointHandler<Input>;
    readonly POST?: EndpointHandler<Input>;
  };
  /**
   * 'protected': the CORS policy of the token endpoint (the origins of
   * OidcProviderOptions.corsOrigins). 'public': the CORS policy of the
   * discovery document and the JWKS (every origin may GET it). Leave it out
   * for a page the browser navigates to.
   */
  cors?: 'protected' | 'public';
}

/**
 * レスポンスの記述を、フレームワークのファイルが送る値にして返す。
 *
 * ヘッダーには `responseHeaders`（途中のステップが決めたもの。`DPoP-Nonce` など）と `response.headers` を入れ、同じ名前なら `response.headers` の値にする。
 * `response.headers` の `Set-Cookie` は、OP の Cookie と同じ `cookies` に入れる。`headers` に残すと、Hono のアプリが付けた Cookie が消える。
 * ボディは、`text` があればそのまま、なければ `body` を JSON（`application/json`）にし、どちらもなければ `null` にする。
 */
export function toResponse(response: EndpointResponse, responseHeaders: ResponseHeaders = {}): ProviderResponse {
  const { status, body, text } = response;
  const all = Object.entries({ ...responseHeaders, ...response.headers });
  const cookies = all.filter(([name]) => name.toLowerCase() === 'set-cookie').map(([, value]) => value);
  const headers = Object.fromEntries(all.filter(([name]) => name.toLowerCase() !== 'set-cookie'));
  if (text !== undefined || body === undefined) return { status, headers, cookies, body: text ?? null };
  return { status, headers: { 'Content-Type': 'application/json', ...headers }, cookies, body: JSON.stringify(body) };
}
