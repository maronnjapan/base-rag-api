/**
 * EXTENSION (mtls): the authentication of a client with the client
 * certificate of its request (RFC 8705 §2).
 *
 * A client registered with self_signed_tls_client_auth (RFC 8705 §2.2)
 * authenticates with a self-signed certificate. It registers the certificate
 * in the x5c of a JWK (RFC 7517 §4.7): among its keys of the
 * self_signed_tls_client_auth purpose, or in the JWK Set of its jwks_uri. It
 * then presents the same certificate in the TLS handshake of each request,
 * and names itself with client_id.
 *
 * The OP compares the SHA-256 of the presented certificate with the SHA-256
 * of the first certificate of each registered x5c: the client is
 * authenticated when one of them is the same. The OP parses no certificate,
 * validates no chain (chainVerified of the certificate is not read), and does
 * not check that the key of the certificate is the key the other members of
 * the JWK represent.
 *
 * A client registered with tls_client_auth (RFC 8705 §2.1) authenticates
 * with a certificate a certificate authority issued. It registers the one
 * subject alternative name the OP is to expect in the certificate
 * (tlsClientAuthSanDns … of RegisteredClient, config.ts). The OP compares
 * the names of the presented certificate with it, and only when the reader
 * of the certificate says the TLS terminator validated the chain
 * (chainVerified): subject.ts. By default the reader says false, so
 * tls_client_auth requires the operator to enable trustVerifiedClientCert
 * behind a proxy that forwards only verified client certificates.
 *
 * The blocks before the authenticate-client steps call
 * authenticateMtlsClient() and hand its result to the step, which gives it to
 * extractClientCredentials() of core. Core takes the method of the result as
 * the method the request used when the request sent no other credential. A
 * request the certificate did not authenticate has no result: core then
 * rejects a client registered with a method of mutual TLS only, with
 * invalid_client (validateClientAuthMethod()).
 */
import {
  isClientJwksUriError,
  selectRegisteredClientAuthMethods,
  type Jwk,
  type JwkSet,
  type MutualTlsClientAuthentication,
} from '../../core/index.js';
import { getClientKeyResolver, type GetClientKeyResolverDependencies } from '../../client-jwks-uri.js';
import type { ProviderDependencies } from '../../dependencies.js';
import { certificateThumbprintOf, readClientCertificate, type MtlsRequestInput } from './certificate.js';
import { presentsRegisteredSubject } from './subject.js';

/** The token_endpoint_auth_method of a client that authenticates with a certificate a certificate authority issued (RFC 8705 §2.1.1). */
export const TLS_CLIENT_AUTH_METHOD = 'tls_client_auth';

/** The token_endpoint_auth_method of a client that authenticates with a self-signed certificate (RFC 8705 §2.2.1). */
export const SELF_SIGNED_TLS_CLIENT_AUTH_METHOD = 'self_signed_tls_client_auth';

/**
 * The purpose of the keys a client registers its self-signed certificates
 * with (ClientKeyResolver of core): the x5c of each JWK of the purpose holds
 * a certificate the client may present.
 */
export const SELF_SIGNED_CERTIFICATE_KEY_PURPOSE = 'self_signed_tls_client_auth';

/** {@link authenticateMtlsClient} が読む依存。 */
export type AuthenticateMtlsClientDependencies = Pick<ProviderDependencies, 'tokenClientResolver'> &
  GetClientKeyResolverDependencies;

/**
 * リクエストのクライアント証明書で、`clientId` のクライアントを認証し、認証できたときだけその結果を返す。
 *
 * クライアントが登録した方式ごとに、証明書を登録と照らし合わせる。
 * - `tls_client_auth`（RFC 8705 §2.1）: TLS 終端がチェーンを検証したと伝えられた証明書の SAN が、クライアントの登録した主体と同じとき（`presentsRegisteredSubject()`、subject.ts）
 * - `self_signed_tls_client_auth`（RFC 8705 §2.2）: 提示された証明書が、クライアントの登録した証明書のどれかと同じとき（{@link presentsRegisteredCertificate}）。チェーンの検証の結果（`chainVerified`）は読まない
 * 両方を登録したクライアントは、`tls_client_auth` を先に確かめる（`jwks_uri` を取得せずに済む）。返す結果の `method` は、認証できた方式である。
 *
 * 次のどれかに当たるときは、認証せずに `undefined` を返す。エラーは投げない。
 * - `clientId` が無いか空である。証明書で認証するクライアントは、リクエストの `client_id` で自分を示す（RFC 8705 §2）。
 * - `clientId` のクライアントが登録されていない。
 * - クライアントが `tls_client_auth` も `self_signed_tls_client_auth` も登録していない。
 * - リクエストからクライアント証明書の値を受け取れない（`readClientCertificate()`）。
 * - 提示された証明書が、登録したどの方式の照合にも合わない。
 *
 * `undefined` を返したリクエストを拒否するかどうかは、後のクライアント認証のステップが決める。
 * 証明書で認証する方式だけを登録したクライアントのリクエストは、ほかの認証情報を持たないので、core の `validateClientAuthMethod()` が `invalid_client` で拒否する。
 * `private_key_jwt` なども登録したクライアントは、その方式の認証情報を送れば、証明書が無くても認証できる。
 *
 * @spec RFC 8705 §2
 * @spec RFC 8705 §2.1
 * @spec RFC 8705 §2.2
 * @throws {Error} クライアントの登録が `none` をほかの方式と並べているとき（core の `selectRegisteredClientAuthMethods()`）
 */
export async function authenticateMtlsClient(
  deps: AuthenticateMtlsClientDependencies,
  input: MtlsRequestInput,
  clientId: string | undefined,
): Promise<MutualTlsClientAuthentication | undefined> {
  if (clientId === undefined || clientId === '') return undefined;
  const client = await deps.tokenClientResolver.findClient(clientId);
  if (client === null) return undefined;
  const methods = selectRegisteredClientAuthMethods(client);
  const pki = methods.includes(TLS_CLIENT_AUTH_METHOD);
  const selfSigned = methods.includes(SELF_SIGNED_TLS_CLIENT_AUTH_METHOD);
  if (!pki && !selfSigned) return undefined;

  const certificate = await readClientCertificate(input);
  if (certificate === undefined) return undefined;

  // 認証局が発行した証明書は、チェーンが検証済みで、SAN が登録した主体と同じかどうかを確かめる（RFC 8705 §2.1）。
  if (pki && presentsRegisteredSubject(client, certificate)) {
    return { clientId, method: TLS_CLIENT_AUTH_METHOD };
  }
  // 自己署名の証明書は、登録した証明書と同じものかどうかだけを確かめる。チェーンの検証の結果（`chainVerified`）は読まない（RFC 8705 §2.2）。
  if (selfSigned && (await presentsRegisteredCertificate(deps, clientId, certificate.x5tS256))) {
    return { clientId, method: SELF_SIGNED_TLS_CLIENT_AUTH_METHOD };
  }
  return undefined;
}

/**
 * 提示された証明書が、クライアントの登録した証明書のどれかと同じかどうかを返す。
 *
 * クライアントが `self_signed_tls_client_auth` の用途（{@link SELF_SIGNED_CERTIFICATE_KEY_PURPOSE}）に登録した JWK を読み、その証明書と照らし合わせる（{@link matchesRegisteredCertificate}）。
 * `jwks_uri` を登録したクライアントでは、`getClientKeyResolver()` が `jwks_uri` の鍵を返す（設定の `clientJwksUriPurposes` にこの用途があるとき）。
 * キャッシュした `jwks_uri` の鍵のどれとも同じでなければ、提示された証明書の SHA-256 を `kid` の手がかりにして、もう一度読む。
 * キャッシュは、見慣れない `kid` を `jwks_uri` を取り直す合図にするので（OIDC Core 1.0 §10.1.1。取り直す間隔は `clientJwksUriRefetchIntervalSeconds` で抑える）、クライアントが `jwks_uri` の証明書を入れ替えた直後でも認証できる（RFC 8705 §2.2.2）。
 * 値で登録した鍵では、二度目も同じ鍵が返る。
 *
 * `jwks_uri` を取得できないとき（宛先の方針で拒否した、応答しない、JWK Set 以外を返した）は、同じ証明書が無いものとして `false` を返す。
 * それ以外の例外（リゾルバが投げた例外など）は、そのまま投げる。
 *
 * @spec RFC 8705 §2.2
 * @spec RFC 8705 §2.2.2
 * @spec OIDC Core 1.0 §10.1.1
 */
export async function presentsRegisteredCertificate(
  deps: GetClientKeyResolverDependencies,
  clientId: string,
  x5tS256: string,
): Promise<boolean> {
  const resolver = getClientKeyResolver(deps);
  try {
    if (await matchesRegisteredCertificate(await resolver.findClientKeys(clientId, SELF_SIGNED_CERTIFICATE_KEY_PURPOSE), x5tS256)) {
      return true;
    }
    const refreshed = await resolver.findClientKeys(clientId, SELF_SIGNED_CERTIFICATE_KEY_PURPOSE, { kid: x5tS256 });
    return await matchesRegisteredCertificate(refreshed, x5tS256);
  } catch (error) {
    // クラスではなく形で見分ける。プロセスで共有するキャッシュは、別に読み込まれた core の複製が作ったものかもしれない（isClientJwksUriError）。
    if (isClientJwksUriError(error)) return false;
    throw error;
  }
}

/**
 * JWK Set のどれかの JWK の証明書が、SHA-256 が `x5tS256` の証明書と同じかどうかを返す。
 *
 * JWK の証明書は、`x5c` の最初の要素である（RFC 7517 §4.7。その鍵自身の証明書）。
 * その SHA-256 を求め（{@link registeredCertificateThumbprintOf}）、`x5tS256` と同じ文字列かどうかを比べる。
 * `x5c` を持たない JWK と、`x5c` の最初の要素を base64 として読めない JWK は、照らし合わせる証明書を持たないものとして飛ばす。
 * `x5c` の二つ目より後の証明書（発行者の証明書）は読まない。
 *
 * @spec RFC 8705 §2.2
 * @spec RFC 7517 §4.7
 */
export async function matchesRegisteredCertificate(jwks: JwkSet, x5tS256: string): Promise<boolean> {
  for (const key of jwks.keys) {
    if ((await registeredCertificateThumbprintOf(key)) === x5tS256) return true;
  }
  return false;
}

/**
 * JWK が登録した証明書の SHA-256 を、パディングのない base64url にして返す。
 *
 * `x5c` の最初の要素（証明書の DER の base64、RFC 7517 §4.7）を復号し、その SHA-256 を求める。
 * `x5c` が無いとき、空のとき、最初の要素を base64 として読めないとき、復号した中身が空のときは `undefined` を返す。
 * 証明書の中身（X.509）は解析せず、その鍵が JWK のほかのメンバーの鍵と同じかどうかも確かめない。
 *
 * @spec RFC 7517 §4.7
 * @spec RFC 8705 §2.2.2
 */
export async function registeredCertificateThumbprintOf(key: Jwk): Promise<string | undefined> {
  const certificate = key.x5c?.[0];
  if (certificate === undefined) return undefined;
  let binary: string;
  try {
    binary = atob(certificate);
  } catch {
    return undefined;
  }
  if (binary === '') return undefined;
  return certificateThumbprintOf(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}
