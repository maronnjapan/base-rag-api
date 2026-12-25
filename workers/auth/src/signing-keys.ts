import type { SigningKey, SigningKeyProvider } from './oidc-provider/core/index.js'

/** Secret に入れる署名鍵の 1 本。秘密鍵の JWK に、`kid` と `alg` を必ず付ける。 */
type PrivateJwk = JsonWebKey & { kid?: string; alg?: string }

const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'key_ops', 'ext'] as const

/**
 * Secret の値（秘密鍵の JWK Set の JSON）から、署名鍵を読んで返す。
 *
 * 新しいトークンには、配列の先頭の鍵で署名する。
 * 2 本目以降は、JWKS で公開するだけの鍵である。
 * 鍵を入れ替えるときは、新しい鍵を先頭に足し、古い鍵で署名したトークンの期限が切れてから古い鍵を外す。
 *
 * 対応する `alg` は ES256 と RS256 である。
 * OpenID Connect は RS256 の鍵を必ず求めるので、ES256 の鍵を先頭に置くときも、RS256 の鍵を 1 本入れる。
 *
 * @throws {Error} JSON として読めないとき、`keys` が空のとき、`kid` か `alg` のない鍵があるとき、対応しない `alg` のとき
 */
export async function signingKeysFromSecret(secret: string | undefined): Promise<SigningKey[]> {
  if (!secret) throw new Error('OIDC_SIGNING_JWKS is not set')
  const parsed = JSON.parse(secret) as { keys?: PrivateJwk[] }
  if (!Array.isArray(parsed.keys) || parsed.keys.length === 0) throw new Error('OIDC_SIGNING_JWKS has no keys')
  return Promise.all(parsed.keys.map(signingKeyOf))
}

async function signingKeyOf(jwk: PrivateJwk): Promise<SigningKey> {
  if (!jwk.kid || !jwk.alg) throw new Error('Every key of OIDC_SIGNING_JWKS needs kid and alg')
  const privateKey = await crypto.subtle.importKey('jwk', jwk, importParamsOf(jwk.alg), false, ['sign'])
  const publicJwk: Record<string, unknown> = { ...jwk, use: 'sig' }
  for (const member of PRIVATE_MEMBERS) delete publicJwk[member]
  return { privateKey, publicJwk: publicJwk as JsonWebKey, keyId: jwk.kid }
}

function importParamsOf(alg: string): RsaHashedImportParams | EcKeyImportParams {
  if (alg === 'ES256') return { name: 'ECDSA', namedCurve: 'P-256' }
  if (alg === 'RS256') return { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  throw new Error(`Unsupported signing alg: ${alg}`)
}

/**
 * 署名鍵を 1 回だけ読み込み、同じ isolate の中で使い回す `SigningKeyProvider` を返す。
 *
 * 読み込みに失敗したときは、次の呼び出しでもう一度読む。
 */
export function secretSigningKeyProvider(readSecret: () => string | undefined): SigningKeyProvider {
  let loaded: Promise<SigningKey[]> | undefined
  return {
    getSigningKeys() {
      loaded ??= signingKeysFromSecret(readSecret()).catch((error) => {
        loaded = undefined
        throw error
      })
      return loaded
    },
  }
}
