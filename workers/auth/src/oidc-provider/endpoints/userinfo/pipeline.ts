import { dpopProofOf } from '../../features/dpop/request.js';
import { readDpopUserInfoRequest } from '../../features/dpop/steps/read-dpop-access-token.js';
import { verifyDpopUserInfoAccess } from '../../features/dpop/steps/verify-dpop-access-token.js';
import { mtlsRequestOf } from '../../features/mtls/request.js';
import { verifyCertificateBoundUserInfoAccess } from '../../features/mtls/steps/verify-certificate-bound-access-token.js';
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
import { userInfoRequestOf } from './request.js';
import { BEARER_CHALLENGE, type UserInfoChallenges } from './response.js';
import { buildUserInfoResponse } from './steps/build-response.js';
import { parseUserInfoRequest } from './steps/parse-access-token.js';
import { resolveUserInfoToken } from './steps/resolve-access-token.js';
import { resolveUserInfoResponseClaims } from './steps/resolve-claims.js';
import { respondUserInfoError } from './steps/respond-error.js';
import { respondUserInfo } from './steps/respond.js';

/**
 * UserInfo endpoint (API layer).
 * OIDC Core 1.0 Section 5.3
 *
 * Each block below calls one step of the endpoint (steps/), one box of
 * `maronn-oidc graph --detail steps --endpoint userinfo`: read the Bearer
 * token, resolve and validate it, resolve the claims it may see, build the
 * response (JSON, or a signed JWT when the client registered
 * userinfo_signed_response_alg) and answer. A step that throws ends in
 * respondUserInfoError(), with the challenges of the schemes the endpoint
 * accepts.
 *
 * With the dpop extension, the (feature: dpop) block before the Bearer token
 * adds the DPoP challenge beside the Bearer one, rejects a token sent with
 * both schemes, and reads a token presented with the DPoP scheme and checks
 * its DPoP proof; the one after the token is resolved checks that the key the
 * token is bound to matches how it was presented (RFC 9449 §7.1 / §7.2). With
 * dpopNonceRequiredAtResourceServer, the first block gives every response
 * from then on to a request presented with the DPoP scheme a new nonce of the
 * protected resource (DPoP-Nonce) and rejects a proof without a nonce it
 * recently provided (use_dpop_nonce, RFC 9449 §9). The 500 for a nonce secret
 * shorter than 32 bytes carries no nonce.
 *
 * With the mtls extension, the (feature: mtls) block after the token is
 * resolved lets a token bound to a client certificate (cnf x5t#S256) be used
 * only by a request that presents that certificate: any other request is
 * answered with 401 invalid_token (RFC 8705 §3).
 */
export const userinfoRoute = {
  path: '/userinfo',
  handlers: { GET: handleUserInfoRequest, POST: handleUserInfoRequest },
  cors: 'protected',
} satisfies ProviderRoute;

/** UserInfo リクエストを処理し、結果を HTTP レスポンスにして返す。 */
async function handleUserInfoRequest({ deps, request }: EndpointInput): Promise<ProviderResponse> {
  const responseHeaders: ResponseHeaders = {};
  return toResponse(await userinfo(deps, request, responseHeaders), responseHeaders);
}

/**
 * UserInfo エンドポイントのステップを順に呼び、開示できる UserInfo（JSON か署名付き JWT）かエラーのレスポンスの記述を返す。
 *
 * `responseHeaders` は、どの応答にも付けるヘッダーをステップが書く入れ物である（機能のブロックが `DPoP-Nonce` を書く）。
 */
async function userinfo(deps: ProviderDependencies, request: ProviderRequest, responseHeaders: ResponseHeaders): Promise<EndpointResponse> {
  // 失敗の応答に並べるチャレンジ（`WWW-Authenticate`）。受け付ける認証スキームごとに一つで、機能を有効にしなければ Bearer だけである（RFC 6750 §3）。
  // 自分のスキームを受け付ける機能のブロックは、そのチャレンジを足し、リクエストがそのスキームでトークンを提示したら `scheme` を書き換える（RFC 9449 §7.2）。
  // どのステップが失敗しても `catch` で読めるよう、`try` の前で宣言する。
  const challenges: UserInfoChallenges = { offered: [BEARER_CHALLENGE], scheme: BEARER_CHALLENGE.scheme };
  // リクエストの値は、Bearer のステップと、別のスキームのトークンを読む機能のブロックが使うので、ここで一度だけ取り出す（ボディを読むのは一回だけである）。
  const userInfoRequest = await userInfoRequestOf(request);
  try {
    // [read-dpop-access-token] (feature: dpop) DPoP のチャレンジを並べ、DPoP スキームのアクセストークンを読んで DPoP proof を検証する — RFC 9449 §7.1 / §7.2 / §4.3 / §9
    const { dpopAccessToken, dpopJkt } = await readDpopUserInfoRequest(deps, userInfoRequest, dpopProofOf(request), challenges, responseHeaders);

    // [parse-access-token] Bearer トークンを読み取る — RFC 6750 §2.1 / §2.2
    // 機能のブロックが別のスキームのトークンを読んだ（`dpopAccessToken`）ときは、そのトークンを使う。
    const accessToken = dpopAccessToken ?? parseUserInfoRequest(userInfoRequest);

    // [resolve-access-token] アクセストークンを取得して検証する — OIDC Core 1.0 §5.3.1 / RFC 6750 §3.1 / RFC 9068 §4
    const tokenInfo = await resolveUserInfoToken(deps, accessToken);

    // [verify-dpop-access-token] (feature: dpop) トークンを束縛した鍵と提示の仕方を照らし合わせる — RFC 9449 §7.1 / §7.2
    verifyDpopUserInfoAccess(tokenInfo, dpopJkt);

    // [verify-certificate-bound-access-token] (feature: mtls) トークンを束縛した証明書と提示された証明書を照らし合わせる — RFC 8705 §3
    await verifyCertificateBoundUserInfoAccess(tokenInfo, mtlsRequestOf(request));

    // [resolve-claims] トークンで開示できるクレームを決める — OIDC Core 1.0 §5.4 / §5.5
    const claims = await resolveUserInfoResponseClaims(deps, tokenInfo);

    // [build-response] レスポンスを組み立てる（JSON か署名付き JWT） — OIDC Core 1.0 §5.3.2
    const userInfoResponse = await buildUserInfoResponse(deps, tokenInfo, claims);

    // [respond] 応答する（no-store） — RFC 6750 §5.2
    return respondUserInfo(userInfoResponse);
  } catch (error) {
    return respondUserInfoError(error, challenges);
  }
}
