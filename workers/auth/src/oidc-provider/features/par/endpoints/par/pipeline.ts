import { bindPushedDpopKey } from '../../../dpop/steps/bind-pushed-dpop-key.js';
import { dpopProofOf } from '../../../dpop/request.js';
import { requirePushedDpopNonce } from '../../../dpop/steps/require-pushed-dpop-nonce.js';
import { mtlsRequestOf } from '../../../mtls/request.js';
import { authenticateMtlsPushingClient } from '../../../mtls/steps/authenticate-mtls-pushing-client.js';
import {
  toResponse,
  type EndpointInput,
  type EndpointResponse,
  type ProviderDependencies,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderRoute,
  type ResponseHeaders,
} from '../../../../endpoints/handler.js';
import { pushedAuthorizationRequestOf } from '../../request.js';
import { authenticatePushingClient } from './steps/authenticate-client.js';
import { parsePushedAuthorizationRequest } from './steps/parse-request.js';
import { respondParError } from './steps/respond-error.js';
import { respondPar } from './steps/respond.js';
import { storePushedRequest } from './steps/store-request.js';
import { validatePushedRequest } from './steps/validate-request.js';

/**
 * Pushed Authorization Requests (RFC 9126).
 *
 * Enable this endpoint with `--enable par` or `--fapi2`.
 *
 * The client POSTs the authorization request parameters here (back channel,
 * authenticated) and receives a short-lived `request_uri` reference that it
 * then passes to /authorize. Each block below calls one step (one box of
 * `maronn-oidc graph --detail steps --endpoint par`).
 *
 * With the dpop extension, the (feature: dpop) block after client
 * authentication rejects a pushed dpop_jkt that is not a JWK Thumbprint (400
 * invalid_request, with or without a DPoP header), checks the DPoP proof of a
 * request that has a DPoP header and pushes the request with its key as
 * dpop_jkt, so the code issued for the request_uri is bound to that key
 * (RFC 9449 §10.1). Without the block the pushed parameters are validated and
 * stored as they came. With dpopNonceRequiredAtAuthorizationServer, the
 * (feature: dpop) block before client authentication gives every response
 * from then on to a request with a DPoP header a new nonce of the
 * authorization server (DPoP-Nonce) and rejects a proof without a nonce it
 * recently provided (400 use_dpop_nonce), or a DPoP header that is not one
 * well-formed DPoP proof (400 invalid_dpop_proof). Two of those responses
 * carry no nonce: the 400 invalid_dpop_proof for a DPoP header with two
 * values, an empty value or whitespace, and the 500 for a nonce secret
 * shorter than 32 bytes.
 *
 * NOTE (RFC 9126 §2.3): request size limits (413) and rate limiting (429) are
 * deliberately left to the deployment layer (reverse proxy / platform), not
 * implemented here. This endpoint is unauthenticated until the client
 * credentials are checked, so put a rate limit in front of it in production.
 *
 * With the mtls extension, the (feature: mtls) block before client
 * authentication compares the client certificate of the request with the
 * certificates of a client registered with self_signed_tls_client_auth, or
 * with the subject of a client registered with tls_client_auth, and
 * [authenticate-client] takes its result as the authentication of the client
 * (RFC 8705 §2.1 / §2.2).
 */
export const parRoute = {
  path: '/par',
  handlers: { POST: handlePushedAuthorizationRequest },
  cors: 'protected',
} satisfies ProviderRoute;

/** プッシュされた認可リクエストを処理し、結果を HTTP レスポンスにして返す。 */
async function handlePushedAuthorizationRequest({ deps, request }: EndpointInput): Promise<ProviderResponse> {
  const responseHeaders: ResponseHeaders = {};
  return toResponse(await pushAuthorizationRequest(deps, request, responseHeaders), responseHeaders);
}

/**
 * PAR エンドポイントのステップを順に呼び、`request_uri` を返す 201 のレスポンスかエラーレスポンスの記述を返す。
 *
 * `responseHeaders` は、どの応答にも付けるヘッダーをステップが書く入れ物である（機能のブロックが `DPoP-Nonce` を書く）。
 */
async function pushAuthorizationRequest(deps: ProviderDependencies, request: ProviderRequest, responseHeaders: ResponseHeaders): Promise<EndpointResponse> {
  try {
    // [parse-request] プッシュされた認可リクエストを解析する — RFC 9126 §2.1 / RFC 6749 §3.1
    const { params, authorization } = parsePushedAuthorizationRequest(await pushedAuthorizationRequestOf(request));

    // [require-pushed-dpop-nonce] (feature: dpop) プッシュする DPoP proof に認可サーバーの nonce を求め、次の nonce を渡す — RFC 9449 §8 / §8.2 / §11.3
    const { dpopNonceRejection, dpopNonceCheckedAt } = await requirePushedDpopNonce(deps, dpopProofOf(request), responseHeaders);
    if (dpopNonceRejection) return dpopNonceRejection;

    // [authenticate-mtls-pushing-client] (feature: mtls) クライアント証明書でクライアントを認証する — RFC 8705 §2 / §2.1 / §2.2
    const mutualTls = await authenticateMtlsPushingClient(deps, mtlsRequestOf(request), params);

    // [authenticate-client] プッシュしたクライアントを認証する — RFC 9126 §2.1
    const { clientId, pushedParams } = await authenticatePushingClient(deps, params, authorization, mutualTls);

    // [bind-pushed-dpop-key] (feature: dpop) プッシュした認可リクエストを DPoP の鍵に束縛する — RFC 9449 §10.1
    const { dpopBoundParams, dpopRejection } = await bindPushedDpopKey(deps, dpopProofOf(request), pushedParams, dpopNonceCheckedAt);
    if (dpopRejection) return dpopRejection;

    // [validate-request] /authorize と同じ規則でリクエストを検証する — RFC 9126 §2.1
    await validatePushedRequest(deps, dpopBoundParams ?? pushedParams);

    // [store-request] 新しい request_uri でリクエストを保存する — RFC 9126 §2.2 / §7.1
    const parResponse = await storePushedRequest(deps, clientId, dpopBoundParams ?? pushedParams);

    // [respond] 201 で応答する（no-store） — RFC 9126 §2.2
    return respondPar(parResponse);
  } catch (error) {
    return respondParError(error);
  }
}
