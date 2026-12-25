/**
 * The aliases of the endpoints for clients of mutual TLS
 * (mtls_endpoint_aliases, RFC 8705 §5): the URLs such a client calls instead
 * of the endpoints under the issuer, on a host that asks for a client
 * certificate, so the host browsers connect to asks for none.
 *
 * The aliases are config.mtlsEndpointAliases (config.ts), by the name of the
 * metadata of the endpoint (token_endpoint, ...). The mtls feature publishes
 * them in discovery (publishedMtlsEndpointAliases()). The checks that compare
 * a value of a request with the URL of the endpoint that received it accept
 * the alias of that endpoint too (mtlsEndpointAliasOf()): the aud of a client
 * assertion (client-auth.ts) and, with the dpop feature, the htu of a DPoP
 * proof. The OP serves a request to an alias with the same endpoint: the
 * host of the alias, its TLS and its routing to the OP are outside the OP.
 */
import type { ProviderConfig } from './config.js';

/**
 * The endpoints a client calls directly, by the name of their metadata, with
 * their paths under the issuer. Only these are published as aliases: the
 * authorization endpoint and the end session endpoint are for browsers, which
 * present no client certificate (RFC 8705 §5).
 */
export const MTLS_ALIAS_ENDPOINT_PATHS: Readonly<Record<string, string>> = {
  token_endpoint: '/token',
  userinfo_endpoint: '/userinfo',
  introspection_endpoint: '/introspect',
  revocation_endpoint: '/revoke',
  pushed_authorization_request_endpoint: '/par',
  device_authorization_endpoint: '/device_authorization',
  backchannel_authentication_endpoint: '/backchannel_authentication',
  registration_endpoint: '/register',
};

/**
 * 設定した mTLS 用のエンドポイントの別名のうち、ディスカバリに出すものを返す。
 *
 * 設定の `mtlsEndpointAliases` から、クライアントが直接呼ぶエンドポイント（`MTLS_ALIAS_ENDPOINT_PATHS` の名前）の、空でない文字列の値だけを返す。
 * 認可エンドポイントのようにブラウザが開くエンドポイントの別名は、設定に書いても返さない（クライアントが直接呼ばないエンドポイントの別名は意味を持たない）。
 * 別名が一つも無ければ、空のオブジェクトを返す。
 *
 * @spec RFC 8705 §5
 */
export function publishedMtlsEndpointAliases(config: Pick<ProviderConfig, 'mtlsEndpointAliases'>): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const name of Object.keys(MTLS_ALIAS_ENDPOINT_PATHS)) {
    const alias: unknown = config.mtlsEndpointAliases[name];
    if (typeof alias === 'string' && alias !== '') aliases[name] = alias;
  }
  return aliases;
}

/**
 * issuer の下のパスで示したエンドポイントの、mTLS 用の別名の URL を返す。
 *
 * `path` は `/token` のような、issuer の下のエンドポイントのパスである。
 * そのエンドポイントの別名を設定していなければ、`undefined` を返す。
 * エンドポイントの URL と比べる検査（クライアントアサーションの `aud`、DPoP proof の `htu`）が、別名の URL も受け付けるのに使う。
 *
 * @spec RFC 8705 §5
 */
export function mtlsEndpointAliasOf(config: Pick<ProviderConfig, 'mtlsEndpointAliases'>, path: string): string | undefined {
  const aliases = publishedMtlsEndpointAliases(config);
  for (const [name, endpointPath] of Object.entries(MTLS_ALIAS_ENDPOINT_PATHS)) {
    if (endpointPath === path && aliases[name] !== undefined) return aliases[name];
  }
  return undefined;
}
