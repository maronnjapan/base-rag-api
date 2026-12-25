import {
  toResponse,
  type EndpointInput,
  type EndpointResponse,
  type ProviderDependencies,
  type ProviderResponse,
  type ProviderRoute,
} from '../handler.js';
import { collectPublishedKeys } from './steps/collect-public-keys.js';
import { buildJwksDocument } from './steps/export-jwks.js';
import { respondJwks } from './steps/respond.js';

/**
 * JWKS endpoint (API layer).
 * Serves the public keys used to verify token signatures.
 *
 * Each block below calls one step of the endpoint (steps/), one box of
 * `maronn-oidc graph --detail steps --endpoint jwks`.
 */
export const jwksRoute = {
  path: '/.well-known/jwks.json',
  handlers: { GET: handleJwksRequest },
  cors: 'public',
} satisfies ProviderRoute;

/** 公開鍵の JWK Set を HTTP レスポンスにして返す。 */
async function handleJwksRequest({ deps }: EndpointInput): Promise<ProviderResponse> {
  return toResponse(await serveJwks(deps));
}

/** JWKS のステップを順に呼び、公開鍵の JWK Set を返すレスポンスの記述を返す。 */
async function serveJwks(deps: ProviderDependencies): Promise<EndpointResponse> {
  try {
    // [collect-public-keys] 登録済みの署名鍵をすべて集める
    const keys = collectPublishedKeys(deps);

    // [export-jwks] 公開鍵を JWK Set にまとめる — RFC 7517 §5
    const jwks = await buildJwksDocument(keys);

    // [respond] キャッシュ可能な JWK Set で応答する
    return respondJwks(jwks);
  } catch {
    // An empty key set (or a key that cannot be exported) is a configuration
    // problem of the OP, never the caller's.
    return { status: 500, body: { error: 'server_error' } };
  }
}
