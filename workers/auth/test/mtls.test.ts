import { beforeAll, describe, expect, it } from 'vitest'
import { VERIFIED_CERTIFICATE_HEADER, sha256HexToBase64Url } from '../src/client-certificate.ts'
import { registerClient } from '../src/oidc-provider/db/index.js'
import { API_AUDIENCE, applySchema, base64Url, call, database, decodeJwt } from './support.ts'

const HOSTS = { AUTH_HOST: 'auth.example.com', AUTH_MTLS_HOST: 'auth-mtls.example.com' }

// 認可サーバーは、登録された証明書（x5c）の SHA-256 と、Cloudflare が検証した証明書の SHA-256 を比べる。
// 証明書の中身は読まないので、テストでは証明書の代わりに乱数のバイト列を使う。
const certificate = crypto.getRandomValues(new Uint8Array(256))
let fingerprintHex = ''

function tlsOf(fingerprint: string, overrides: Record<string, string> = {}) {
  return { tlsClientAuth: { certPresented: '1', certVerified: 'SUCCESS', certRevoked: '0', certFingerprintSHA256: fingerprint, ...overrides } }
}

function tokenRequest(host: string, init: { cf?: unknown; headers?: Record<string, string> } = {}) {
  return call(`https://${host}/token`, {
    method: 'POST',
    headers: init.headers,
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'admin-server', scope: 'rag:query rag:docs', audience: API_AUDIENCE }),
    cf: init.cf,
  }, HOSTS)
}

beforeAll(async () => {
  await applySchema()
  fingerprintHex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', certificate))].map(byte => byte.toString(16).padStart(2, '0')).join('')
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
})

describe('mTLS（クライアント証明書）', () => {
  it('Cloudflare が検証した証明書に結び付いたトークンを発行する', async () => {
    const response = await tokenRequest(HOSTS.AUTH_MTLS_HOST, { cf: tlsOf(fingerprintHex) })
    expect(response.status).toBe(200)
    const token = await response.json() as Record<string, any>
    expect(token.token_type).toBe('Bearer')
    const { payload } = decodeJwt(token.access_token)
    expect(payload.cnf).toEqual({ 'x5t#S256': sha256HexToBase64Url(fingerprintHex) })
    expect(payload.cnf['x5t#S256']).toBe(base64Url(await crypto.subtle.digest('SHA-256', certificate)))
    expect(payload.aud).toContain(API_AUDIENCE)
    expect(payload.exp - payload.iat).toBe(300)
  })

  it('ディスカバリーで、証明書を求めるホストのエンドポイントを知らせる', async () => {
    const metadata = await (await call('https://auth.example.com/.well-known/openid-configuration', undefined, HOSTS)).json() as Record<string, any>
    expect(metadata.mtls_endpoint_aliases).toEqual({
      token_endpoint: 'https://auth-mtls.example.com/token',
      revocation_endpoint: 'https://auth-mtls.example.com/revoke',
      pushed_authorization_request_endpoint: 'https://auth-mtls.example.com/par',
      userinfo_endpoint: 'https://auth-mtls.example.com/userinfo',
    })
    expect(metadata.tls_client_certificate_bound_access_tokens).toBe(true)
  })

  it('登録していない証明書では発行しない', async () => {
    const response = await tokenRequest(HOSTS.AUTH_MTLS_HOST, { cf: tlsOf('ab'.repeat(32)) })
    expect(response.status).toBe(401)
    expect((await response.json() as { error: string }).error).toBe('invalid_client')
  })

  it.each([
    ['提示されていない', { certPresented: '0' }],
    ['検証に失敗した', { certVerified: 'FAILED:self signed certificate' }],
    ['失効している', { certRevoked: '1' }],
  ])('証明書が%sときは、OP に渡す前に断る', async (_name, overrides) => {
    const response = await tokenRequest(HOSTS.AUTH_MTLS_HOST, { cf: tlsOf(fingerprintHex, overrides) })
    expect(response.status).toBe(401)
  })

  it('証明書を求めないホストでは、証明書の情報を信用しない', async () => {
    const response = await tokenRequest(HOSTS.AUTH_HOST, { cf: tlsOf(fingerprintHex) })
    expect(response.status).toBe(401)
  })

  it('外から届いた内部用のヘッダーと Client-Cert ヘッダーを信用しない', async () => {
    const headers = { [VERIFIED_CERTIFICATE_HEADER]: fingerprintHex, 'Client-Cert': `:${btoa(String.fromCharCode(...certificate))}:` }
    expect((await tokenRequest(HOSTS.AUTH_HOST, { headers })).status).toBe(401)
    expect((await tokenRequest(HOSTS.AUTH_MTLS_HOST, { headers })).status).toBe(401)
  })

  it('証明書を求めるホストは、決めたパスとメソッドだけを受け付ける', async () => {
    expect((await call('https://auth-mtls.example.com/authorize', { cf: tlsOf(fingerprintHex) }, HOSTS)).status).toBe(404)
    expect((await call('https://auth-mtls.example.com/token', { cf: tlsOf(fingerprintHex) }, HOSTS)).status).toBe(404)
    expect((await call('https://auth-mtls.example.com/userinfo', { method: 'DELETE', cf: tlsOf(fingerprintHex) }, HOSTS)).status).toBe(404)
  })
})
