import { beforeAll, describe, expect, it } from 'vitest'
import { AUDIENCE, API_HOST, MTLS_HOST, call as callApi, dpopProof as apiProof, harness, newDpopKey, verifiedTls, type Signer } from '../../api/test/support.ts'
import { registerClient } from '../src/oidc-provider/db/index.js'
import { ISSUER, applySchema, basicAuth, call, database, decodeJwt, dpopProof as tokenProof } from './support.ts'

/**
 * Auth Worker が発行したアクセストークンを、API Worker がそのまま受け付けるかを確かめる。
 *
 * 2 つの Worker は別々に作られていて、トークンの形式だけでつながる。
 * 片方だけを変えたときに気づけるように、実物のトークンを API の処理に渡す。
 */

// 認可サーバーは、API を指すトークンだけを発行する。API のテスト用の値にそろえる。
const AUTH = { API_AUDIENCE: AUDIENCE }
// クライアント証明書を求めるホストは、ホスト名を決めたときだけ使える。
const MTLS = { ...AUTH, AUTH_HOST: 'auth.example.com', AUTH_MTLS_HOST: 'auth-mtls.example.com' }
const TOKEN_URL = `${ISSUER}/token`

const certificate = crypto.getRandomValues(new Uint8Array(256))
let fingerprintHex = ''
let jwks = ''

/** 認可サーバーが配っている公開鍵で検証する API を用意する。 */
function api() {
  return harness({ jwks } as Signer, { ISSUER, AUTH_JWKS: jwks })
}

function clientCredentials(extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({ grant_type: 'client_credentials', scope: 'rag:query rag:docs', audience: AUDIENCE, ...extra })
}

async function dpopToken(key: Awaited<ReturnType<typeof newDpopKey>>, body = clientCredentials()): Promise<string> {
  const response = await call(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: basicAuth('batch-server', 'batch-server-secret'), DPoP: await tokenProof({ privateKey: key.privateKey, publicJwk: key.publicJwk, thumbprint: key.jkt }, { htm: 'POST', htu: TOKEN_URL }) },
    body,
  }, AUTH)
  expect(response.status).toBe(200)
  return (await response.json() as { access_token: string }).access_token
}

async function mtlsToken(): Promise<string> {
  const response = await call(`https://${MTLS.AUTH_MTLS_HOST}/token`, {
    method: 'POST',
    body: clientCredentials({ client_id: 'admin-server' }),
    cf: { tlsClientAuth: verifiedTls(fingerprintHex) },
  }, MTLS)
  expect(response.status).toBe(200)
  return (await response.json() as { access_token: string }).access_token
}

beforeAll(async () => {
  await applySchema()
  fingerprintHex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', certificate))].map(byte => byte.toString(16).padStart(2, '0')).join('')
  await registerClient(database, {
    clientId: 'batch-server',
    clientSecret: 'batch-server-secret',
    redirectUris: [],
    grantTypes: ['client_credentials'],
    tokenEndpointAuthMethods: ['client_secret_basic'],
    scope: ['rag:query', 'rag:docs'],
  })
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey)
  await registerClient(database, {
    clientId: 'admin-server',
    redirectUris: [],
    grantTypes: ['client_credentials'],
    tokenEndpointAuthMethods: ['self_signed_tls_client_auth'],
    tlsClientCertificateBoundAccessTokens: true,
    scope: ['rag:query', 'rag:docs'],
    keys: { self_signed_tls_client_auth: { keys: [{ kty: kty!, use: 'sig', alg: 'ES256', crv, x, y, x5c: [btoa(String.fromCharCode(...certificate))] }] } },
  })
  // API には、認可サーバーが公開している鍵をそのまま配る。
  jwks = await (await call('/.well-known/jwks.json', undefined, AUTH)).text()
})

describe('Auth が発行したトークンで API を呼ぶ', () => {
  it('DPoP の鍵に結び付いたトークンで、回答を受け取れる', async () => {
    const key = await newDpopKey()
    const token = await dpopToken(key)
    const { env, quota, audits } = api()
    const response = await callApi(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await apiProof(key, token) } })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ answer: expect.any(String), indexes: ['docs'] })
    // 許可された種類（rag:docs）だけを検索し、台帳で精算まで終えている。
    expect(quota.calls.map(entry => entry.method)).toEqual(expect.arrayContaining(['reserve', 'start', 'settle']))
    expect(audits.at(-1)).toMatchObject({ event: 'api.finished', outcome: 'completed', client_id: 'batch-server', binding: 'dpop' })
  })

  it('ほかの鍵で作った proof では、同じトークンを使えない', async () => {
    const key = await newDpopKey()
    const token = await dpopToken(key)
    const { env } = api()
    const response = await callApi(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await apiProof(await newDpopKey(), token) } })
    expect(response.status).toBe(401)
  })

  it('クライアント証明書に結び付いたトークンは、同じ証明書の接続でだけ使える', async () => {
    const token = await mtlsToken()
    expect(decodeJwt(token).payload.cnf).toHaveProperty('x5t#S256')
    const { env, audits } = api()
    const accepted = await callApi(env, { host: MTLS_HOST, headers: { Authorization: `Bearer ${token}` }, tls: verifiedTls(fingerprintHex) })
    expect(accepted.status).toBe(200)
    expect(audits.at(-1)).toMatchObject({ event: 'api.finished', outcome: 'completed', client_id: 'admin-server', binding: 'mtls' })

    const other = await callApi(api().env, { host: MTLS_HOST, headers: { Authorization: `Bearer ${token}` }, tls: verifiedTls('cd'.repeat(32)) })
    expect(other.status).toBe(401)
    // 証明書を求めないホストでは、証明書に結び付いたトークンを受け付けない。
    const plain = await callApi(api().env, { host: API_HOST, headers: { Authorization: `Bearer ${token}` } })
    expect(plain.status).toBe(401)
  })

  it('audience を指定せずに発行されたトークンは、API では使えない', async () => {
    const key = await newDpopKey()
    const body = clientCredentials()
    body.delete('audience')
    const token = await dpopToken(key, body)
    expect(decodeJwt(token).payload.aud ?? []).not.toContain(AUDIENCE)
    const response = await callApi(api().env, { headers: { Authorization: `DPoP ${token}`, DPoP: await apiProof(key, token) } })
    expect(response.status).toBe(401)
  })

  it('ほかの認可サーバーの鍵を配られた API は、トークンを受け付けない', async () => {
    const key = await newDpopKey()
    const token = await dpopToken(key)
    const { env } = harness({ jwks } as Signer, { ISSUER, AUTH_JWKS: JSON.stringify({ keys: [] }) })
    const response = await callApi(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await apiProof(key, token) } })
    expect(response.status).toBe(401)
  })
})
