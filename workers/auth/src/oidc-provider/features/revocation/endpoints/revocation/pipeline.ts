import { mtlsRequestOf } from '../../../mtls/request.js';
import { authenticateMtlsRevocationClient } from '../../../mtls/steps/authenticate-mtls-revocation-client.js';
import {
  toResponse,
  type EndpointInput,
  type EndpointResponse,
  type ProviderDependencies,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderRoute,
} from '../../../../endpoints/handler.js';
import { revocationRequestOf } from '../../request.js';
import { authenticateRevocationClient } from './steps/authenticate-client.js';
import { parseRevocationRequest } from './steps/parse-request.js';
import { resolveRevocationTokenTarget } from './steps/resolve-token.js';
import { respondRevocationError } from './steps/respond-error.js';
import { respondRevocation } from './steps/respond.js';
import { revokeToken } from './steps/revoke-token.js';

/**
 * Token Revocation endpoint (API layer).
 * RFC 7009 Section 2
 *
 * Each block below calls one step (one box of
 * `maronn-oidc graph --detail steps --endpoint revocation`): parse the
 * request, authenticate the client, resolve the token, revoke it with its
 * grant siblings, and answer. A step that throws ends in
 * respondRevocationError().
 *
 * Confidential clients authenticate with their registered secret method. Public
 * clients registered with token_endpoint_auth_method=none identify themselves
 * with client_id only (RFC 7009 §2.1).
 * Always returns 200 OK with no body for both "revoked" and "not found" cases
 * to prevent client side-channels (RFC 7009 Section 2.2).
 *
 * With the mtls extension, the (feature: mtls) block before client
 * authentication compares the client certificate of the request with the
 * certificates of a client registered with self_signed_tls_client_auth, or
 * with the subject of a client registered with tls_client_auth, and
 * [authenticate-client] takes its result as the authentication of the client
 * (RFC 8705 §2.1 / §2.2).
 */
export const revocationRoute = {
  path: '/revoke',
  handlers: { POST: handleRevocationRequest },
  cors: 'protected',
} satisfies ProviderRoute;

/** 失効リクエストを処理し、結果を HTTP レスポンスにして返す。 */
async function handleRevocationRequest({ deps, request }: EndpointInput): Promise<ProviderResponse> {
  return toResponse(await revoke(deps, request));
}

/**
 * 失効エンドポイントのステップを順に呼び、空のボディの 200 かエラーのレスポンスの記述を返す。
 */
async function revoke(deps: ProviderDependencies, request: ProviderRequest): Promise<EndpointResponse> {
  try {
    // [parse-request] 失効リクエストを解析する — RFC 7009 §2.1
    const { params, authorization } = parseRevocationRequest(await revocationRequestOf(request));

    // [authenticate-mtls-revocation-client] (feature: mtls) クライアント証明書でクライアントを認証する — RFC 8705 §2 / §2.1 / §2.2
    const mutualTls = await authenticateMtlsRevocationClient(deps, mtlsRequestOf(request), params);

    // [authenticate-client] クライアントを認証する — RFC 7009 §2.1 / OAuth 2.1 §2.3
    const authenticatedClientId = await authenticateRevocationClient(deps, params, authorization, mutualTls);

    // [resolve-token] 提示されたトークンを取得する — RFC 7009 §2.1
    const { token, resolved } = await resolveRevocationTokenTarget(deps, params, authenticatedClientId);

    // [revoke-token] トークンと同じグラントのトークンを失効させる — RFC 7009 §2.1
    await revokeToken(deps, token, resolved, authenticatedClientId);

    // [respond] 空のボディの 200 で応答する — RFC 7009 §2.2
    return respondRevocation();
  } catch (error) {
    return respondRevocationError(error);
  }
}
