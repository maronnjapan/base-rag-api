import { isHttpsCallback } from '../redirect.js';
import { AuthorizationError, type AuthorizationErrorCode } from '../../../core/index.js';
import {
  PushedRequestUriError,
  assertPushedRequestUsed,
  resolvePushedRequestUri,
} from '../resolve-request-uri.js';
import { restoreResponseMode } from '../../../endpoints/authorize/response-mode.js';
import { parConfig } from '../config.js';
import { type AuthorizationRequestInput, isAuthorizationRequestParams } from '../../../endpoints/authorize/outcome.js';
import { step } from '../../../endpoints/step.js';
import type { ProviderDependencies } from '../../../dependencies.js';

export const meta = step({
  id: 'resolve-pushed-request',
  endpoint: 'authorize',
  feature: 'par',
  kind: 'resolve',
  label: 'プッシュされた request_uri を展開する',
  spec: 'RFC 9126 §4 / §5',
  function: 'resolvePushedAuthorizationRequest',
  consumes: ['params'],
  produces: ['params'],
  removable: false,
});

/**
 * `request_uri` が指す、プッシュされたパラメータを返す。
 *
 * `request_uri` が `urn:ietf:params:oauth:request_uri:` で始まる URN なら、`/par` がその参照値で保存したパラメータをストアから取り出し、`request_uri` を除いて返す。
 * 既定ではすぐ消費する。`allowPendingRequestReuse` のときは認可の完了時に消費する。
 * `request_uri` がないときと、URN でない `request_uri`（OIDC Core 1.0 §6.2 の URL）のときは、`params` をそのまま返す。
 * URL の `request_uri` は、この後の認可エンドポイントの処理が `request_uri_not_supported` で拒否する。
 *
 * `parConfig.requirePushedAuthorizationRequests` が true なら、URN の `request_uri` を持たないリクエストを `invalid_request` で拒否する（RFC 9126 §5）。
 *
 * 展開できなければ OP でエラーを表示する。`redirectErrorsToRegisteredUri` を有効にした場合だけ、
 * 登録情報から確定できた HTTPS の戻り先にもエラーを返す。
 *
 *
 * @spec RFC 9126 §4
 * @spec RFC 9126 §5
 * @throws {AuthorizationError} `invalid_request_uri`: `request_uri` が存在しないか、使用済みか、期限切れか、別のクライアントのものであるとき
 * @throws {AuthorizationError} `invalid_request`: PAR を必須にしていて、URN の `request_uri` がないとき
 */
export async function resolvePushedAuthorizationRequest(
  deps: Pick<ProviderDependencies, 'parStore'> | ProviderDependencies,
  params: AuthorizationRequestInput,
): Promise<AuthorizationRequestInput> {
  const parStore = deps.parStore;
  try {
    // `requirePushedAuthorizationRequests` が true なら、`/par` を通っていない認可リクエストをすぐに拒否する（RFC 9126 §5）。
    if (parConfig.requirePushedAuthorizationRequests) {
      assertPushedRequestUsed(params);
    }
    const pushedParams = await resolvePushedRequestUri({ params, store: parStore, deferConsumption: parConfig.allowPendingRequestReuse });
    if (pushedParams === null) return params;
    if (!isAuthorizationRequestParams(pushedParams)) {
      // 取り出したパラメータに `client_id` がなければ、`invalid_request_uri` を投げる。
      // `client_id` はプッシュされたときに検証済みなので、念のための確認である。
      throw new PushedRequestUriError('invalid_request_uri', 'The request_uri is invalid, expired, or has already been used');
    }
    return pushedParams;
  } catch (error) {
    if (error instanceof PushedRequestUriError) {
      // 戻り先が一つに決まるときだけ、登録済みの HTTPS URI にエラーを返す。
      if (parConfig.redirectErrorsToRegisteredUri && 'clientResolver' in deps) {
        const client = await deps.clientResolver.findClient(params.client_id);
        const target = params.redirect_uri ?? (client?.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
        if (client?.clientId === params.client_id && target && client.redirectUris.includes(target) && isHttpsCallback(target)) {
          const mode = parConfig.responseModes?.includes('query.jwt')
            ? restoreResponseMode(deps, { clientId: client.clientId, responseMode: 'query.jwt' })
            : undefined;
          throw Object.assign(new AuthorizationError(error.code as AuthorizationErrorCode, error.errorDescription, target,
            params.request_uri ? undefined : params.state), { responseMode: mode });
        }
      }
      throw new AuthorizationError(error.code as AuthorizationErrorCode, error.errorDescription);
    }
    throw error;
  }
}
