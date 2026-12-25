/**
 * EXTENSION (mtls): the client certificate of a request, as the OP receives
 * it from the TLS terminating reverse proxy in front of it.
 *
 * The OP does not terminate TLS and does not verify certificates: the proof
 * of possession of the private key, the validation of the chain and the
 * revocation checks belong to the TLS terminator and to whoever configures it
 * (RFC 8705 §6.5). The OP only reads the certificate the terminator hands
 * over with each request.
 *
 * As generated, the certificate is read from the Client-Cert header of
 * RFC 9440 only. Run the OP behind a trusted terminator that removes or
 * overwrites the Client-Cert header a client sent (RFC 9440 §4): the OP
 * believes the header. For a terminator that hands the certificate over
 * another way, change mtlsRequestOf() (request.ts) and
 * readClientCertificate() below.
 *
 * tls_client_auth (RFC 8705 §2.1) authenticates a client only with a
 * certificate whose chain the terminator validated. RFC 9440 has no way to
 * say so, and a terminator may be configured to hand over certificates it
 * did not validate. Set trustVerifiedClientCert only on a private listener
 * where the proxy replaces Client-Cert and forwards verified leaves only.
 */
import { sha256HexToBase64Url } from '../../../client-certificate.js';

export const certificatePolicy = { trustVerifiedClientCert: false };

/** The values of a request the checks of mutual TLS read (request.ts takes them out). */
export interface MtlsRequestInput {
  /** The value of the Client-Cert header (RFC 9440 §2.2), or null without one. */
  readonly clientCert: string | null;
  /** The value of the DPoP header (RFC 9449 §4.1), or null without one: only whether it is there is read. */
  readonly dpop: string | null;
}

/** The client certificate of a request. A request without a certificate has no value at all. */
export interface ClientCertificate {
  /**
   * The SHA-256 of the DER of the certificate, base64url without padding:
   * the value of the x5t#S256 confirmation method (RFC 8705 §3.1). Always
   * present, for a self-signed certificate as for any other.
   */
  readonly x5tS256: string;
  /**
   * Whether the TLS terminator validated the chain of the certificate
   * against its trusted certificate authorities. The reader of the
   * Client-Cert header defaults to false because RFC 9440 has no way to
   * tell. Only tls_client_auth reads it (RFC 8705 §2.1).
   */
  readonly chainVerified: boolean;
  /**
   * The DER of the certificate, when the terminator hands the certificate
   * itself over. Only tls_client_auth reads it, for the subject alternative
   * names of the certificate (x509.ts): without it, no client authenticates
   * with tls_client_auth.
   */
  readonly der?: Uint8Array;
}

/** A Byte Sequence of Structured Field Values (RFC 8941 §3.3.5): base64 between two colons. */
const BYTE_SEQUENCE = /^:([A-Za-z0-9+/]*={0,2}):$/;

/**
 * リクエストの値から、クライアント証明書の値を読んで返す。
 *
 * `Client-Cert` ヘッダー（RFC 9440 §2.2）の値は、証明書の DER を base64 にして両側をコロンで囲んだものである。
 * その DER の SHA-256 を、パディングのない base64url にして `x5tS256` に入れ（RFC 8705 §3.1）、DER そのものを `der` に入れる。
 * `chainVerified` は既定で `false` にする。RFC 9440 には、TLS 終端がチェーンを検証したかどうかを伝える方法が無いためである。
 * 前段で外部の同名ヘッダーを除き、検証済みの証明書だけを受け取れる場合に限り、`certificatePolicy.trustVerifiedClientCert` を `true` にする。
 * ヘッダーが無いとき、値がこの形でないとき（二つの値を並べたもの、base64 として読めないもの、中身が空のもの）は、証明書が無いものとして `undefined` を返す。
 * 証明書の中身（X.509）は解析せず、署名もチェーンも検証しない。
 *
 * @spec RFC 9440 §2.1
 * @spec RFC 9440 §2.2
 * @spec RFC 8705 §3.1
 */
export async function readClientCertificate(input: MtlsRequestInput): Promise<ClientCertificate | undefined> {
  // CHANGED for Cloudflare (base-rag-api): `input.clientCert` は、Cloudflare が検証に成功した証明書の SHA-256（16 進 64 文字）である。
  // Cloudflare は証明書の DER を Worker に渡さないので、`der` は返さない。そのため、証明書の SAN を読む tls_client_auth は使えない。
  // クライアントは、証明書を登録して照合する self_signed_tls_client_auth で認証する（client-auth.ts の matchesRegisteredCertificate()）。
  // チェーンは Cloudflare が検証済みなので、`chainVerified` は true にする。
  const fingerprint = (input.clientCert ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return undefined;
  return { x5tS256: sha256HexToBase64Url(fingerprint), chainVerified: true };
}

/**
 * `Client-Cert` ヘッダーの値から、証明書の DER を取り出して返す。
 *
 * 値は、base64 を両側のコロンで囲んだ一つの Byte Sequence でなければならない（RFC 9440 §2.1）。
 * 前後の空白は無視する。
 * ヘッダーが無いとき（`null`）、この形でないとき、base64 として読めないとき、復号した中身が空のときは `undefined` を返す。
 *
 * @spec RFC 9440 §2.1
 * @spec RFC 8941 §3.3.5
 */
export function decodeClientCertHeader(value: string | null): Uint8Array<ArrayBuffer> | undefined {
  const match = BYTE_SEQUENCE.exec((value ?? '').trim());
  if (match === null || match[1] === undefined) return undefined;
  let binary: string;
  try {
    binary = atob(match[1]);
  } catch {
    return undefined;
  }
  if (binary === '') return undefined;
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/**
 * 証明書の DER の SHA-256 を、パディングのない base64url にして返す。
 *
 * 返す値は、証明書束縛のアクセストークンの `cnf` の `x5t#S256` の値で、改行も空白も含まない。
 *
 * @spec RFC 8705 §3.1
 */
export async function certificateThumbprintOf(der: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
