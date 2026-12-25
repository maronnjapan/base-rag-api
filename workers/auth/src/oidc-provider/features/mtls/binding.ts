/**
 * トークンの、クライアント証明書への束縛（RFC 8705 §3 / §3.1 / §3.4）。
 *
 * OP は、`tls_client_certificate_bound_access_tokens` を登録したクライアントのアクセストークンを、トークンリクエストで提示された証明書に束縛する。
 * 束縛は、証明書の SHA-256（`x5tS256`）を、アクセストークンの `cnf` の `x5t#S256` に入れて表し（RFC 8705 §3.1）、
 * 保存するアクセストークンのレコードにも同じ `cnf` を残す（イントロスペクションが返す。RFC 8705 §3.2）。
 * 束縛したアクセストークンは、同じ証明書を提示したリクエストだけが、保護されたリソース（UserInfo エンドポイント）で使える（RFC 8705 §3）。
 * 登録していないクライアントのトークンは、証明書を提示していても束縛しない。
 * 登録したクライアントがパブリッククライアントなら、リフレッシュトークンも同じ証明書に束縛し、そのリフレッシュトークンは同じ証明書を提示したトークンリクエストだけが使える（RFC 8705 §4）。
 */
import type { TokenClientInfo } from '../../core/index.js';
import type { RegisteredClient } from '../../config.js';
import type { ClientCertificate } from './certificate.js';
import { MtlsError } from './errors.js';

/** The name of the confirmation method of a certificate-bound token (RFC 8705 §3.1). */
const CERTIFICATE_THUMBPRINT_MEMBER = 'x5t#S256';

/**
 * 証明書に束縛したトークンの確認（`cnf`）のメンバー（RFC 7800 §3.1、RFC 8705 §3.1）。
 *
 * 型の別名にしてあるので、確認の値を `Record<string, string>` として扱う呼び出し側にもそのまま渡せる。
 */
export type CertificateConfirmation = {
  /** クライアント証明書の DER の SHA-256（base64url、パディングなし） */
  'x5t#S256': string;
};

/**
 * 証明書の SHA-256 から、トークンの `cnf` の値を返す。
 *
 * @spec RFC 8705 §3.1
 * @spec RFC 7800 §3.1
 */
export function buildCertificateConfirmation(x5tS256: string): CertificateConfirmation {
  return { [CERTIFICATE_THUMBPRINT_MEMBER]: x5tS256 };
}

/**
 * レコードの `cnf` から、束縛した証明書の SHA-256 を返す。
 *
 * 保存したトークンのレコードにも、JWT のクレームにも使える。
 * `cnf` がないか、`cnf` の `x5t#S256` が文字列でなければ `undefined` を返す（証明書に束縛されていない）。
 *
 * @spec RFC 8705 §3.1
 * @spec RFC 8705 §3.2
 */
export function readCertificateThumbprint(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined;
  const cnf = (record as { cnf?: unknown }).cnf;
  if (typeof cnf !== 'object' || cnf === null) return undefined;
  const thumbprint = (cnf as Record<string, unknown>)[CERTIFICATE_THUMBPRINT_MEMBER];
  return typeof thumbprint === 'string' ? thumbprint : undefined;
}

/**
 * クライアントが `tls_client_certificate_bound_access_tokens`（証明書束縛のアクセストークンを使う）を登録しているかを返す。
 *
 * クライアントの `tlsClientCertificateBoundAccessTokens`（`config.ts` が `RegisteredClient` に足すメンバー）が `true` なら `true` を返す。
 * 動的クライアント登録のクライアントは、登録したメタデータを `registrationMetadata` に `tls_client_certificate_bound_access_tokens` の名前で持つので、その値が `true` のときも `true` を返す。
 * どちらでもなければ `false` を返す（省略したときの既定値は `false`）。
 * 真偽値の `true` だけを数え、文字列の `"true"` のような値は数えない。
 *
 * @spec RFC 8705 §3.4
 */
export function tlsClientCertificateBoundAccessTokensOf(client: TokenClientInfo): boolean {
  const { tlsClientCertificateBoundAccessTokens, registrationMetadata } = client as RegisteredClient & {
    registrationMetadata?: Readonly<Record<string, unknown>>;
  };
  return (
    tlsClientCertificateBoundAccessTokens === true ||
    registrationMetadata?.tls_client_certificate_bound_access_tokens === true
  );
}

/**
 * 証明書束縛を登録したクライアントのトークンリクエストに、DPoP proof が無いことを確かめる。
 *
 * 一つのトークンに付ける束縛は一つだけで、どちらに束縛するかはクライアントの登録で決まる。
 * 証明書束縛を登録したクライアントが `DPoP` ヘッダーを送ったリクエストは、登録と提示が食い違うので拒否する。
 * ヘッダーの値は読まず、あるかどうか（`null` でないか）だけを見る。クライアント証明書を一緒に提示していても拒否する。
 *
 * @spec RFC 8705 §3.4
 * @throws {MtlsError} `invalid_request`: `DPoP` ヘッダーがあるとき
 */
export function rejectDpopProofOfCertificateBoundClient(dpop: string | null): void {
  if (dpop !== null) {
    throw new MtlsError('invalid_request', 'This client is registered for certificate-bound access tokens and must not send a DPoP proof');
  }
}

/**
 * 証明書束縛を登録したクライアントのトークンリクエストに、クライアント証明書があることを確かめて返す。
 *
 * 証明書束縛を登録したクライアントには、束縛していないトークンを発行しない。
 * 証明書の値を受け取れなかったリクエスト（`certificate` が `undefined`）は拒否する。
 *
 * @spec RFC 8705 §3.4
 * @throws {MtlsError} `invalid_request`: クライアント証明書が無いとき
 */
export function requireClientCertificate(certificate: ClientCertificate | undefined): ClientCertificate {
  if (certificate === undefined) {
    throw new MtlsError('invalid_request', 'This client must present its client certificate with every token request');
  }
  return certificate;
}

/**
 * アクセストークンを束縛した証明書と、リクエストで提示された証明書が同じであることを確かめる。
 *
 * 証明書に束縛していないトークン（`boundThumbprint` が `undefined`）には、何も確かめない。
 * 束縛しているトークンは、証明書が提示されていない、または提示された証明書の SHA-256 が違うリクエストを拒否する（MUST）。
 *
 * @spec RFC 8705 §3
 * @throws {MtlsError} `invalid_token`: 証明書が無いとき、別の証明書のとき
 */
export function validateCertificateBoundAccessToken(
  boundThumbprint: string | undefined,
  certificate: ClientCertificate | undefined,
): void {
  if (boundThumbprint === undefined) return;
  if (certificate === undefined) {
    throw new MtlsError('invalid_token', 'The access token is bound to a client certificate, but no client certificate was presented');
  }
  if (certificate.x5tS256 !== boundThumbprint) {
    throw new MtlsError('invalid_token', 'The access token is bound to a different client certificate');
  }
}

/**
 * 発行するリフレッシュトークンを束縛する証明書の確認（`cnf`）を返す。
 *
 * パブリッククライアントのリフレッシュトークンは、アクセストークンと同じ証明書に束縛する（RFC 8705 §4 の SHOULD）。
 * パブリッククライアントはクライアント認証をしないので、束縛しなければ、盗まれたリフレッシュトークンを別の証明書を持つ者が使えるためである。
 * コンフィデンシャルクライアントのリフレッシュトークンは、クライアント認証で送り手が限られているので束縛しない（`undefined` を返す）。
 *
 * @spec RFC 8705 §4
 */
export function selectCertificateRefreshTokenConfirmation(
  publicClient: boolean,
  confirmation: CertificateConfirmation,
): CertificateConfirmation | undefined {
  return publicClient ? confirmation : undefined;
}

/**
 * リフレッシュトークンを束縛した証明書と、トークンリクエストで提示された証明書が同じであることを確かめる。
 *
 * 証明書に束縛していないリフレッシュトークン（`boundThumbprint` が `undefined`）には、何も確かめない。
 * 束縛しているリフレッシュトークンは、証明書が提示されていない、または提示された証明書の SHA-256 が違うリクエストを拒否する。
 * RFC 8705 はこのときのエラーコードを定めていないので、提示されたグラントが無効であることを表す `invalid_grant` にする（RFC 6749 §5.2）。
 *
 * @spec RFC 8705 §4
 * @spec RFC 6749 §5.2
 * @throws {MtlsError} `invalid_grant`: 証明書が無いとき、別の証明書のとき
 */
export function validateCertificateBoundRefreshToken(
  boundThumbprint: string | undefined,
  certificate: ClientCertificate | undefined,
): void {
  if (boundThumbprint === undefined) return;
  if (certificate === undefined) {
    throw new MtlsError('invalid_grant', 'The refresh token is bound to a client certificate, but no client certificate was presented');
  }
  if (certificate.x5tS256 !== boundThumbprint) {
    throw new MtlsError('invalid_grant', 'The refresh token is bound to a different client certificate');
  }
}
