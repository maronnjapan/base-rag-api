// 認可サーバーの署名鍵（JWK Set）を、Web Crypto で作ります。
//
// 秘密鍵の JWK Set は Auth Worker のシークレット OIDC_SIGNING_JWKS に入れます。
// 公開鍵の JWK Set は API Worker に渡します（production.env の RAG_AUTH_JWKS）。
// このファイルは部品です。鍵を画面に出さないように、呼び出すのは store.mjs と signing-rotation.mjs だけにしています。

/** 作る鍵です。新しいトークンは先頭の鍵で署名されるので、ES256 を先に置きます。RS256 は、OpenID Connect が必ず求める鍵です。 */
const ALGORITHMS = [
  { alg: 'ES256', params: { name: 'ECDSA', namedCurve: 'P-256' } },
  { alg: 'RS256', params: { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' } },
]

/** 公開してよい項目です。これ以外（d、p、q など）は、秘密鍵の項目として公開鍵から外します。 */
const PUBLIC_MEMBERS = ['kty', 'crv', 'x', 'y', 'n', 'e', 'kid', 'alg', 'use']

/** 鍵の ID に使う、JWK の拇印（RFC 7638）を計算するための項目です。 */
const THUMBPRINT_MEMBERS = { EC: ['crv', 'kty', 'x', 'y'], RSA: ['e', 'kty', 'n'] }

function base64Url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

/** JWK の拇印（RFC 7638）を返します。同じ鍵からは、いつも同じ値になります。 */
export async function thumbprintOf(jwk) {
  const members = THUMBPRINT_MEMBERS[jwk.kty]
  if (!members) throw new Error(`拇印を計算できない種類の鍵です: ${jwk.kty}`)
  const canonical = JSON.stringify(Object.fromEntries(members.map(member => [member, jwk[member]])))
  return base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)))
}

/** 秘密鍵の JWK Set を新しく作ります。鍵ごとに kid、alg、use を付けます。 */
export async function generateSigningJwks() {
  const keys = []
  for (const { alg, params } of ALGORITHMS) {
    const pair = await crypto.subtle.generateKey(params, true, ['sign', 'verify'])
    // ext と key_ops は、鍵を読み込むときの制限に使われる項目です。署名鍵の内容ではないので外します。
    const { ext: _ext, key_ops: _keyOps, ...jwk } = await crypto.subtle.exportKey('jwk', pair.privateKey)
    keys.push({ ...jwk, kid: await thumbprintOf(jwk), alg, use: 'sig' })
  }
  return { keys }
}

/** 秘密鍵の JWK Set から、公開してよい項目だけを残した JWK Set を作ります。 */
export function publicJwksOf(privateJwks) {
  if (!Array.isArray(privateJwks?.keys) || privateJwks.keys.length === 0) throw new Error('署名鍵の JWK Set に鍵がありません。')
  return {
    keys: privateJwks.keys.map(jwk => {
      if (!jwk.kid || !jwk.alg) throw new Error('署名鍵に kid か alg がありません。')
      return Object.fromEntries(PUBLIC_MEMBERS.filter(member => jwk[member] !== undefined).map(member => [member, member === 'use' ? 'sig' : jwk[member]]))
    }),
  }
}
