import type { MutualTlsClientAuthentication } from '../../../core/index.js';
import { step } from '../../../endpoints/step.js';
import type { MtlsRequestInput } from '../certificate.js';
import { authenticateMtlsClient, type AuthenticateMtlsClientDependencies } from '../client-auth.js';

export const meta = step({
  id: 'authenticate-mtls-introspection-client',
  endpoint: 'introspection',
  feature: 'mtls',
  kind: 'decide',
  label: 'クライアント証明書でクライアントを認証する',
  spec: 'RFC 8705 §2 / §2.1 / §2.2',
  function: 'authenticateMtlsIntrospectionClient',
  consumes: ['request', 'params'],
  produces: ['mutualTls'],
  removable: false,
  after: ['parse-request'],
  before: ['authenticate-client'],
});

/**
 * イントロスペクションエンドポイントのリクエストのクライアント証明書で、`client_id` のクライアントを認証し、認証できたときだけその結果を返す。
 *
 * `self_signed_tls_client_auth` を登録したクライアントが、登録した証明書と同じ証明書を提示したとき、または `tls_client_auth` を登録したクライアントが、チェーンを検証済みで SAN が登録した主体と同じ証明書を提示したときに、そのクライアントと認証できた方式を返す（`authenticateMtlsClient()`、client-auth.ts）。
 * それ以外のリクエスト（`client_id` が無い、クライアントがどちらの方式も登録していない、証明書が無い、証明書が登録と合わない）には `undefined` を返し、エラーは投げない。
 * 返した値は、次のクライアント認証のステップ（`authenticateIntrospectionClient()`）が core の `extractClientCredentials()` へ渡す。
 * core は、ほかの認証情報を送っていないリクエストで、その方式を使われた方式とする。
 * `undefined` を返したリクエストは、証明書で認証する方式だけを登録したクライアントのものなら、そのステップが `invalid_client` で拒否する。
 *
 * @spec RFC 8705 §2
 * @spec RFC 8705 §2.1
 * @spec RFC 8705 §2.2
 */
export async function authenticateMtlsIntrospectionClient(
  deps: AuthenticateMtlsClientDependencies,
  input: MtlsRequestInput,
  params: Readonly<Record<string, string | undefined>>,
): Promise<MutualTlsClientAuthentication | undefined> {
  return authenticateMtlsClient(deps, input, params['client_id']);
}
