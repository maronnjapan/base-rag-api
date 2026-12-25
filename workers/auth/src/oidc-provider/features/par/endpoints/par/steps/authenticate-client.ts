import type { MutualTlsClientAuthentication } from '../../../../../core/index.js';
import { getClientKeyResolver } from '../../../../../client-jwks-uri.js';
import type { RegisteredClient } from '../../../../../config.js';
import { parConfig } from '../../../config.js';
import { resolvePushedRequestObject, rejectForbiddenParParams, resolveParClient, toParError } from '../../../par-request.js';
import { verifyPresentedClientCredential, type VerifyPresentedClientCredentialDependencies } from '../../../../../client-auth.js';
import { step } from '../../../../../endpoints/step.js';
import type { ProviderDependencies } from '../../../../../dependencies.js';

export const meta = step({
  id: 'authenticate-client',
  endpoint: 'par',
  feature: 'par',
  kind: 'validate',
  label: 'プッシュしたクライアントを認証する',
  spec: 'RFC 9126 §2.1',
  function: 'authenticatePushingClient',
  consumes: ['params', 'authorization', 'mutualTls'],
  optional: ['mutualTls'],
  produces: ['clientId', 'pushedParams'],
  removable: false,
});

/**
 * クライアントを認証し、その ID とパラメータを返す。
 *
 * 既定では `request_uri` と `request` を拒否する。署名が必須のときは認証後に `request` を検証する。
 * クライアントの認証は、トークンエンドポイントとまったく同じ規則で行う（パブリッククライアントは `client_id` だけを送る）。
 * `resolveParClient()` がクライアントと認証方式を決め、提示された認証情報は、ほかのエンドポイントと同じ `verifyPresentedClientCredential()`（client-auth.ts）で確かめる。
 * `private_key_jwt` のクライアントアサーションの `aud` には、このエンドポイントの URL か issuer を求める。
 * 認証の失敗（core の `TokenError`）は、`toParError()` で `ParError` にする。
 * `mutualTls` は、機能のブロックがリクエストのクライアント証明書でクライアントを認証した結果である（mTLS の機能、RFC 8705 §2）。
 * `resolveParClient()` を通して core の `extractClientCredentials()` へ渡すと、ほかの認証情報を送っていないリクエストでは、その結果の方式（`self_signed_tls_client_auth` など）が使われた方式になる。
 * 結果が無ければ、証明書で認証する方式だけを登録したクライアントのリクエストは `invalid_client` で拒否される。
 * 認証に使ったクライアントアサーション（`client_assertion_type` と `client_assertion`）は、プッシュするパラメータに残さない。
 *
 * `client_id` は認可リクエストの必須のパラメータなので、検証の前に、返すパラメータの `client_id` を認証したクライアントの ID に置き換える。
 *
 * @spec RFC 9126 §2.1
 * @spec RFC 8705 §2
 * @throws {ParError} `invalid_request`: 要求形式または認証情報の送り方が正しくないとき
 * @throws {ParError} `invalid_client`: クライアントの認証に失敗したとき
 */
export async function authenticatePushingClient(
  deps: Pick<ProviderDependencies, 'clientResolver'> & VerifyPresentedClientCredentialDependencies,
  params: Record<string, string>,
  authorization: string,
  mutualTls?: MutualTlsClientAuthentication,
): Promise<{ clientId: string; pushedParams: Record<string, string> }> {
  const clientResolver = deps.clientResolver;

  const algorithms = parConfig.signedRequestAlgorithms;
  if (!algorithms) rejectForbiddenParParams(params);

  const { client, presented } = await resolveParClient({ params, authorizationHeader: authorization, clientResolver, mutualTls });
  try {
    await verifyPresentedClientCredential(deps, client, presented, '/par');
  } catch (error) {
    throw toParError(error);
  }
  const clientId = presented.clientId;

  // クライアントアサーションは認証に使い終えた認証情報なので、保存するパラメータから除く。
  const { client_assertion_type: _assertionType, client_assertion: _assertion, ...requestParams } = params;
  if (algorithms) {
    const keys = getClientKeyResolver(deps);
    const registered = client as RegisteredClient;
    const pushedParams = await resolvePushedRequestObject(requestParams, {
      clientId, issuer: deps.config.issuer,
      supportedSigningAlgs: [...algorithms],
      ...(registered.requestObjectSigningAlg ? { requiredSigningAlg: registered.requestObjectSigningAlg } : {}),
      loadJwks: ({ kid }) => keys.findClientKeys(clientId, 'request_object', { kid }),
    });
    return { clientId, pushedParams };
  }
  return { clientId, pushedParams: { ...requestParams, client_id: clientId } };
}
