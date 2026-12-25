/**
 * The setting that makes the OP support confidential clients only
 * (config.requireConfidentialClients; FAPI 2.0 Security Profile §5.3.2.1).
 *
 * A public client is one registered with the token_endpoint_auth_method none
 * (RFC 6749 §2.1). With the setting, discovery leaves none out of
 * token_endpoint_auth_methods_supported and dynamic client registration does
 * not register it (acceptedClientAuthMethods()), the endpoints that
 * authenticate clients reject a public client with invalid_client
 * (verifyPresentedClientCredential(), client-auth.ts), and the authorization
 * endpoint rejects its request with unauthorized_client
 * (isPublicClientRejected(), read by the validate-request step).
 */
import type { ProviderConfig } from './config.js';

/** The token_endpoint_auth_method of a public client (RFC 6749 §2.1, OIDC Core 1.0 §9). */
export const PUBLIC_CLIENT_AUTH_METHOD = 'none';

/**
 * クライアントの認証方式の一覧から、OP が受け付けるものだけを返す。
 *
 * 設定の `requireConfidentialClients` が `true` のときは、パブリッククライアントの方式（`none`）を除く。
 * `false`（既定）のときは、一覧をそのまま返す。
 * ディスカバリーの `token_endpoint_auth_methods_supported` と、動的クライアント登録が受け付ける `token_endpoint_auth_method` に使う。
 *
 * @spec FAPI 2.0 Security Profile §5.3.2.1
 * @spec RFC 6749 §2.1
 */
export function acceptedClientAuthMethods<Method extends string>(
  config: Pick<ProviderConfig, 'requireConfidentialClients'>,
  methods: readonly Method[],
): Method[] {
  return config.requireConfidentialClients ? methods.filter((method) => method !== PUBLIC_CLIENT_AUTH_METHOD) : [...methods];
}

/**
 * クライアントが、OP の受け付けないパブリッククライアントかどうかを返す。
 *
 * 設定の `requireConfidentialClients` が `true` で、クライアントがパブリッククライアントのときに `true` を返す。
 * パブリッククライアントは、登録した認証方式に `none` があるクライアントと、`clientType` が `public` のクライアントである。
 * 認証方式を登録していないクライアントは、既定の `client_secret_basic` のクライアントなので、パブリッククライアントではない（OIDC Dynamic Client Registration 1.0 §2）。
 *
 * @spec FAPI 2.0 Security Profile §5.3.2.1
 * @spec RFC 6749 §2.1
 */
export function isPublicClientRejected(
  config: Pick<ProviderConfig, 'requireConfidentialClients'>,
  client: { readonly clientType?: string | undefined; readonly tokenEndpointAuthMethods?: readonly string[] | undefined },
): boolean {
  if (!config.requireConfidentialClients) return false;
  return client.clientType === 'public' || client.tokenEndpointAuthMethods?.includes(PUBLIC_CLIENT_AUTH_METHOD) === true;
}
