import type { SigningKey } from '../../../core/index.js';
import type { ProviderDependencies } from '../../../dependencies.js';
import { step } from '../../step.js';

export const meta = step({
  id: 'collect-public-keys',
  endpoint: 'jwks',
  kind: 'resolve',
  label: '登録済みの署名鍵をすべて集める',
  function: 'collectPublishedKeys',
  consumes: [],
  produces: ['keys'],
  removable: false,
});

/**
 * 登録したすべての署名鍵を集めて返す。
 *
 * 用途ごとの鍵の集合（OP の依存の `signingKeys`、`idTokenSigningKeys`、`userinfoSigningKeys`）を、この順につないで返す。
 *
 * 入れ替えで使わなくなった鍵も含めてすべて公開するので、その鍵で署名したトークンは、有効期限が切れるまで検証できる。
 */
export function collectPublishedKeys(
  deps: Pick<ProviderDependencies, 'signingKeys' | 'idTokenSigningKeys' | 'userinfoSigningKeys'>,
): SigningKey[] {
  return [...deps.signingKeys, ...deps.idTokenSigningKeys, ...deps.userinfoSigningKeys];
}
