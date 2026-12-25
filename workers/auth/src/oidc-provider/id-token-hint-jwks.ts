import { signingKeysToJwkSet, type JwkSet } from './core/index.js';
import type { ProviderDependencies } from './dependencies.js';

/**
 * ID トークンの検証鍵を、渡されたプロバイダか OP の署名鍵から読んで返す。
 *
 * `jwksProvider` があれば、それを呼んだ結果を返す。
 * なければ、ID トークンの署名鍵（`idTokenSigningKeys`）の公開鍵を JWK Set にして返す。
 * 署名鍵は依存の組み立てで必ず読み込まれるので、検証鍵が無いことはない。
 */
export async function idTokenHintJwks(deps: Pick<ProviderDependencies, 'jwksProvider' | 'idTokenSigningKeys'>): Promise<JwkSet> {
  if (deps.jwksProvider !== undefined) return deps.jwksProvider();
  return signingKeysToJwkSet(deps.idTokenSigningKeys);
}
