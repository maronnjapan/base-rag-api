import { sha256HexToBase64Url, tlsClientAuthOf, verifiedCertificateSha256 } from '../../shared/client-certificate.ts'
import { INDEX_SCOPES, REPLAY_MIN_TTL_SECONDS, REPLAY_SHARDS, SCOPE_QUERY, type Principal, type ReplayRpc } from '../../shared/contracts.ts'
import { isDpopError } from '../../auth/src/oidc-provider/features/dpop/errors.js'
import { computeJwkThumbprint, validateDpopProofJwk } from '../../auth/src/oidc-provider/features/dpop/jwk.js'
import {
  consumeDpopProofJti,
  decodeDpopProof,
  readDpopProofHeader,
  validateDpopProofAccessTokenHash,
  validateDpopProofAlg,
  validateDpopProofClaims,
  verifyDpopProofSignature,
} from '../../auth/src/oidc-provider/features/dpop/proof.js'
import { readDpopAuthorization, validateDpopAccessTokenBinding, validateDpopCredentials } from '../../auth/src/oidc-provider/features/dpop/resource.js'
import type { ApiEnv } from './env.ts'
import { ApiError } from './errors.ts'
import { accessTokenVerifier, type AccessTokenClaims } from './token.ts'

/**
 * 送信者の確認。次の順に確かめ、どれかに失敗したら、費用のかかる処理に進まずに断る。
 *
 * 1. アクセストークン（署名、発行者、宛先、期限）。失敗は 401。
 * 2. 送信者の証明。`API_HOST` では DPoP、`API_MTLS_HOST` ではクライアント証明書（mTLS）。失敗は 401。使用済みかどうかを確かめられないときは 503。
 * 3. 権限（`rag:query` と、検索できる資料の種類）。失敗は 403。`assertPermitted()` が確かめる。
 *
 * DPoP proof の検証には、maronn-oidc が Auth Worker に生成した関数を使う。認可サーバーと同じ規則で検証するためである。
 */

/** API が受け付ける DPoP proof の署名アルゴリズム。 */
export const DPOP_ALGS = ['ES256'] as const
/** DPoP proof の `iat` を、どれだけ過去まで受け付けるか（秒）。 */
const DPOP_MAX_AGE_SECONDS = 60
/** DPoP proof の `iat` を、どれだけ未来まで受け付けるか（秒）。 */
const DPOP_LEEWAY_SECONDS = 5

export type HostRole = 'dpop' | 'mtls'

export function hostRoleOf(env: Pick<ApiEnv, 'API_HOST' | 'API_MTLS_HOST'>, hostname: string): HostRole | undefined {
  // ホスト名の設定がないのは、テストだけである。
  if (!env.API_HOST || hostname === env.API_HOST) return 'dpop'
  if (env.API_MTLS_HOST && hostname === env.API_MTLS_HOST) return 'mtls'
  return undefined
}

export function challenge(role: HostRole, error?: 'invalid_token' | 'invalid_dpop_proof' | 'insufficient_scope'): Record<string, string> {
  const scheme = role === 'dpop' ? 'DPoP' : 'Bearer'
  const parts = [error ? `error="${error}"` : '', role === 'dpop' ? `algs="${DPOP_ALGS.join(' ')}"` : ''].filter(Boolean)
  return { 'WWW-Authenticate': parts.length ? `${scheme} ${parts.join(', ')}` : scheme }
}

function replayStubOf(env: ApiEnv, shardKey: string): ReplayRpc {
  if (!env.REPLAY) throw new ApiError(503, 'temporarily_unavailable', 'sender_unverifiable')
  // 同じ鍵の proof は、いつも同じ Durable Object に届く。そこで 1 回だけ受け付ける。
  let hash = 0
  for (const char of shardKey) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return env.REPLAY.get(env.REPLAY.idFromName(`replay-${hash % REPLAY_SHARDS}`)) as unknown as ReplayRpc
}

async function verifyDpop(request: Request, env: ApiEnv, token: string, claims: AccessTokenClaims, publicUrl: string, now: number): Promise<void> {
  try {
    const proof = readDpopProofHeader(request.headers.get('dpop'))
    if (proof === undefined) throw new ApiError(401, 'invalid_dpop_proof', 'dpop_missing', challenge('dpop', 'invalid_dpop_proof'))
    const decoded = decodeDpopProof(proof)
    validateDpopProofAlg(decoded.alg, DPOP_ALGS)
    const jwk = validateDpopProofJwk(decoded.jwk, decoded.alg)
    await verifyDpopProofSignature(decoded, jwk)
    // `htu` は、設定で決めた公開 URL と比べる。リクエストの URL や転送用のヘッダーからは作らない。
    const validated = validateDpopProofClaims(decoded.claims, { method: request.method, uris: [publicUrl], now, maxAgeSeconds: DPOP_MAX_AGE_SECONDS, leewaySeconds: DPOP_LEEWAY_SECONDS })
    await validateDpopProofAccessTokenHash(decoded.claims, token)
    const jkt = await computeJwkThumbprint(jwk)
    validateDpopAccessTokenBinding(claims.cnf.jkt, jkt)

    // ここまでの検査をすべて通った proof だけを、使用済みとして記録する。
    const replay = replayStubOf(env, jkt)
    const store = {
      async consume(key: string, expiresAt: number): Promise<boolean> {
        try {
          return await replay.consume(`${publicUrl}|${key}`, Math.max(expiresAt, now + REPLAY_MIN_TTL_SECONDS))
        } catch (error) {
          console.error(JSON.stringify({ event: 'api.replay_unavailable', message: String(error) }))
          // 使用済みかどうかを確かめられないときは、通さない。
          throw new ApiError(503, 'temporarily_unavailable', 'sender_unverifiable', { 'Retry-After': '5' })
        }
      },
    }
    await consumeDpopProofJti(store, { jkt, jti: validated.jti, replayWindowEndsAt: validated.replayWindowEndsAt })
  } catch (error) {
    if (!isDpopError(error)) throw error
    const replayed = error.errorDescription.includes('already been used')
    throw new ApiError(401, 'invalid_dpop_proof', replayed ? 'dpop_replayed' : 'dpop_invalid', challenge('dpop', 'invalid_dpop_proof'))
  }
}

function verifyCertificate(request: Request, claims: AccessTokenClaims): void {
  const fingerprint = verifiedCertificateSha256(tlsClientAuthOf(request))
  // 通常は WAF が先に拒否する。WAF の設定が外れていても、証明書のない通信はここで断る。
  if (fingerprint === undefined) throw new ApiError(401, 'invalid_token', 'mtls_missing', challenge('mtls', 'invalid_token'))
  // トークンを受け取ったときと同じ証明書でなければ断る。ほかの有効な証明書でも通さない。
  if (sha256HexToBase64Url(fingerprint) !== claims.cnf['x5t#S256']) throw new ApiError(401, 'invalid_token', 'mtls_mismatch', challenge('mtls', 'invalid_token'))
}

/** 質問する権限と、検索できる資料の種類が 1 つ以上あることを確かめる。 */
export function assertPermitted(principal: Principal): void {
  if (!principal.scopes.includes(SCOPE_QUERY) || principal.indexes.length === 0) {
    throw new ApiError(403, 'insufficient_scope', 'scope_violation', challenge(principal.binding, 'insufficient_scope'))
  }
}

export interface Authorizer {
  (request: Request, role: HostRole): Promise<Principal>
}

/**
 * 送信者を確かめる関数を作る。成功すると、確かめた利用者、クライアント、権限を返す。
 * 利用者を表す値は、検証したトークンだけから読む。リクエストのヘッダーに書かれた利用者の情報は使わない。
 */
export function authorizerOf(env: ApiEnv, now: () => number = () => Math.floor(Date.now() / 1000)): Authorizer {
  const verifyToken = accessTokenVerifier({ jwks: env.AUTH_JWKS, issuer: env.ISSUER, audience: env.API_AUDIENCE })
  const indexNames = env.RAG_INDEXES.map(index => index.name)

  return async (request, role) => {
    const authorization = request.headers.get('authorization')
    let token: string
    if (role === 'dpop') {
      const credentials = readDpopAuthorization(authorization)
      if (credentials === undefined) throw new ApiError(401, 'invalid_token', 'token_missing', challenge('dpop'))
      try {
        token = validateDpopCredentials(credentials)
      } catch {
        throw new ApiError(401, 'invalid_token', 'token_invalid', challenge('dpop', 'invalid_token'))
      }
    } else {
      const match = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization ?? '')
      if (!match) throw new ApiError(401, 'invalid_token', 'token_missing', challenge('mtls'))
      token = match[1]
    }

    let claims: AccessTokenClaims
    try {
      claims = await verifyToken(token, now())
    } catch (error) {
      if (error instanceof ApiError) throw new ApiError(error.status, error.code, error.reason, challenge(role, 'invalid_token'))
      throw error
    }

    // ホストごとに、受け付ける証明の方法は 1 つだけである。ほかの方法のトークンに切り替えて通ることはない。
    if (role === 'dpop') {
      if (claims.cnf.jkt === undefined) throw new ApiError(401, 'invalid_token', 'token_invalid', challenge('dpop', 'invalid_token'))
      await verifyDpop(request, env, token, claims, `${env.API_AUDIENCE}/rag`, now())
    } else {
      if (claims.cnf['x5t#S256'] === undefined) throw new ApiError(401, 'invalid_token', 'token_invalid', challenge('mtls', 'invalid_token'))
      verifyCertificate(request, claims)
    }

    const scopes = claims.scope.split(' ').filter(Boolean)
    const indexes = indexNames.filter(name => scopes.includes(INDEX_SCOPES[name] ?? `rag:${name}`))
    return {
      subject: claims.sub,
      clientId: claims.client_id,
      tenant: claims.org ?? 'default',
      tokenId: claims.jti,
      scopes,
      indexes,
      binding: role,
      expiresAt: claims.exp,
    }
  }
}
