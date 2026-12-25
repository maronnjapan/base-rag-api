/**
 * The values the checks of mutual TLS read from a request, as the steps of
 * the mtls feature take them.
 *
 * A mapper only takes the values out of the request: it does not
 * check them, reads no dependency and never throws. readClientCertificate()
 * (certificate.ts) reads the certificate from them.
 *
 * The OP does not terminate TLS: the TLS terminating reverse proxy in front
 * of it hands the certificate of the handshake over, in the Client-Cert
 * header of RFC 9440 as generated. Where the certificate arrives another way
 * (for example, in a different header or in request metadata),
 * change this function and readClientCertificate() to read it from there.
 */
import type { ProviderRequest } from '../../http.js';
import type { MtlsRequestInput } from './certificate.js';
import { VERIFIED_CERTIFICATE_HEADER } from '../../../client-certificate.js';

/**
 * リクエストから、`Client-Cert` ヘッダーと `DPoP` ヘッダーの値を取り出す。
 *
 * ヘッダーが無ければ、その値を `null` にする。
 * `Client-Cert` は、TLS 終端がハンドシェイクで受け取ったクライアント証明書を入れるヘッダーである（RFC 9440 §2.2）。
 * `DPoP` は、証明書束縛を登録したクライアントが DPoP proof を送ったかどうかを見分けるためだけに取り出す。
 *
 * @spec RFC 9440 §2.2
 */
export function mtlsRequestOf(request: ProviderRequest): MtlsRequestInput {
  // CHANGED for Cloudflare (base-rag-api): Cloudflare は Client-Cert ヘッダーを作らない。
  // Worker の入口（src/client-certificate.ts）が、Cloudflare の検証に成功した証明書の SHA-256 を内部用のヘッダーに入れるので、それを読む。
  // 外から届いた同じ名前のヘッダーは、入口で取り除いてある。
  return { clientCert: request.headers[VERIFIED_CERTIFICATE_HEADER] ?? null, dpop: request.headers.dpop ?? null };
}
