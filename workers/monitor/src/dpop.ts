/**
 * DPoP proof（RFC 9449）を作る。
 *
 * 定期試験は、アプリと同じ手順でトークンを受け取り、API を呼ぶ。そのために、試験のたびに鍵を作り、リクエストごとに proof に署名する。
 */

export interface DpopKey {
  privateKey: CryptoKey
  /** proof のヘッダーに入れる公開鍵。`kty`、`crv`、`x`、`y` のほかの項目は入れない。 */
  publicJwk: { kty: string; crv: string; x: string; y: string }
}

export interface DpopProofClaims {
  /** HTTP メソッド。 */
  htm: string
  /** リクエストの URL。クエリと `#` より後ろは含めない。 */
  htu: string
  /** サーバーが `DPoP-Nonce` ヘッダーで指定した値。 */
  nonce?: string
  /** API に送るアクセストークン。ハッシュが `ath` に入る。 */
  accessToken?: string
}

export function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return btoa(String.fromCharCode(...array)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function encodeJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)))
}

/** ES256 の鍵を作る。秘密鍵は取り出せない形で持つ。 */
export async function generateDpopKey(): Promise<DpopKey> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey) as { kty: string; crv: string; x: string; y: string }
  return { privateKey: pair.privateKey, publicJwk: { kty, crv, x, y } }
}

/** リクエスト 1 件のための proof を作る。`jti` は毎回新しい値にするので、同じ proof を 2 回送ることはない。 */
export async function createDpopProof(key: DpopKey, claims: DpopProofClaims, now: number = Date.now()): Promise<string> {
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: key.publicJwk }
  const payload: Record<string, unknown> = { jti: crypto.randomUUID(), htm: claims.htm, htu: claims.htu, iat: Math.floor(now / 1000) }
  if (claims.nonce !== undefined) payload.nonce = claims.nonce
  if (claims.accessToken !== undefined) {
    payload.ath = base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(claims.accessToken)))
  }
  const signingInput = `${encodeJson(header)}.${encodeJson(payload)}`
  // WebCrypto の ECDSA の署名は、r と s を並べた 64 バイトである。JWS の ES256 も同じ形なので、変換せずに使う。
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(signingInput))
  return `${signingInput}.${base64Url(signature)}`
}
