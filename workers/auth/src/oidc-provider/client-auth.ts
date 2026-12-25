/**
 * The check of the credential a client presents at an endpoint that
 * authenticates clients (OAuth 2.1 §2.3 / OIDC Core 1.0 §9): the token
 * endpoint, and the introspection, revocation, PAR, device authorization and
 * CIBA endpoints of their features. Their authenticate-client steps read the
 * credential with extractClientCredentials() of core, find the client and
 * check the method it registered, then call verifyPresentedClientCredential()
 * with the path of their endpoint.
 *
 * A client_secret (client_secret_basic, client_secret_post) is compared with
 * the stored hash. A private_key_jwt client assertion is verified with the
 * keys the client registered for private_key_jwt (its jwks, or its jwks_uri,
 * fetched again for an unknown kid: client-jwks-uri.ts), and its jti is kept
 * in the clientAssertionJtiStore (store.ts) until the assertion expires, so a
 * replay is rejected. The algs the OP accepts are
 * config.tokenEndpointAuthSigningAlgValuesSupported (config.ts).
 *
 * A client the caller authenticated with its client certificate (a method of
 * mutual TLS, RFC 8705 §2) has no credential left to check here: the block of
 * the mtls feature before the authenticate-client step matched the
 * certificate, and the step handed its result to extractClientCredentials().
 *
 * Two settings of FAPI 2.0 Security Profile §5.3.2.1 narrow the check, each
 * off by default: config.requireConfidentialClients rejects a public client
 * (none), and config.requireIssuerAsClientAssertionAudience accepts only the
 * issuer, as a string, as the aud of a client assertion.
 */
import {
  TokenError,
  TokenErrorCode,
  consumeClientAssertionJti,
  decodeClientAssertion,
  isMutualTlsClientAuthMethod,
  loadClientAssertionKeys,
  validateClientAssertionAlg,
  validateClientAssertionClaims,
  verifyClientAssertionSignature,
  verifyClientSecret,
  type PresentedClientCredentials,
  type TokenClientInfo,
} from './core/index.js';
import { getClientKeyResolver, type GetClientKeyResolverDependencies } from './client-jwks-uri.js';
import type { ProviderConfig } from './config.js';
import { PUBLIC_CLIENT_AUTH_METHOD } from './confidential-clients.js';
import { mtlsEndpointAliasOf } from './mtls-endpoint-aliases.js';
import type { ClientAssertionJtiStorage } from './store.js';
import type { ProviderDependencies } from './dependencies.js';

/** {@link verifyPresentedClientCredential} が読む依存。 */
export type VerifyPresentedClientCredentialDependencies = VerifyPrivateKeyJwtAssertionDependencies;

/**
 * クライアントが提示した認証情報を、使われた認証方式に応じて確かめる。
 *
 * 使われた方式が `private_key_jwt` ならクライアントアサーションを（{@link verifyPrivateKeyJwtAssertion}）、それ以外ならシークレットを core の `verifyClientSecret()` で確かめる。
 * パブリッククライアント（`none`）には確かめるものがないので、`verifyClientSecret()` が何もせずに返る。
 * 使われた方式が証明書で認証する方式（`tls_client_auth`、`self_signed_tls_client_auth`、RFC 8705 §2）のときも、確かめるものがない。
 * その方式になるのは、クライアント認証のステップが、証明書を照合した結果を core の `extractClientCredentials()` に渡したときだけである。
 * ただし、設定の `requireConfidentialClients` が `true` のときは、パブリッククライアントを拒否する（{@link rejectPublicClient}）。
 * 使われた方式が登録された方式であることは、呼ぶ前に core の `validateClientAuthMethod()` で確かめておく。
 *
 * `endpointPath` は呼ばれたエンドポイントのパス（`/token` など）で、アサーションの `aud` の照合に使う。
 *
 * @spec OAuth 2.1 §2.3
 * @spec OIDC Core 1.0 §9
 * @spec RFC 8705 §2
 * @spec FAPI 2.0 Security Profile §5.3.2.1
 * @throws {TokenError} `invalid_client`: シークレットが一致しないとき、アサーションを検証できないか使用済みのとき、または機密クライアントだけを受ける設定でパブリッククライアントが使ったとき
 */
export async function verifyPresentedClientCredential(
  deps: VerifyPresentedClientCredentialDependencies,
  client: TokenClientInfo,
  presented: PresentedClientCredentials,
  endpointPath: string,
): Promise<void> {
  // 機密クライアントだけを受ける設定では、パブリッククライアントを受け付けない（FAPI 2.0 Security Profile §5.3.2.1）。
  rejectPublicClient(deps.config, presented);
  const allowed = deps.config.allowedClientAuthMethods;
  if (allowed && !allowed.includes(presented.method)) {
    throw new TokenError(TokenErrorCode.InvalidClient, 'Unsupported authentication method');
  }
  if (presented.method === 'private_key_jwt') {
    await verifyPrivateKeyJwtAssertion(deps, client, presented.clientAssertion ?? '', endpointPath);
    return;
  }
  // 証明書で認証したクライアントの証明書は、呼び出し側が照合を済ませている（RFC 8705 §2）。
  if (isMutualTlsClientAuthMethod(presented.method)) return;
  // `client_secret` を定数時間で比較する（OAuth 2.1 §7.4.1）。
  await verifyClientSecret(client, presented.clientSecret);
}

/** {@link verifyPrivateKeyJwtAssertion} が読む依存。 */
export type VerifyPrivateKeyJwtAssertionDependencies = Pick<ProviderDependencies, 'config' | 'clientAssertionJtiStore'> & GetClientKeyResolverDependencies;

/**
 * `private_key_jwt` のクライアントアサーションを検証し、`jti` を消費する。
 *
 * core の関数を次の順に呼ぶ。
 * - `decodeClientAssertion()`: JWS のコンパクト形式を分解し、JOSE ヘッダーを検査する
 * - `validateClientAssertionAlg()`: `alg` が `config.tokenEndpointAuthSigningAlgValuesSupported` にあり、クライアントが登録した `tokenEndpointAuthSigningAlg` と一致することを確かめる（`none` と HS 系は拒否する）
 * - `validateClientAssertionClaims()`: `iss` と `sub` がクライアントの `client_id` で、`aud` に呼ばれたエンドポイントの URL（issuer にパスを付けたもの、またはその mTLS 用の別名）か issuer があり（{@link clientAssertionAudiencesOf}）、`exp` が切れておらず、`jti` があることを確かめる。設定の `requireIssuerAsClientAssertionAudience` が `true` のときは、その前に `aud` が文字列であることを確かめ（{@link requireStringAudienceWhenIssuerOnly}）、`aud` には issuer だけを受け付ける
 * - `loadClientAssertionKeys()` と `verifyClientAssertionSignature()`: クライアントが `private_key_jwt` の用途に登録した鍵で署名を検証する。`jwks_uri` のクライアントでは、見慣れない `kid` で `jwks_uri` を取り直す（OIDC Core 1.0 §10.1.1）
 * - `consumeClientAssertionJti()`: `jti` を消費し、使用済みなら拒否する（RFC 7523 §3）
 *
 * 鍵は `alg` とクレームを確かめた後でだけ読むので、受け付けないアサーションのために `jwks_uri` を取得することはない。
 * `jti` は署名を検証した後でだけ消費する。
 *
 * @spec OIDC Core 1.0 §9
 * @spec RFC 7523 §3
 * @spec OIDC Core 1.0 §10.1.1
 * @throws {TokenError} `invalid_client`: アサーションの形式、`alg`、クレーム、鍵、署名のどれかが正しくないとき、`jwks_uri` から鍵を取得できないとき、または使用済みのとき
 */
export async function verifyPrivateKeyJwtAssertion(
  deps: VerifyPrivateKeyJwtAssertionDependencies,
  client: TokenClientInfo,
  clientAssertion: string,
  endpointPath: string,
): Promise<void> {
  const config: ProviderConfig = deps.config;
  const jtiStore: ClientAssertionJtiStorage = deps.clientAssertionJtiStore;

  // JWS のコンパクト形式を分解し、`alg` を確かめる。
  const decoded = decodeClientAssertion(clientAssertion);
  validateClientAssertionAlg(decoded.alg, {
    supportedAlgs: config.tokenEndpointAuthSigningAlgValuesSupported,
    ...(client.tokenEndpointAuthSigningAlg === undefined ? {} : { registeredAlg: client.tokenEndpointAuthSigningAlg }),
  });

  // `aud` には、呼ばれたエンドポイントの URL と issuer のどちらかがあればよい（OIDC Core 1.0 §9、RFC 7523 §3）。
  // OP の URL は、リクエストの URL ではなく issuer から作る（リバースプロキシの後ろでも、ディスカバリーが公開する URL と同じにする）。
  // そのエンドポイントに mTLS 用の別名（`mtls_endpoint_aliases`、RFC 8705 §5）を設定していれば、別名の URL も受け付ける。
  // 設定の `requireIssuerAsClientAssertionAudience` が `true` のときは、issuer の文字列だけを受け付ける（FAPI 2.0 Security Profile §5.3.2.1）。
  requireStringAudienceWhenIssuerOnly(config, decoded.claims);
  const { jti, replayWindowEndsAt } = validateClientAssertionClaims(decoded.claims, {
    clientId: client.clientId,
    audiences: clientAssertionAudiencesOf(config, endpointPath),
    now: Math.floor(Date.now() / 1000),
  });

  // クライアントが `private_key_jwt` の用途に登録した鍵（`jwks_uri` を含む）で署名を検証する。
  const jwks = await loadClientAssertionKeys(getClientKeyResolver(deps), client.clientId, decoded.kid);
  await verifyClientAssertionSignature(decoded, jwks);

  // 同じアサーションの再利用を拒否する（RFC 7523 §3）。
  await consumeClientAssertionJti(jtiStore, { clientId: client.clientId, jti, replayWindowEndsAt });
}

/**
 * クライアントアサーションの `aud` に受け付ける値を返す。
 *
 * 呼ばれたエンドポイントの URL（issuer にパスを付けたもの）と issuer を返す。
 * そのエンドポイントに mTLS 用の別名（設定の `mtlsEndpointAliases`）があれば、別名の URL も加える。
 * mTLS のクライアントは、別名の URL をエンドポイントとして呼ぶためである。
 * 設定の `requireIssuerAsClientAssertionAudience` が `true` のときは、issuer だけを返す。
 *
 * @spec OIDC Core 1.0 §9
 * @spec RFC 7523 §3
 * @spec RFC 8705 §5
 * @spec FAPI 2.0 Security Profile §5.3.2.1
 */
export function clientAssertionAudiencesOf(
  config: Pick<ProviderConfig, 'issuer' | 'mtlsEndpointAliases' | 'requireIssuerAsClientAssertionAudience'>,
  endpointPath: string,
): string[] {
  if (config.requireIssuerAsClientAssertionAudience) return [config.issuer];
  const alias = mtlsEndpointAliasOf(config, endpointPath);
  return [`${config.issuer}${endpointPath}`, config.issuer, ...(alias === undefined ? [] : [alias])];
}

/**
 * issuer の文字列だけを `aud` に受け付ける設定のときに、クライアントアサーションの `aud` が文字列であることを確かめる。
 *
 * 設定の `requireIssuerAsClientAssertionAudience` が `false`（既定）のときは、何も確かめない。
 * `true` のときは、`aud` が配列のアサーションを、issuer だけを入れた配列も含めて拒否する。
 * 文字列の `aud` が issuer と同じであることは、続けて呼ぶ core の `validateClientAssertionClaims()` が、{@link clientAssertionAudiencesOf} の返す issuer と照らして確かめる。
 *
 * @spec FAPI 2.0 Security Profile §5.3.2.1
 * @throws {TokenError} `invalid_client`: 設定が `true` で、`aud` が文字列でないとき
 */
export function requireStringAudienceWhenIssuerOnly(
  config: Pick<ProviderConfig, 'requireIssuerAsClientAssertionAudience'>,
  claims: Readonly<Record<string, unknown>>,
): void {
  if (!config.requireIssuerAsClientAssertionAudience) return;
  if (typeof claims['aud'] !== 'string') {
    throw new TokenError(TokenErrorCode.InvalidClient, 'client_assertion aud must be the issuer identifier as a single string');
  }
}

/**
 * 機密クライアントだけを受ける設定のときに、パブリッククライアントを拒否する。
 *
 * 設定の `requireConfidentialClients` が `false`（既定）のときは、何も確かめない。
 * `true` のときは、使われた認証方式が `none` のリクエストを拒否する。
 * 使われた方式が登録された方式であることは、呼ぶ前に core の `validateClientAuthMethod()` が確かめているので、`none` を使ったクライアントは `none` を登録したパブリッククライアントである。
 *
 * @spec FAPI 2.0 Security Profile §5.3.2.1
 * @spec RFC 6749 §5.2
 * @throws {TokenError} `invalid_client`: 設定が `true` で、パブリッククライアントが使ったとき
 */
export function rejectPublicClient(
  config: Pick<ProviderConfig, 'requireConfidentialClients'>,
  presented: Pick<PresentedClientCredentials, 'method'>,
): void {
  if (config.requireConfidentialClients && presented.method === PUBLIC_CLIENT_AUTH_METHOD) {
    throw new TokenError(TokenErrorCode.InvalidClient, 'This authorization server supports confidential clients only');
  }
}
