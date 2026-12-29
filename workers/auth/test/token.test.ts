import { beforeAll, describe, expect, it } from 'vitest'
import { RAG_SCOPES } from '../../shared/contracts.ts'
import { registerClient } from '../src/oidc-provider/db/index.js'
import { API_AUDIENCE, ISSUER, applySchema, basicAuth, call, database, decodeJwt, dpopProof, newDpopKey } from './support.ts'

const TOKEN_URL = `${ISSUER}/token`

beforeAll(async () => {
  await applySchema()
  await registerClient(database, {
    clientId: 'batch-server',
    clientSecret: 'batch-server-secret',
    redirectUris: [],
    grantTypes: ['client_credentials'],
    tokenEndpointAuthMethods: ['client_secret_basic'],
    scope: ['rag:query', 'rag:docs'],
  })
})

function clientCredentials(extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({ grant_type: 'client_credentials', scope: 'rag:query rag:docs', audience: API_AUDIENCE, ...extra })
}

describe('公開している設定', () => {
  it('ディスカバリーが、このシステムの設定を返す', async () => {
    const response = await call('/.well-known/openid-configuration')
    expect(response.status).toBe(200)
    const metadata = await response.json() as Record<string, any>
    expect(metadata.issuer).toBe(ISSUER)
    expect(metadata.token_endpoint).toBe(TOKEN_URL)
    expect(metadata.dpop_signing_alg_values_supported).toEqual(['ES256'])
    // 種類のスコープを contracts.ts に足したら、認可サーバーのコードも生成し直す（package.json の generate）。
    expect(metadata.scopes_supported).toEqual(expect.arrayContaining([...RAG_SCOPES]))
    expect(metadata.code_challenge_methods_supported).toEqual(['S256'])
    expect(metadata.grant_types_supported).toEqual(expect.arrayContaining(['authorization_code', 'refresh_token', 'client_credentials']))
    expect(metadata.response_types_supported).toEqual(['code'])
    expect(metadata.introspection_endpoint).toBeUndefined()
  })

  it('JWKS は ES256 と RS256 の公開鍵だけを返す', async () => {
    const response = await call('/.well-known/jwks.json')
    const { keys } = await response.json() as { keys: Record<string, unknown>[] }
    expect(keys.map(key => key.alg).sort()).toEqual(['ES256', 'RS256'])
    for (const key of keys) {
      expect(key.kid).toBeTruthy()
      for (const member of ['d', 'p', 'q', 'dp', 'dq', 'qi']) expect(key).not.toHaveProperty(member)
    }
  })

  it('応答に、リクエスト ID と保護用のヘッダーを付ける', async () => {
    const response = await call('/.well-known/jwks.json')
    expect(response.headers.get('X-Request-ID')).toMatch(/^req_[0-9a-f]{32}$/)
    expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=86400')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  it('決めたホスト名のほかでは応答しない', async () => {
    const hosts = { AUTH_HOST: 'auth.example.com', AUTH_MTLS_HOST: 'auth-mtls.example.com' }
    expect((await call('https://auth.example.com/.well-known/jwks.json', undefined, hosts)).status).toBe(200)
    expect((await call('https://other.example.com/.well-known/jwks.json', undefined, hosts)).status).toBe(404)
    // クライアント証明書を求めるホストは、トークンの発行と失効だけを受け付ける。
    expect((await call('https://auth-mtls.example.com/.well-known/jwks.json', undefined, hosts)).status).toBe(404)
  })
})

describe('Client Credentials と DPoP', () => {
  it('DPoP の鍵に結び付いた、5 分のアクセストークンを発行する', async () => {
    const key = await newDpopKey()
    const response = await call('/token', {
      method: 'POST',
      headers: { Authorization: basicAuth('batch-server', 'batch-server-secret'), DPoP: await dpopProof(key, { htm: 'POST', htu: TOKEN_URL }) },
      body: clientCredentials(),
    })
    expect(response.status).toBe(200)
    const token = await response.json() as Record<string, any>
    expect(token.token_type).toBe('DPoP')
    expect(token.expires_in).toBe(300)
    expect(token.refresh_token).toBeUndefined()
    const { header, payload } = decodeJwt(token.access_token)
    expect(header.typ).toBe('at+jwt')
    expect(header.alg).toBe('ES256')
    expect(payload.iss).toBe(ISSUER)
    expect(payload.aud).toContain(API_AUDIENCE)
    expect(payload.client_id).toBe('batch-server')
    expect(payload.scope.split(' ').sort()).toEqual(['rag:docs', 'rag:query'])
    expect(payload.cnf).toEqual({ jkt: key.thumbprint })
    expect(payload.exp - payload.iat).toBe(300)
    expect(payload.jti).toBeTruthy()
  })

  it('送信者に結び付かないトークンは発行しない', async () => {
    const response = await call('/token', {
      method: 'POST',
      headers: { Authorization: basicAuth('batch-server', 'batch-server-secret') },
      body: clientCredentials(),
    })
    expect(response.status).toBe(400)
    expect((await response.json() as { access_token?: string }).access_token).toBeUndefined()
  })

  it('同じ DPoP proof は 2 回使えない', async () => {
    const key = await newDpopKey()
    const proof = await dpopProof(key, { htm: 'POST', htu: TOKEN_URL })
    const send = () => call('/token', { method: 'POST', headers: { Authorization: basicAuth('batch-server', 'batch-server-secret'), DPoP: proof }, body: clientCredentials() })
    expect((await send()).status).toBe(200)
    const replayed = await send()
    expect(replayed.status).toBe(400)
    expect((await replayed.json() as { error: string }).error).toBe('invalid_dpop_proof')
  })

  it('API のほかを指す audience は拒否する', async () => {
    const key = await newDpopKey()
    const response = await call('/token', {
      method: 'POST',
      headers: { Authorization: basicAuth('batch-server', 'batch-server-secret'), DPoP: await dpopProof(key, { htm: 'POST', htu: TOKEN_URL }) },
      body: clientCredentials({ audience: 'https://other.example.com' }),
    })
    expect(response.status).toBe(400)
    expect((await response.json() as { error: string }).error).toBe('invalid_target')
  })

  it('登録していないスコープは発行しない', async () => {
    const key = await newDpopKey()
    const response = await call('/token', {
      method: 'POST',
      headers: { Authorization: basicAuth('batch-server', 'batch-server-secret'), DPoP: await dpopProof(key, { htm: 'POST', htu: TOKEN_URL }) },
      body: clientCredentials({ scope: 'rag:query rag:source' }),
    })
    expect(response.status).toBe(400)
  })

  it('クライアントの秘密が違えば拒否する', async () => {
    const key = await newDpopKey()
    const response = await call('/token', {
      method: 'POST',
      headers: { Authorization: basicAuth('batch-server', 'wrong'), DPoP: await dpopProof(key, { htm: 'POST', htu: TOKEN_URL }) },
      body: clientCredentials(),
    })
    expect(response.status).toBe(401)
    expect((await response.json() as { error: string }).error).toBe('invalid_client')
  })
})
