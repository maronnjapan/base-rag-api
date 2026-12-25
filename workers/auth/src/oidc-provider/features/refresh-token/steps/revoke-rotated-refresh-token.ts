import type { TokenRequestParams, ValidatedTokenRequest } from '../../../core/index.js';
import { step } from '../../../endpoints/step.js';
import type { ProviderDependencies } from '../../../dependencies.js';

export const meta = step({
  id: 'revoke-rotated-refresh-token',
  endpoint: 'token',
  feature: 'refresh-token',
  kind: 'persist',
  label: '古いリフレッシュトークンを失効させる',
  spec: 'OAuth 2.1 §4.3.1',
  function: 'revokeRotatedRefreshToken',
  consumes: ['params', 'validatedRequest'],
  produces: [],
  removable: true,
  after: ['issue-refresh-token'],
});

/**
 * 提示されたリフレッシュトークンを失効させる。
 *
 * `refresh_token` グラントで、リクエストに `refresh_token` があるときだけ失効させ、ほかのグラントでは何もしない。
 * ローテーションする設定（既定）では、新しいリフレッシュトークンを発行したかどうかにかかわらず、提示されたものは失効させる。
 * ローテーションでは、新しいリフレッシュトークンを保存した後に、古いものを失効させる。
 * 順番を逆にすると、新しいトークンの保存に失敗したときに、エンドユーザーが使えるリフレッシュトークンがなくなるためである。
 *
 * 設定の `refreshTokenRotationEnabled` が false なら、何もしない。
 * ローテーションしないので、クライアントは提示したリフレッシュトークンを次のリフレッシュでも使う（RFC 6749 §6）。
 *
 * @spec OAuth 2.1 §4.3.1
 * @spec RFC 6749 §6
 */
export async function revokeRotatedRefreshToken(
  deps: Pick<ProviderDependencies, 'config' | 'refreshTokenResolver'>,
  params: TokenRequestParams,
  validatedRequest: ValidatedTokenRequest,
): Promise<void> {
  if (validatedRequest.grantType !== 'refresh_token' || !params.refresh_token) return;
  // ローテーションしない設定では、提示されたリフレッシュトークンを使用済みにしない。
  // 新しいリフレッシュトークンを発行しないことは、`decide-refresh-token-issuance` ステップが同じ設定を読んで決める。
  if (!deps.config.refreshTokenRotationEnabled) return;
  const refreshTokenResolver = deps.refreshTokenResolver;
  await refreshTokenResolver.revokeRefreshToken(params.refresh_token);
}
