import { ApiError } from './errors.ts'

/** アクセストークン（RFC 9068 の JWT）のうち、API が読むクレーム。 */
export interface AccessTokenClaims {
  iss: string
  aud: string[]
  exp: number
  iat?: number
  nbf?: number
  sub: string
  client_id: string
  jti: string
  scope: string
  /** 所属先。認可サーバーが付けないときは、API は `default` として扱う。 */
  org?: string
  cnf: { jkt?: string; 'x5t#S256'?: string }
}

/** アクセストークンの検証で許す、時計のずれ（秒）。 */
export const CLOCK_TOLERANCE_SECONDS = 30

type PublicJwk = JsonWebKey & { kid?: string; alg?: string }

const ALGORITHMS: Record<string, { importParams: EcKeyImportParams | RsaHashedImportParams; verifyParams: AlgorithmIdentifier | EcdsaParams }> = {
  ES256: { importParams: { name: 'ECDSA', namedCurve: 'P-256' }, verifyParams: { name: 'ECDSA', hash: 'SHA-256' } },
  RS256: { importParams: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verifyParams: { name: 'RSASSA-PKCS1-v1_5' } },
}

function invalid(reason: string): ApiError {
  return new ApiError(401, 'invalid_token', reason)
}

function decodeSegment(segment: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw invalid('token_invalid')
  const binary = atob(segment.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}

function decodeJson(segment: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(decodeSegment(segment)))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // 下の throw にまとめる。
  }
  throw invalid('token_invalid')
}

/**
 * 配っておいた公開鍵で、アクセストークンを検証する関数を作る。
 *
 * 鍵は `kid` と `alg` の両方が合うものだけを使う。トークンのヘッダーにある URL（`jku` など）は読まない。
 */
export function accessTokenVerifier(options: { jwks: string; issuer: string; audience: string }) {
  const keys = (JSON.parse(options.jwks) as { keys: PublicJwk[] }).keys
  const imported = new Map<string, Promise<CryptoKey>>()

  function keyOf(kid: unknown, alg: string): Promise<CryptoKey> {
    const jwk = keys.find(key => key.kid === kid && key.alg === alg)
    if (typeof kid !== 'string' || !jwk) throw invalid('token_invalid')
    let key = imported.get(`${alg}:${kid}`)
    if (!key) {
      // 公開鍵の項目だけを渡す。秘密鍵の項目が紛れていても、読み込まない。
      const { kty, crv, x, y, n, e } = jwk
      key = crypto.subtle.importKey('jwk', { kty, crv, x, y, n, e }, ALGORITHMS[alg].importParams, false, ['verify'])
      imported.set(`${alg}:${kid}`, key)
    }
    return key
  }

  return async function verify(token: string, now: number = Math.floor(Date.now() / 1000)): Promise<AccessTokenClaims> {
    const segments = token.split('.')
    if (segments.length !== 3) throw invalid('token_invalid')
    const header = decodeJson(segments[0])
    const typ = typeof header.typ === 'string' ? header.typ.toLowerCase() : ''
    if (typ !== 'at+jwt' && typ !== 'application/at+jwt') throw invalid('token_invalid')
    if (typeof header.alg !== 'string' || !Object.hasOwn(ALGORITHMS, header.alg)) throw invalid('token_invalid')

    const key = await keyOf(header.kid, header.alg)
    const signed = new TextEncoder().encode(`${segments[0]}.${segments[1]}`)
    if (!await crypto.subtle.verify(ALGORITHMS[header.alg].verifyParams, key, decodeSegment(segments[2]), signed)) throw invalid('token_invalid')

    const claims = decodeJson(segments[1])
    const audience = typeof claims.aud === 'string' ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud.filter((item): item is string => typeof item === 'string') : []
    if (claims.iss !== options.issuer || !audience.includes(options.audience)) throw invalid('token_invalid')
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_TOLERANCE_SECONDS <= now) throw invalid('token_expired')
    if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_TOLERANCE_SECONDS > now) throw invalid('token_invalid')
    if (typeof claims.iat === 'number' && claims.iat - CLOCK_TOLERANCE_SECONDS > now) throw invalid('token_invalid')
    for (const name of ['sub', 'client_id', 'jti'] as const) {
      if (typeof claims[name] !== 'string' || claims[name] === '') throw invalid('token_invalid')
    }
    if (typeof claims.scope !== 'string') throw invalid('token_invalid')

    // 送信者との結び付き（cnf）は、DPoP の鍵か証明書のどちらか 1 つだけを受け付ける。両方あるトークンと、どちらもないトークンは拒否する。
    const cnf = (claims.cnf && typeof claims.cnf === 'object' ? claims.cnf : {}) as { jkt?: unknown; 'x5t#S256'?: unknown }
    const jkt = typeof cnf.jkt === 'string' && cnf.jkt !== '' ? cnf.jkt : undefined
    const thumbprint = typeof cnf['x5t#S256'] === 'string' && cnf['x5t#S256'] !== '' ? cnf['x5t#S256'] : undefined
    if ((jkt === undefined) === (thumbprint === undefined)) throw invalid('token_invalid')

    return {
      iss: options.issuer,
      aud: audience,
      exp: claims.exp,
      iat: typeof claims.iat === 'number' ? claims.iat : undefined,
      nbf: typeof claims.nbf === 'number' ? claims.nbf : undefined,
      sub: claims.sub as string,
      client_id: claims.client_id as string,
      jti: claims.jti as string,
      scope: claims.scope,
      org: typeof claims.org === 'string' && claims.org !== '' ? claims.org : undefined,
      cnf: jkt !== undefined ? { jkt } : { 'x5t#S256': thumbprint },
    }
  }
}
