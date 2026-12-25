import type { AccessTokenInfo } from '../../../core/index.js';
import { step } from '../../../endpoints/step.js';
import { readCertificateThumbprint, validateCertificateBoundAccessToken } from '../binding.js';
import { readClientCertificate, type MtlsRequestInput } from '../certificate.js';
import { userInfoEndpointErrorOf } from '../error-responses.js';

export const meta = step({
  id: 'verify-certificate-bound-access-token',
  endpoint: 'userinfo',
  feature: 'mtls',
  kind: 'validate',
  label: 'トークンを束縛した証明書と提示された証明書を照らし合わせる',
  spec: 'RFC 8705 §3',
  function: 'verifyCertificateBoundUserInfoAccess',
  consumes: ['tokenInfo', 'request'],
  produces: [],
  removable: false,
  after: ['resolve-access-token'],
  before: ['resolve-claims'],
});

/**
 * 提示されたアクセストークンが証明書に束縛されていれば、リクエストのクライアント証明書がその証明書であることを確かめる。
 *
 * 束縛した証明書の SHA-256 は、保存したレコードの `cnf` の `x5t#S256` にある。
 * 証明書に束縛していないトークンには何も確かめず、クライアント証明書の値も読まない。
 * 束縛しているトークンは、証明書の値を受け取れなかったリクエストと、別の証明書を提示したリクエストを拒否する（MUST）。
 *
 * @spec RFC 8705 §3
 * @throws {UserInfoEndpointError} 401 の `invalid_token`: 束縛した証明書が提示されていないとき
 */
export async function verifyCertificateBoundUserInfoAccess(tokenInfo: AccessTokenInfo, input: MtlsRequestInput): Promise<void> {
  const boundThumbprint = readCertificateThumbprint(tokenInfo);
  if (boundThumbprint === undefined) return;
  try {
    validateCertificateBoundAccessToken(boundThumbprint, await readClientCertificate(input));
  } catch (error) {
    throw userInfoEndpointErrorOf(error);
  }
}
