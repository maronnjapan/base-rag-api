import { isHttpsCallback } from '../../../redirect.js';
import { parConfig } from '../../../config.js';
import { ParError, validatePushedAuthorizationParams } from '../../../par-request.js';
import { step } from '../../../../../endpoints/step.js';
import type { ProviderDependencies } from '../../../../../dependencies.js';

export const meta = step({
  id: 'validate-request',
  endpoint: 'par',
  feature: 'par',
  kind: 'validate',
  label: '/authorize と同じ規則でリクエストを検証する',
  spec: 'RFC 9126 §2.1',
  function: 'validatePushedRequest',
  consumes: ['pushedParams', 'dpopBoundParams'],
  optional: ['dpopBoundParams'],
  produces: [],
  removable: false,
});

/**
 * パラメータを、認可エンドポイントと同じ規則で検証する。
 *
 * 認可サーバーは、認可エンドポイントに送られた認可リクエストと同じようにリクエストを検証しなければならない（RFC 9126 §2.1）。
 * そのため、登録されていない `redirect_uri` や不正な `scope` は、エンドユーザーが画面を見る前にここで拒否する。
 * PKCE を省いたリクエストを許すかどうかは、認可エンドポイントと同じ `allowNonPkceAuthorizationCodeFlow` の設定に従う。
 * `scope` に `openid` を求めるかどうかも、認可エンドポイントと同じ `requireOpenIdScope` の設定に従う。
 *
 * @spec RFC 9126 §2.1
 * @throws {ParError} `invalid_request`、`invalid_scope`、`unauthorized_client`、`unsupported_response_type`: 認可エンドポイントが拒否するパラメータがあるとき
 */
export async function validatePushedRequest(deps: Pick<ProviderDependencies, 'clientResolver' | 'config'>, pushedParams: Record<string, string>): Promise<void> {
  const clientResolver = deps.clientResolver;
  const config = deps.config;
  if (parConfig.requireHttpsRedirectUri && !isHttpsCallback(pushedParams.redirect_uri)) {
    throw new ParError('invalid_request', 'An HTTPS redirect_uri is required');
  }
  if (parConfig.responseModes && !parConfig.responseModes.includes(pushedParams.response_mode ?? 'query')) {
    throw new ParError('invalid_request', 'Unsupported response_mode');
  }
  await validatePushedAuthorizationParams(pushedParams, clientResolver, {
    allowNonPkceAuthorizationCodeFlow: config.allowNonPkceAuthorizationCodeFlow,
    requireOpenIdScope: config.requireOpenIdScope,
  });
}
