import { issueClientCredentialsToken } from '../../features/client-credentials/steps/dispatch-client-credentials.js';
import { dpopProofOf } from '../../features/dpop/request.js';
import { requireTokenDpopNonce } from '../../features/dpop/steps/require-dpop-nonce.js';
import { validateDpopGrantBinding } from '../../features/dpop/steps/validate-dpop-grant-binding.js';
import { verifyDpopTokenRequest } from '../../features/dpop/steps/verify-dpop-proof.js';
import { mtlsRequestOf } from '../../features/mtls/request.js';
import { authenticateMtlsTokenClient } from '../../features/mtls/steps/authenticate-mtls-client.js';
import { bindClientCertificate } from '../../features/mtls/steps/bind-client-certificate.js';
import { validateCertificateGrantBinding } from '../../features/mtls/steps/validate-certificate-grant-binding.js';
import { decideRefreshTokenIssuance } from '../../features/refresh-token/steps/decide-refresh-token-issuance.js';
import { issueRefreshToken } from '../../features/refresh-token/steps/issue-refresh-token.js';
import { revokeRotatedRefreshToken } from '../../features/refresh-token/steps/revoke-rotated-refresh-token.js';
import { validateRefreshTokenGrant } from '../../features/refresh-token/steps/validate-refresh-token-grant.js';
import {
  toResponse,
  type EndpointInput,
  type EndpointResponse,
  type ProviderDependencies,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderRoute,
  type ResponseHeaders,
} from '../handler.js';
import { tokenRequestOf } from './request.js';
import { authenticateTokenClient } from './steps/authenticate-client.js';
import { buildTokenResponse } from './steps/build-token-response.js';
import { issueAccessToken } from './steps/issue-access-token.js';
import { issueIdToken } from './steps/issue-id-token.js';
import { parseTokenRequest } from './steps/parse-request.js';
import { requireSenderConstraint } from './steps/require-sender-constraint.js';
import { persistAccessToken } from './steps/persist-access-token.js';
import { resolveTokenAcrAmr } from './steps/resolve-acr-amr.js';
import { resolveTokenSubject } from './steps/resolve-subject.js';
import { respondTokenError } from './steps/respond-error.js';
import { respondToken } from './steps/respond.js';
import { selectTokenSigningKeys } from './steps/select-signing-keys.js';
import { validateAuthorizationCodeGrant } from './steps/validate-authorization-code-grant.js';
import { validateTokenGrantType } from './steps/validate-grant-type.js';

/**
 * Token endpoint (API layer).
 * OIDC Core 1.0 Section 3.1.3 / RFC 6749 Section 4.1.3
 *
 * Each block below calls one step (one box of
 * `maronn-oidc graph --detail steps --endpoint token`): parse the request,
 * authenticate the client, dispatch the grants a feature answers, validate
 * the grant, select the keys, resolve the subject, issue and store the
 * tokens, and answer. Delete a block to drop that step, or insert your own
 * logic between two blocks. A block whose marker names a feature belongs to
 * that feature, and its step is in features/<id>/. A step that throws ends in
 * respondTokenError().
 *
 * The blocks of the features that bind tokens, after client authentication,
 * each decide a binding or none (certificateTokenBinding, dpopTokenBinding).
 * The [require-sender-constraint] block takes the first of them that decided
 * as what the tokens are bound to (tokenBinding, token-binding.ts), and every
 * grant below then binds the access token it issues to it. Without a binding
 * the tokens are Bearer tokens, unless
 * config.requireSenderConstrainedAccessTokens is set: that block then rejects
 * the request (FAPI 2.0 Security Profile §5.3.2.1).
 * With the mtls extension, the (feature: mtls) block before client
 * authentication compares the client certificate of the request with the
 * certificates of a client registered with self_signed_tls_client_auth, or
 * with the subject of a client registered with tls_client_auth, and
 * [authenticate-client] takes its result as the authentication of the client
 * (RFC 8705 §2.1 / §2.2). The (feature: mtls) blocks after client
 * authentication reject a refresh token bound to a client certificate unless
 * the request presents that certificate, bind the access tokens of a client
 * registered with tls_client_certificate_bound_access_tokens (and the refresh
 * token of a public one) to the client certificate of the request, and reject
 * a request of such a client without a client certificate, or with a DPoP
 * header.
 * With the dpop extension, the (feature: dpop) blocks check the DPoP proof,
 * reject a request without one from a client registered with
 * dpop_bound_access_tokens, bind the tokens to the key of the proof (and the
 * refresh token of a public client) and reject a code or refresh token bound
 * to a key unless the proof is of that key. With
 * dpopNonceRequiredAtAuthorizationServer, the (feature: dpop) block before
 * client authentication gives every response from then on to a request with
 * a DPoP header a new nonce of the authorization server (DPoP-Nonce) and
 * rejects a proof without a nonce it recently provided (use_dpop_nonce), or a
 * DPoP header that is not one well-formed DPoP proof (invalid_dpop_proof).
 * Two of those responses carry no nonce: the 400 invalid_dpop_proof for a
 * DPoP header with two values, an empty value or whitespace, and the 500 for
 * a nonce secret shorter than 32 bytes.
 *
 * With the wag-draft-02 feature, the (feature: wag-draft-02) block right
 * after the request is parsed answers a Workload Authorization Grant
 * (draft-carleton-workload-authz-grant-02: a jwt-bearer assertion of typ
 * oauth-wag+jwt). It comes before client authentication because that grant
 * requires none and no client is registered per Agent. It leaves a request
 * that presents client credentials to client authentication, and the
 * (feature: wag-draft-02) block right after it answers the grant of a
 * request that passed. The access tokens of both blocks are Bearer tokens,
 * with or without the dpop and mtls extensions, so both blocks refuse the
 * grant (invalid_request) while config.requireSenderConstrainedAccessTokens
 * is set.
 */
export const tokenRoute = {
  path: '/token',
  handlers: { POST: handleTokenRequest },
  cors: 'protected',
} satisfies ProviderRoute;

/** トークンリクエストを処理し、結果を HTTP レスポンスにして返す。 */
async function handleTokenRequest({ deps, request }: EndpointInput): Promise<ProviderResponse> {
  const responseHeaders: ResponseHeaders = {};
  return toResponse(await token(deps, request, responseHeaders), responseHeaders);
}

/**
 * トークンエンドポイントのステップを順に呼び、トークンレスポンスかエラーレスポンスの記述を返す。
 *
 * `responseHeaders` は、どの応答にも付けるヘッダーをステップが書く入れ物である（機能のブロックが `DPoP-Nonce` を書く）。
 */
async function token(deps: ProviderDependencies, request: ProviderRequest, responseHeaders: ResponseHeaders): Promise<EndpointResponse> {
  try {
    // [parse-request] トークンリクエストを解析する — RFC 6749 §4.1.3 / §3.2
    const { params, authorization } = parseTokenRequest(await tokenRequestOf(request));

    // [require-dpop-nonce] (feature: dpop) DPoP proof に認可サーバーの nonce を求め、次の nonce を渡す — RFC 9449 §8 / §8.2 / §11.3
    const dpopNonceCheckedAt = await requireTokenDpopNonce(deps, dpopProofOf(request), responseHeaders);

    // [authenticate-mtls-client] (feature: mtls) クライアント証明書でクライアントを認証する — RFC 8705 §2 / §2.1 / §2.2
    const mutualTls = await authenticateMtlsTokenClient(deps, mtlsRequestOf(request), params);

    // [authenticate-client] クライアントを認証する — OAuth 2.1 §2.3 / OIDC Core 1.0 §9
    const { tokenClient, authenticatedClientId } = await authenticateTokenClient(deps, params, authorization, mutualTls);

    // [validate-certificate-grant-binding] (feature: mtls) リフレッシュトークンを束縛した証明書を確かめる — RFC 8705 §4
    await validateCertificateGrantBinding(deps, mtlsRequestOf(request), params, authenticatedClientId);

    // [bind-client-certificate] (feature: mtls) クライアント証明書を確かめ、トークンを束縛する証明書を決める — RFC 8705 §3 / §3.1 / §3.4 / §4
    const certificateTokenBinding = await bindClientCertificate(mtlsRequestOf(request), tokenClient);

    // [verify-dpop-proof] (feature: dpop) DPoP proof を検証し、トークンを束縛する鍵を決める — RFC 9449 §4.3 / §5 / §5.2
    const { dpopJkt, dpopTokenBinding } = await verifyDpopTokenRequest(deps, dpopProofOf(request), tokenClient, dpopNonceCheckedAt);

    // [validate-dpop-grant-binding] (feature: dpop) 認可コードとリフレッシュトークンを束縛した鍵を確かめる — RFC 9449 §5 / §10
    await validateDpopGrantBinding(deps, params, authenticatedClientId, dpopJkt);

    // [require-sender-constraint] 送信者制約のないトークンの発行を断る — FAPI 2.0 Security Profile §5.3.2.1 / RFC 6749 §5.2
    // 発行するトークンを束縛する値（token-binding.ts）は、束縛の方法を持つ機能のブロックのうち、先に決めたものの値である。
    // どのブロックも決めなければ undefined で、Bearer トークンを発行する。
    const tokenBinding = requireSenderConstraint(deps, certificateTokenBinding ?? dpopTokenBinding);

    // [dispatch-client-credentials] (feature: client-credentials) client_credentials グラントに応答する — RFC 6749 §4.4 / OAuth 2.1 §4.2
    const clientCredentialsResponse = await issueClientCredentialsToken(deps, params, tokenClient, tokenBinding);
    if (clientCredentialsResponse) return clientCredentialsResponse;

    // [validate-grant-type] grant_type を検証する — RFC 6749 §5.2
    const grantType = validateTokenGrantType(params, tokenClient);

    // [validate-refresh-token-grant] (feature: refresh-token) refresh_token グラントを検証する — OAuth 2.1 §4.3.1 / RFC 6749 §6
    const refreshTokenRequest = await validateRefreshTokenGrant(deps, params, authenticatedClientId, grantType);

    // [validate-authorization-code-grant] authorization_code グラントを検証する — OAuth 2.1 §4.1.2 / RFC 7636 / OIDC Core 1.0 §3.1.3.2
    const validatedRequest =
      refreshTokenRequest ?? (await validateAuthorizationCodeGrant(deps, params, authenticatedClientId));

    // [select-signing-keys] 署名鍵を選ぶ — OIDC Dynamic Client Registration 1.0 §2 (id_token_signed_response_alg)
    const { signingKey, idTokenSigningKey } = await selectTokenSigningKeys(deps, authenticatedClientId);

    // [resolve-subject] サブジェクト、auth_time、nonce を取り出す — OIDC Core 1.0 §12.2
    const { subject, authTime, nonce } = await resolveTokenSubject(deps, validatedRequest);

    // [decide-refresh-token-issuance] (feature: refresh-token) リフレッシュトークンを発行するか決める — OIDC Core 1.0 §11 / RFC 9700 §4.14
    const refreshTokenDecision = decideRefreshTokenIssuance(deps, tokenClient, validatedRequest);

    // [resolve-acr-amr] トークンに含める acr と amr を決める — OIDC Core 1.0 §3.1.2.1 / §12.1 / RFC 9068 §2.2.1
    const { acr, amr } = await resolveTokenAcrAmr(deps, { subject, validatedRequest });

    // [issue-access-token] アクセストークンを発行する — RFC 9068 §2.2 / §2.2.1 / §3
    // One timestamp for the whole response so the issued tokens and the stored
    // token metadata agree on iat / exp.
    const issuedAt = Math.floor(Date.now() / 1000);
    const { accessToken, accessTokenPayload, audience } = await issueAccessToken(deps, { signingKey, subject, validatedRequest, issuedAt, acr, binding: tokenBinding });

    // [issue-id-token] ID トークンを発行する — OIDC Core 1.0 §3.1.3.6 / §12.1
    const idToken = await issueIdToken(deps, { idTokenSigningKey, accessToken, subject, authTime, nonce, validatedRequest, issuedAt, acr, amr });

    // [persist-access-token] アクセストークンのレコードを保存する — RFC 7662 §2.2 / OIDC Core 1.0 §5.5 / RFC 9470 §6.2
    await persistAccessToken(deps, { accessToken, accessTokenPayload, subject, validatedRequest, issuedAt, audience, acr, binding: tokenBinding });

    // [issue-refresh-token] (feature: refresh-token) リフレッシュトークンを発行して保存する — OAuth 2.1 §4.3.1 / §6.1
    const refreshToken = await issueRefreshToken(deps, {
      decision: refreshTokenDecision,
      subject,
      authTime,
      nonce,
      validatedRequest,
      issuedAt,
      audience,
      acr,
      amr,
      binding: tokenBinding,
    });

    // [revoke-rotated-refresh-token] (feature: refresh-token) 古いリフレッシュトークンを失効させる — OAuth 2.1 §4.3.1
    await revokeRotatedRefreshToken(deps, params, validatedRequest);

    // [build-token-response] トークンレスポンスのボディを組み立てる — OIDC Core 1.0 §3.1.3.3 / RFC 6749 §5.1
    const tokenResponse = buildTokenResponse(deps, { accessToken, idToken, refreshToken, validatedRequest, binding: tokenBinding });

    // [respond] 応答する（no-store） — RFC 6749 §5.1
    return respondToken(tokenResponse);
  } catch (error) {
    return respondTokenError(error);
  }
}
