import { step } from '../../../endpoints/step.js';
import type { EndpointResponse } from '../../../endpoints/response.js';
import { TLS_CLIENT_AUTH_METHOD } from '../client-auth.js';
import { CERTIFICATE_SUBJECT_METADATA, parseIpAddress } from '../subject.js';

export const meta = step({
  id: 'validate-mtls-client-metadata',
  endpoint: 'register',
  feature: 'mtls',
  kind: 'validate',
  label: 'mTLS のクライアントメタデータを検証して登録する',
  spec: 'RFC 8705 §2.1.2 / §3.4 / RFC 7591 §2',
  function: 'registerMtlsClientMetadata',
  consumes: ['metadata', 'client', 'dpopClient'],
  optional: ['dpopClient'],
  produces: ['mtlsClient', 'mtlsRejection'],
  removable: false,
  after: ['validate-metadata', 'validate-dpop-client-metadata'],
  before: ['store-client'],
});

/** What registerMtlsClientMetadata() decided. */
export interface MtlsClientRegistration<Client> {
  /**
   * The client to register, with tls_client_certificate_bound_access_tokens
   * among its registered metadata, and for a client of tls_client_auth the
   * subject alternative name it registered.
   */
  mtlsClient?: Client;
  /** The error response to answer with when the metadata of mutual TLS is not registrable. */
  mtlsRejection?: EndpointResponse;
}

/** The name of the client metadata of the subject distinguished name (RFC 8705 §2.1.2), which this OP does not compare. */
const SUBJECT_DN_METADATA = 'tls_client_auth_subject_dn';

/**
 * 登録するクライアントのメタデータに、mTLS のメタデータ（`tls_client_certificate_bound_access_tokens` と、`tls_client_auth` のクライアントの証明書の主体）を入れて返す。
 *
 * `tls_client_certificate_bound_access_tokens` は、クライアントが証明書束縛のアクセストークンを使うかを示す真偽値のクライアントメタデータで、省略したときは `false` である（RFC 8705 §3.4）。
 * リクエストのメタデータ（`metadata`。ソフトウェアステートメントを適用したもの）の値を検証し、省略していれば `false` にして、`client.metadata` に `tls_client_certificate_bound_access_tokens` の名前で入れたクライアントを `mtlsClient` に入れて返す。
 * 登録エンドポイントは、このクライアントを保存し、201 のレスポンスで登録したメタデータとして返す（RFC 7591 §3.2.1）。
 * 保存したクライアントは `registrationMetadata` にこの値を持つので、トークンエンドポイントの `tlsClientCertificateBoundAccessTokensOf()` が読む。
 *
 * `token_endpoint_auth_method` が `tls_client_auth` のクライアントは、証明書の主体も登録する（{@link registeredSubjectMetadataOf}）。
 * 主体は、`tls_client_auth_san_dns`、`tls_client_auth_san_uri`、`tls_client_auth_san_ip`、`tls_client_auth_san_email` のどれか一つで、`client.metadata` に同じ名前で入れる。保存したクライアントの `registrationMetadata` から、`registeredCertificateSubjectOf()`（subject.ts）が読む。
 * ほかの認証方式のクライアントでは、これらのメタデータを読まない（知らないメタデータとして、これまでどおり登録に残さない）。
 *
 * `client` には、前のブロック（DPoP の機能）が登録するメタデータを足したクライアントを渡す。
 * 前のステップが同じ名前のメタデータを登録していれば（動的クライアント登録の設定の `customClientMetadata` にその名前の検証関数を置いたとき）、リクエストの値の代わりにその値を検証する。
 * `client` も `metadata` も書き換えない。
 *
 * 次の登録は受け付けず、動的クライアント登録のエラーと同じ形（RFC 7591 §3.2.2）の 400 の `invalid_client_metadata`（キャッシュを禁止した JSON）のレスポンスの記述を `mtlsRejection` に入れて返す。
 * - `tls_client_certificate_bound_access_tokens` が真偽値でない（文字列の `"true"`、`null` など）。
 * - `tls_client_certificate_bound_access_tokens` と `dpop_bound_access_tokens` の両方が `true` である。一つのトークンに付ける束縛は一つだけで、どちらに束縛するかが決まらないためである。`dpop_bound_access_tokens` は、登録するクライアントのメタデータと、リクエストのメタデータの両方で見る。
 * - `tls_client_auth` のクライアントの主体が登録できない（{@link registeredSubjectMetadataOf}）。
 * 動的クライアント登録の機能のエラーの型を使わないのは、mTLS の機能がその機能なしでも生成されるためである（そのときもこのファイルは生成されるが、登録エンドポイントがないので、どこからも呼ばれない）。
 *
 * @spec RFC 8705 §2.1.2
 * @spec RFC 8705 §3.4
 * @spec RFC 7591 §2
 * @spec RFC 7591 §3.2.2
 */
export function registerMtlsClientMetadata<Client extends { readonly metadata: Readonly<Record<string, unknown>> }>(
  metadata: Readonly<Record<string, unknown>>,
  client: Client,
): MtlsClientRegistration<Client> {
  const value = 'tls_client_certificate_bound_access_tokens' in client.metadata
    ? client.metadata['tls_client_certificate_bound_access_tokens']
    : metadata['tls_client_certificate_bound_access_tokens'];
  if (value !== undefined && typeof value !== 'boolean') {
    return { mtlsRejection: invalidClientMetadata('tls_client_certificate_bound_access_tokens must be a boolean') };
  }
  const dpopBound = client.metadata['dpop_bound_access_tokens'] === true || metadata['dpop_bound_access_tokens'] === true;
  if (value === true && dpopBound) {
    return {
      mtlsRejection: invalidClientMetadata(
        'tls_client_certificate_bound_access_tokens and dpop_bound_access_tokens must not both be true',
      ),
    };
  }
  const subject = registeredSubjectMetadataOf(metadata, client.metadata);
  if ('rejection' in subject) return { mtlsRejection: invalidClientMetadata(subject.rejection) };
  return {
    mtlsClient: {
      ...client,
      metadata: { ...client.metadata, tls_client_certificate_bound_access_tokens: value ?? false, ...subject.metadata },
    },
  };
}

/**
 * `tls_client_auth` のクライアントが登録する証明書の主体のメタデータを検証し、登録するメタデータ（`metadata`）か、登録できない理由（`rejection`）を返す。
 *
 * 登録するクライアントの `token_endpoint_auth_method`（`registered`。既定値を適用したもの）が `tls_client_auth` でなければ、何も読まずに空のメタデータを返す。
 * `tls_client_auth` のクライアントは、証明書の主体を、次のメタデータのどれか一つで登録する（RFC 8705 §2.1.2 の MUST）。値は、`registered` に同じ名前があればその値を、無ければリクエストのメタデータ（`requested`）の値を読む。
 * - `tls_client_auth_san_dns`、`tls_client_auth_san_uri`、`tls_client_auth_san_email`: 空でない文字列
 * - `tls_client_auth_san_ip`: IPv4 か IPv6 のアドレスとして読める文字列（`parseIpAddress()`、subject.ts）
 *
 * 次のときは、理由の文を `rejection` に入れて返す。
 * - `tls_client_auth_subject_dn` がある。この OP は主体の DN を比べないので、DN で登録したクライアントは認証できない。ほかのメタデータがあっても登録を受け付けない
 * - 4 つのメタデータのどれかが、上の形でない
 * - 4 つのメタデータが一つも無い、または二つ以上ある
 *
 * @spec RFC 8705 §2.1
 * @spec RFC 8705 §2.1.2
 */
export function registeredSubjectMetadataOf(
  requested: Readonly<Record<string, unknown>>,
  registered: Readonly<Record<string, unknown>>,
): { metadata: Record<string, string> } | { rejection: string } {
  if (registered['token_endpoint_auth_method'] !== TLS_CLIENT_AUTH_METHOD) return { metadata: {} };
  const valueOf = (name: string): unknown => (name in registered ? registered[name] : requested[name]);
  const names = CERTIFICATE_SUBJECT_METADATA.map((subject) => subject.metadata);
  if (valueOf(SUBJECT_DN_METADATA) !== undefined) {
    return { rejection: `${SUBJECT_DN_METADATA} is not supported: register one of ${names.join(', ')}` };
  }
  const subjects: Record<string, string> = {};
  for (const { kind, metadata: name } of CERTIFICATE_SUBJECT_METADATA) {
    const value = valueOf(name);
    if (value === undefined) continue;
    if (typeof value !== 'string' || value === '') return { rejection: `${name} must be a non-empty string` };
    if (kind === 'ip' && parseIpAddress(value) === undefined) return { rejection: `${name} must be an IPv4 or IPv6 address` };
    subjects[name] = value;
  }
  if (Object.keys(subjects).length !== 1) {
    return { rejection: `A client of ${TLS_CLIENT_AUTH_METHOD} must register exactly one of ${names.join(', ')}` };
  }
  return { metadata: subjects };
}

/**
 * 400 の `invalid_client_metadata` のレスポンスの記述を返す。
 *
 * 動的クライアント登録のエラーと同じ形（RFC 7591 §3.2.2）の、キャッシュを禁止した JSON である。
 *
 * @spec RFC 7591 §3.2.2
 */
function invalidClientMetadata(description: string): EndpointResponse {
  return {
    status: 400,
    body: { error: 'invalid_client_metadata', error_description: description },
    headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' },
  };
}
