/**
 * Cloudflare が TLS のハンドシェイクで検証したクライアント証明書の読み取り。Auth Worker と API Worker が使う。
 *
 * 証明書の情報は、`request.cf.tlsClientAuth` だけから読む。
 * リクエストのヘッダーに書かれた証明書の情報は、送信者が自由に書けるので使わない。
 */

/** `request.cf.tlsClientAuth` のうち、このシステムが読む項目。 */
export interface TlsClientAuth {
  certPresented?: string
  certVerified?: string
  certRevoked?: string
  certFingerprintSHA256?: string
}

export function tlsClientAuthOf(request: Request): TlsClientAuth | undefined {
  return (request as { cf?: { tlsClientAuth?: TlsClientAuth } }).cf?.tlsClientAuth
}

/**
 * 検証に成功したクライアント証明書の SHA-256（16 進の小文字 64 文字）を返す。
 *
 * 証明書が提示されていないとき、検証に失敗したとき、失効しているとき、値が欠けているときは `undefined` を返す。
 */
export function verifiedCertificateSha256(tls: TlsClientAuth | undefined): string | undefined {
  if (tls?.certPresented !== '1' || tls.certVerified !== 'SUCCESS' || tls.certRevoked !== '0') return undefined
  const fingerprint = tls.certFingerprintSHA256?.toLowerCase() ?? ''
  return /^[0-9a-f]{64}$/.test(fingerprint) ? fingerprint : undefined
}

/** 16 進の SHA-256 を、`cnf` の `x5t#S256` と同じ形（パディングのない base64url）にして返す。ハッシュは計算し直さない。 */
export function sha256HexToBase64Url(hex: string): string {
  let binary = ''
  for (let index = 0; index < hex.length; index += 2) binary += String.fromCharCode(Number.parseInt(hex.slice(index, index + 2), 16))
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
