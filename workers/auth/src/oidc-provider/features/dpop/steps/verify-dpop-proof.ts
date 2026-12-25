import { isPublicTokenClient, type TokenClientInfo } from '../../../core/index.js';
import { DPOP_TOKEN_TYPE, type TokenBinding } from '../../../token-binding.js';
import { step } from '../../../endpoints/step.js';
import { buildDpopConfirmation, dpopBoundAccessTokensOf, requireDpopProofForClient, selectDpopRefreshTokenJkt } from '../binding.js';
import { tokenEndpointErrorOf } from '../error-responses.js';
import { readDpopProofHeader, verifyDpopRequestProof, type DpopProofInput } from '../proof.js';
import { authorizationServerNonceOf } from '../server-nonce.js';
import type { ProviderDependencies } from '../../../dependencies.js';

export const meta = step({
  id: 'verify-dpop-proof',
  endpoint: 'token',
  feature: 'dpop',
  kind: 'validate',
  label: 'DPoP proof を検証し、トークンを束縛する鍵を決める',
  spec: 'RFC 9449 §4.3 / §5 / §5.2',
  function: 'verifyDpopTokenRequest',
  consumes: ['request', 'tokenClient', 'dpopNonceCheckedAt'],
  produces: ['dpopJkt', 'dpopTokenBinding'],
  removable: false,
  after: ['authenticate-client'],
  before: ['dispatch-id-jag-issuance', 'validate-grant-type'],
});

/**
 * トークンリクエストの DPoP proof を検証し、その鍵の JWK Thumbprint と、発行するトークンを束縛する鍵を返す。
 *
 * `DPoP` ヘッダーがなければ、`dpopJkt` と `dpopTokenBinding` が `undefined`（この機能はトークンを束縛しない）の結果を返す。
 * ただし、`dpop_bound_access_tokens` を登録したクライアント（`dpopBoundAccessTokensOf()`）の、`DPoP` ヘッダーの無いリクエストは拒否する（RFC 9449 §5.2 の MUST）。
 * `DPoP` ヘッダーがあれば、DPoP proof を検査し（`htm` は POST、`htu` は issuer の `/token` か、その mTLS 用の別名）、その鍵の JWK Thumbprint を `dpopJkt` に、その鍵への束縛を `dpopTokenBinding` に入れて返す。
 * トークンエンドポイントは、先のブロックが束縛を決めていなければ、`dpopTokenBinding` を発行するトークンの束縛（`tokenBinding`）にする。
 * 設定の `dpopNonceRequiredAtAuthorizationServer` が true なら、DPoP proof の `nonce` が認可サーバーの最近発行した nonce であることも、署名と一緒に確かめる（RFC 9449 §8 / §11.3）。
 * 認証の前のブロック（`requireTokenDpopNonce()`）が `nonce` を受け付けていれば、そのときの時刻（`dpopNonceCheckedAt`）で確かめるので、そこで受け付けた `nonce` を、クライアントの認証の間に古くなったとして拒否することはない。
 * 返す `dpopTokenBinding` は、アクセストークンの `cnf.jkt` をその鍵の JWK Thumbprint にし、`token_type` を `DPoP` にする（RFC 9449 §5 / §6.1）。
 * パブリッククライアントには、リフレッシュトークンも同じ鍵に束縛する `refreshTokenCnf` を持たせる（RFC 9449 §5 の MUST）。
 * コンフィデンシャルクライアントのリフレッシュトークンは、クライアント認証で送り手が限られているので束縛しない。
 *
 * どのグラントの前にも実行するので、機能が答えるグラント（client_credentials など）のトークンも同じ鍵に束縛する。
 * クライアントの認証の後に実行するので、認証に失敗したリクエストの DPoP proof の署名とクレームは検査せず、その `jti` も覚えない（認可サーバーが nonce を求めるときは、認証の前のブロックが、署名を確かめずに DPoP proof の形と JOSE ヘッダーと `nonce` だけを確かめる）。
 *
 * @spec RFC 9449 §4.3
 * @spec RFC 9449 §5
 * @spec RFC 9449 §5.2
 * @throws {TokenEndpointError} 400 の `invalid_dpop_proof`: DPoP proof を受け付けないとき、`dpop_bound_access_tokens` を登録したクライアントのリクエストに DPoP proof が無いとき。400 の `use_dpop_nonce`: 認可サーバーが nonce を求め、DPoP proof の `nonce` を受け付けないとき
 * @throws {Error} 設定の `dpopProofMaxAgeSeconds` か `dpopProofLeewaySeconds` が 0 以上の有限の数でないとき（設定の誤り。500 の `server_error` で応答する）
 */
export async function verifyDpopTokenRequest(
  deps: Pick<ProviderDependencies, 'config' | 'dpopNonceSecret' | 'clientAssertionJtiStore'>,
  input: DpopProofInput,
  tokenClient: TokenClientInfo,
  dpopNonceCheckedAt: number | undefined,
): Promise<{ dpopJkt: string | undefined; dpopTokenBinding: TokenBinding | undefined }> {
  try {
    // `DPoP` ヘッダーは一つだけでなければならない（RFC 9449 §4.3）。
    const proof = readDpopProofHeader(input.dpop);

    // `dpop_bound_access_tokens` を登録したクライアントは、常に DPoP を使う（RFC 9449 §5.2）。
    requireDpopProofForClient(dpopBoundAccessTokensOf(tokenClient), proof);
    if (proof === undefined) return { dpopJkt: undefined, dpopTokenBinding: undefined };

    const dpopJkt = await verifyDpopRequestProof(deps, proof, {
      method: input.method,
      path: '/token',
      nonceServer: authorizationServerNonceOf(deps.config),
      nonceCheckedAt: dpopNonceCheckedAt,
    });

    // パブリッククライアントのリフレッシュトークンは、DPoP proof の鍵に束縛する（RFC 9449 §5）。
    const refreshTokenJkt = selectDpopRefreshTokenJkt(isPublicTokenClient(tokenClient), dpopJkt);
    return {
      dpopJkt,
      dpopTokenBinding: {
        cnf: buildDpopConfirmation(dpopJkt),
        tokenType: DPOP_TOKEN_TYPE,
        ...(refreshTokenJkt === undefined ? {} : { refreshTokenCnf: buildDpopConfirmation(refreshTokenJkt) }),
      },
    };
  } catch (error) {
    throw tokenEndpointErrorOf(error);
  }
}
