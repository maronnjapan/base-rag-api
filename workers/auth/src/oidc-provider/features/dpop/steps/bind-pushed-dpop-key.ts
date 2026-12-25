import { step } from '../../../endpoints/step.js';
import { parseDpopJkt, resolvePushedDpopJkt } from '../binding.js';
import { parEndpointRejectionOf } from '../error-responses.js';
import { readDpopProofHeader, verifyDpopRequestProof, type DpopProofInput } from '../proof.js';
import { authorizationServerNonceOf } from '../server-nonce.js';
import type { ProviderDependencies } from '../../../dependencies.js';
import type { EndpointResponse } from '../../../endpoints/response.js';

export const meta = step({
  id: 'bind-pushed-dpop-key',
  endpoint: 'par',
  feature: 'dpop',
  kind: 'validate',
  label: 'プッシュした認可リクエストを DPoP の鍵に束縛する',
  spec: 'RFC 9449 §10.1',
  function: 'bindPushedDpopKey',
  consumes: ['request', 'pushedParams', 'dpopNonceCheckedAt'],
  produces: ['dpopBoundParams', 'dpopRejection'],
  removable: false,
  after: ['authenticate-client'],
  before: ['validate-request'],
});

/** What bindPushedDpopKey() decided. */
export interface PushedDpopBinding {
  /** The pushed parameters with dpop_jkt set to the key of the DPoP proof; undefined when the request had no DPoP header. */
  dpopBoundParams?: Record<string, string>;
  /** The error response to answer with when the DPoP proof or dpop_jkt was rejected. */
  dpopRejection?: EndpointResponse;
}

/**
 * プッシュされた認可リクエストに `DPoP` ヘッダーがあれば、その鍵の JWK Thumbprint を `dpop_jkt` にしたパラメータを返す。
 *
 * PAR のリクエストの DPoP proof は、認可コードを束縛する鍵を示す（RFC 9449 §10.1）。
 * DPoP proof を検査し（`htm` はリクエストのメソッド、`htu` は issuer の `/par`）、その鍵の JWK Thumbprint を `dpop_jkt` にしたパラメータを `dpopBoundParams` に入れて返す。
 * 設定の `dpopNonceRequiredAtAuthorizationServer` が true なら、DPoP proof の `nonce` が認可サーバーの最近発行した nonce であることも、署名と一緒に確かめる（RFC 9449 §8 / §11.3）。
 * 認証の前のブロック（`requirePushedDpopNonce()`）が `nonce` を受け付けていれば、そのときの時刻（`dpopNonceCheckedAt`）で確かめるので、そこで受け付けた `nonce` を、クライアントの認証の間に古くなったとして拒否することはない。
 * 後のブロックは、このパラメータを検証して保存するので、`/authorize` がこのリクエストを展開すると、`dpop_jkt` が認可コードをその鍵に束縛する（RFC 9449 §10）。
 * プッシュされた `dpop_jkt` と DPoP proof の両方があれば、同じ鍵でなければ拒否する（RFC 9449 §10.1 の MUST）。
 * `DPoP` ヘッダーがなければ何も返さず、プッシュされたパラメータ（`dpop_jkt` があればそれも）をそのまま使わせる。
 * プッシュされた `dpop_jkt` の形は、`DPoP` ヘッダーの有無にかかわらず、DPoP proof の前に確かめる（認可エンドポイントと同じ検証。RFC 9126 §2.1）。
 * クライアントの認証の後に実行するので、認証に失敗したリクエストの DPoP proof の署名とクレームは検査せず、その `jti` も覚えない（認可サーバーが nonce を求めるときは、認証の前のブロックが、署名を確かめずに DPoP proof の形と JOSE ヘッダーと `nonce` だけを確かめる）。
 *
 * 拒否するときは、PAR のエラーと同じ形（RFC 9126 §2.3）の 400 の JSON のレスポンス（`no-cache, no-store`）の記述を `dpopRejection` に入れて返す（`parEndpointRejectionOf()`）。
 * `error` は、DPoP proof を受け付けないときと `dpop_jkt` が DPoP proof の鍵と違うときは `invalid_dpop_proof`、`dpop_jkt` が JWK Thumbprint の形でないときは `invalid_request`、DPoP proof の `nonce` を受け付けないときは `use_dpop_nonce` である。
 * PAR の機能のエラーの型を使わないのは、DPoP の機能が PAR の機能なしでも生成されるためである（そのときもこのファイルは生成されるが、PAR エンドポイントがないので、どこからも呼ばれない）。
 *
 * @spec RFC 9449 §8
 * @spec RFC 9449 §10.1
 * @spec RFC 9126 §2.1
 * @spec RFC 9126 §2.3
 * @throws {Error} 設定の `dpopProofMaxAgeSeconds` か `dpopProofLeewaySeconds` が 0 以上の有限の数でないとき、またはこの三つのコード以外の `DpopError`（どちらも PAR エンドポイントは 500 の `server_error` で応答する）
 */
export async function bindPushedDpopKey(
  deps: Pick<ProviderDependencies, 'config' | 'dpopNonceSecret' | 'clientAssertionJtiStore'>,
  input: DpopProofInput,
  pushedParams: Record<string, string>,
  dpopNonceCheckedAt: number | undefined,
): Promise<PushedDpopBinding> {
  try {
    const pushedJkt = parseDpopJkt(pushedParams.dpop_jkt);

    // `DPoP` ヘッダーは一つだけでなければならない（RFC 9449 §4.3）。
    const proof = readDpopProofHeader(input.dpop);
    if (proof === undefined) return {};

    const proofJkt = await verifyDpopRequestProof(deps, proof, {
      method: input.method,
      path: '/par',
      nonceServer: authorizationServerNonceOf(deps.config),
      nonceCheckedAt: dpopNonceCheckedAt,
    });
    return { dpopBoundParams: { ...pushedParams, dpop_jkt: resolvePushedDpopJkt(pushedJkt, proofJkt) } };
  } catch (error) {
    const dpopRejection = parEndpointRejectionOf(error);
    if (dpopRejection === undefined) throw error;
    return { dpopRejection };
  }
}
