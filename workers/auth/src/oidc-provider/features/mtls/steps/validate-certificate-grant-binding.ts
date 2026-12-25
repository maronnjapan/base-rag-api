import type { TokenRequestBody } from '../../../endpoints/token/response.js';
import { step } from '../../../endpoints/step.js';
import { readCertificateThumbprint, validateCertificateBoundRefreshToken } from '../binding.js';
import { readClientCertificate, type MtlsRequestInput } from '../certificate.js';
import { tokenEndpointErrorOf } from '../error-responses.js';
import type { ProviderDependencies } from '../../../dependencies.js';

export const meta = step({
  id: 'validate-certificate-grant-binding',
  endpoint: 'token',
  feature: 'mtls',
  kind: 'validate',
  label: 'リフレッシュトークンを束縛した証明書を確かめる',
  spec: 'RFC 8705 §4',
  function: 'validateCertificateGrantBinding',
  calls: ['refreshTokenStore.get'],
  consumes: ['request', 'params', 'authenticatedClientId'],
  produces: [],
  removable: false,
  after: ['authenticate-client'],
  before: ['bind-client-certificate', 'validate-grant-type'],
});

/**
 * 提示されたリフレッシュトークンが証明書に束縛されていれば、リクエストのクライアント証明書がその証明書であることを確かめる。
 *
 * 束縛した証明書の SHA-256 は、保存したリフレッシュトークンのレコードの `cnf` の `x5t#S256` にある。
 * リフレッシュトークンは、証明書束縛を登録したパブリッククライアントに発行したときに束縛されている（RFC 8705 §4）。
 * 証明書の値を受け取れなかったリクエストと、別の証明書を提示したリクエストは `invalid_grant` で拒否する。
 * `grant_type` が `refresh_token` でないリクエストと、証明書に束縛していないリフレッシュトークンには何も確かめず、クライアント証明書の値も読まない。
 * クライアントがいまも証明書束縛を登録しているかは見ない。束縛して発行したリフレッシュトークンは、登録を変えた後も、束縛した証明書を提示したリクエストだけが使える。
 *
 * グラントを検証するステップより前に実行するので、拒否したリクエストでは、トークンを発行せず、リフレッシュトークンもローテーションしない。
 * 証明書束縛を登録したクライアントのリクエストを確かめるブロック（`bindClientCertificate()`）より前に実行するので、束縛したリフレッシュトークンを証明書なしで提示したリクエストには、そのブロックの `invalid_request` ではなく `invalid_grant` で応答する。
 * 使用済みのもの、別のクライアントのもの、見つからないものは確かめず、後のグラントの検証に任せる。
 * 使用済みのリフレッシュトークンの再提示は、グラントの検証がそのグラントのトークンを失効させる（OAuth 2.1 §4.3.1）ので、ここで先に拒否しない。
 *
 * @spec RFC 8705 §4
 * @throws {TokenEndpointError} 400 の `invalid_grant`: 束縛した証明書が提示されていないとき
 */
export async function validateCertificateGrantBinding(
  deps: Pick<ProviderDependencies, 'refreshTokenStore'>,
  input: MtlsRequestInput,
  params: TokenRequestBody,
  authenticatedClientId: string,
): Promise<void> {
  if (params.grant_type !== 'refresh_token' || typeof params.refresh_token !== 'string') return;
  const record = (await deps.refreshTokenStore.get(params.refresh_token)) ?? undefined;
  if (record === undefined || record.used || record.clientId !== authenticatedClientId) return;
  const boundThumbprint = readCertificateThumbprint(record);
  if (boundThumbprint === undefined) return;
  try {
    validateCertificateBoundRefreshToken(boundThumbprint, await readClientCertificate(input));
  } catch (error) {
    throw tokenEndpointErrorOf(error);
  }
}
