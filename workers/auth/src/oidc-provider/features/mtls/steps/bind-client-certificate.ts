import { isPublicTokenClient, type TokenClientInfo } from '../../../core/index.js';
import { BEARER_TOKEN_TYPE, type TokenBinding } from '../../../token-binding.js';
import { step } from '../../../endpoints/step.js';
import {
  buildCertificateConfirmation,
  rejectDpopProofOfCertificateBoundClient,
  requireClientCertificate,
  selectCertificateRefreshTokenConfirmation,
  tlsClientCertificateBoundAccessTokensOf,
} from '../binding.js';
import { readClientCertificate, type MtlsRequestInput } from '../certificate.js';
import { tokenEndpointErrorOf } from '../error-responses.js';

export const meta = step({
  id: 'bind-client-certificate',
  endpoint: 'token',
  feature: 'mtls',
  kind: 'validate',
  label: 'クライアント証明書を確かめ、トークンを束縛する証明書を決める',
  spec: 'RFC 8705 §3 / §3.1 / §3.4 / §4',
  function: 'bindClientCertificate',
  consumes: ['request', 'tokenClient'],
  produces: ['certificateTokenBinding'],
  removable: false,
  after: ['authenticate-client'],
  before: ['verify-dpop-proof', 'dispatch-client-credentials', 'dispatch-id-jag-issuance', 'validate-grant-type'],
});

/**
 * 証明書束縛を登録したクライアントのトークンリクエストの証明書を確かめ、発行するトークンをその証明書に束縛する値を返す。
 *
 * `tls_client_certificate_bound_access_tokens` を登録していないクライアント（`tlsClientCertificateBoundAccessTokensOf()`）には `undefined` を返す。
 * そのクライアントのトークンは、証明書を提示していても証明書に束縛せず、束縛は後のブロック（DPoP の機能）がこれまでどおり決める。
 * 登録したクライアントのリクエストは、次の順に確かめる。
 * - `DPoP` ヘッダーがあれば拒否する。一つのトークンに付ける束縛は一つだけで、どちらに束縛するかは登録で決まるためである。証明書を一緒に提示していても拒否する。
 * - クライアント証明書の値を受け取れなければ拒否する（`readClientCertificate()`）。束縛していないトークンは発行しない。
 * どちらも通れば、アクセストークンの `cnf` の `x5t#S256` を証明書の SHA-256 にする束縛を返す。`token_type` は `Bearer` のままである（RFC 8705 は `token_type` を定めていない）。
 * パブリッククライアントには、リフレッシュトークンも同じ証明書に束縛する `refreshTokenCnf` を持たせる（RFC 8705 §4 の SHOULD）。
 * コンフィデンシャルクライアントのリフレッシュトークンは、クライアント認証で送り手が限られているので束縛しない。
 *
 * クライアントの認証の後、どのグラントよりも前に実行するので、機能が答えるグラント（client_credentials など）のトークンも同じ証明書に束縛する。
 * 束縛したリフレッシュトークンが次に提示されたときに証明書を確かめるのは、前のブロック（`validateCertificateGrantBinding()`）である。
 *
 * @spec RFC 8705 §3
 * @spec RFC 8705 §3.1
 * @spec RFC 8705 §3.4
 * @spec RFC 8705 §4
 * @throws {TokenEndpointError} 400 の `invalid_request`: 証明書束縛を登録したクライアントのリクエストに、`DPoP` ヘッダーがあるとき、クライアント証明書が無いとき
 */
export async function bindClientCertificate(
  input: MtlsRequestInput,
  tokenClient: TokenClientInfo,
): Promise<TokenBinding | undefined> {
  // 証明書に束縛するのは、束縛を登録したクライアントのトークンだけである（RFC 8705 §3.4）。
  if (!tlsClientCertificateBoundAccessTokensOf(tokenClient)) return undefined;
  try {
    rejectDpopProofOfCertificateBoundClient(input.dpop);
    const certificate = requireClientCertificate(await readClientCertificate(input));
    const cnf = buildCertificateConfirmation(certificate.x5tS256);

    // パブリッククライアントのリフレッシュトークンは、アクセストークンと同じ証明書に束縛する（RFC 8705 §4）。
    const refreshTokenCnf = selectCertificateRefreshTokenConfirmation(isPublicTokenClient(tokenClient), cnf);
    return {
      cnf,
      tokenType: BEARER_TOKEN_TYPE,
      ...(refreshTokenCnf === undefined ? {} : { refreshTokenCnf }),
    };
  } catch (error) {
    throw tokenEndpointErrorOf(error);
  }
}
