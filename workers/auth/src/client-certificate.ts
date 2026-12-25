import { tlsClientAuthOf, verifiedCertificateSha256 } from '../../shared/client-certificate.ts'

export { sha256HexToBase64Url } from '../../shared/client-certificate.ts'

/**
 * Cloudflare が検証したクライアント証明書を、OP に渡す。
 *
 * OP（maronn-oidc が生成したコード）は TLS を終端しないので、証明書をリクエストのヘッダーから読む。
 * Cloudflare の Worker は、証明書の検証結果を `request.cf.tlsClientAuth` で受け取る。
 * そこで、検証に成功した証明書の SHA-256 だけを、内部用のヘッダーに書き写す。
 * 外から届いた同じ名前のヘッダーと `Client-Cert` ヘッダーは、必ず取り除く。取り除かないと、証明書を持たない送信者が証明書を名乗れるためである。
 */
export const VERIFIED_CERTIFICATE_HEADER = 'x-rag-verified-client-cert-sha256'

/**
 * 内部用のヘッダーを、Cloudflare の検証結果だけから作り直したリクエストを返す。
 *
 * `trust` が false のとき（クライアント証明書を求めないホストで受けたとき）は、ヘッダーを取り除くだけで、書き込まない。
 */
export function withVerifiedClientCertificate(request: Request, trust: boolean): Request {
  const headers = new Headers(request.headers)
  headers.delete('client-cert')
  headers.delete(VERIFIED_CERTIFICATE_HEADER)
  const fingerprint = trust ? verifiedCertificateSha256(tlsClientAuthOf(request)) : undefined
  if (fingerprint !== undefined) headers.set(VERIFIED_CERTIFICATE_HEADER, fingerprint)
  return new Request(request, { headers })
}
