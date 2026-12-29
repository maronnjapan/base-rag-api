import { beforeAll, describe, expect, it } from 'vitest'
import { AUDIENCE, API_HOST, MTLS_HOST, call as callApi, harness, verifiedTls, type Signer } from '../../api/test/support.ts'
import { sha256HexToBase64Url } from '../src/client-certificate.ts'
import { registerClient, registerUser } from '../src/oidc-provider/db/index.js'
import { CookieJar, applySchema, base64Url, call, database, decodeJwt, hiddenFields } from './support.ts'

// クライアント証明書は、Client Credentials のほかの認可の方式でも使える。
// このファイルは、利用者がログインする認可コードフローのトークンを、証明書に結び付けられることを確かめる。

// 本番と同じように、issuer を証明書を求めないホストにする。発行するトークンの宛先は、API のテスト用の値にそろえる。
const ORIGIN = 'https://auth.example.com'
const HOSTS = { ISSUER: ORIGIN, API_AUDIENCE: AUDIENCE, AUTH_HOST: 'auth.example.com', AUTH_MTLS_HOST: 'auth-mtls.example.com' }
const MTLS_ORIGIN = `https://${HOSTS.AUTH_MTLS_HOST}`
const REDIRECT_URI = 'https://bff.example.com/callback'
const PASSWORD = 'correct horse battery staple'
const SCOPE = 'openid offline_access rag:query rag:docs'

interface Certificate {
  bytes: Uint8Array
  fingerprintHex: string
}

// 認可サーバーは証明書の中身を読まず、SHA-256 だけを比べる。テストでは証明書の代わりに乱数のバイト列を使う。
async function newCertificate(): Promise<Certificate> {
  const bytes = crypto.getRandomValues(new Uint8Array(256))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return { bytes, fingerprintHex: [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('') }
}

function tlsOf(certificate: Certificate) {
  return { tlsClientAuth: { certPresented: '1', certVerified: 'SUCCESS', certRevoked: '0', certFingerprintSHA256: certificate.fingerprintHex } }
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)))
  return { verifier, challenge: base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))) }
}

/** ブラウザーの操作（認可リクエスト、ログイン、同意）を、証明書を求めないホストで行い、認可コードを返す。 */
async function authorize(query: Record<string, string>): Promise<string | undefined> {
  const jar = new CookieJar()
  const started = await call(`${ORIGIN}/authorize?${new URLSearchParams(query)}`, undefined, HOSTS)
  jar.store(started)
  expect(started.status).toBe(302)
  const location = new URL(started.headers.get('Location')!, ORIGIN).href

  const loginPage = await call(location, { headers: { Cookie: jar.header() } }, HOSTS)
  jar.store(loginPage)
  const loggedIn = await call(location, {
    method: 'POST',
    headers: { Cookie: jar.header(), Origin: ORIGIN },
    body: new URLSearchParams({ ...hiddenFields(await loginPage.text()), username: 'bob', password: PASSWORD }),
  }, HOSTS)
  jar.store(loggedIn)
  expect(loggedIn.status).toBe(302)

  const consentLocation = new URL(loggedIn.headers.get('Location')!, ORIGIN).href
  const consentPage = await call(consentLocation, { headers: { Cookie: jar.header() } }, HOSTS)
  jar.store(consentPage)
  const decided = await call(consentLocation, {
    method: 'POST',
    headers: { Cookie: jar.header(), Origin: ORIGIN },
    body: new URLSearchParams({ ...hiddenFields(await consentPage.text()), action: 'approve' }),
  }, HOSTS)
  return new URL(decided.headers.get('Location')!).searchParams.get('code') ?? undefined
}

function authorizationQuery(clientId: string, challenge: string): Record<string, string> {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
    state: 'state-1',
    nonce: 'nonce-1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    audience: AUDIENCE,
  }
}

/** 証明書を求めるホストのトークンエンドポイントを呼ぶ。`certificate` を渡さなければ、証明書を求めないホストを呼ぶ。 */
function token(clientId: string, body: Record<string, string>, certificate?: Certificate): Promise<Response> {
  const origin = certificate ? MTLS_ORIGIN : ORIGIN
  return call(`${origin}/token`, {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, ...body }),
    cf: certificate ? tlsOf(certificate) : undefined,
  }, HOSTS)
}

let registered: Certificate

beforeAll(async () => {
  await applySchema()
  registered = await newCertificate()
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey)
  // 利用者をログインさせるサーバー側のアプリ。登録した証明書でクライアントを認証し、トークンも同じ証明書に結び付ける。
  await registerClient(database, {
    clientId: 'bff-app',
    redirectUris: [REDIRECT_URI],
    grantTypes: ['authorization_code', 'refresh_token'],
    tokenEndpointAuthMethods: ['self_signed_tls_client_auth'],
    tlsClientCertificateBoundAccessTokens: true,
    scope: SCOPE.split(' '),
    keys: { self_signed_tls_client_auth: { keys: [{ kty: kty!, use: 'sig', alg: 'ES256', crv, x, y, x5c: [btoa(String.fromCharCode(...registered.bytes))] }] } },
  })
  // シークレットも登録した証明書も持たない公開クライアント。トークンは、発行のときに提示した証明書に結び付く。
  await registerClient(database, {
    clientId: 'device-app',
    clientType: 'public',
    redirectUris: [REDIRECT_URI],
    grantTypes: ['authorization_code', 'refresh_token'],
    tokenEndpointAuthMethods: ['none'],
    tlsClientCertificateBoundAccessTokens: true,
    scope: SCOPE.split(' '),
  })
  await registerUser(database, { sub: 'bob', email: 'bob@example.com', email_verified: true, password: PASSWORD })
})

describe('認可コードフローと mTLS（クライアント証明書）', () => {
  it('証明書で認証するクライアントに、利用者のトークンを証明書に結び付けて発行する', async () => {
    const { verifier, challenge } = await pkce()
    const code = await authorize(authorizationQuery('bff-app', challenge))
    expect(code).toBeTruthy()

    const response = await token('bff-app', { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier }, registered)
    expect(response.status).toBe(200)
    const issued = await response.json() as Record<string, any>
    expect(issued.token_type).toBe('Bearer')
    expect(issued.refresh_token).toBeTruthy()
    const { payload } = decodeJwt(issued.access_token)
    expect(payload.sub).toBe('bob')
    expect(payload.client_id).toBe('bff-app')
    expect(payload.aud).toContain(AUDIENCE)
    expect(payload.cnf).toEqual({ 'x5t#S256': sha256HexToBase64Url(registered.fingerprintHex) })
    expect(payload.scope.split(' ')).toEqual(expect.arrayContaining(['rag:query', 'rag:docs']))

    // リフレッシュトークンで発行し直したトークンも、同じ証明書に結び付く。
    const refreshed = await token('bff-app', { grant_type: 'refresh_token', refresh_token: issued.refresh_token }, registered)
    expect(refreshed.status).toBe(200)
    const next = await refreshed.json() as Record<string, any>
    expect(decodeJwt(next.access_token).payload.cnf).toEqual({ 'x5t#S256': sha256HexToBase64Url(registered.fingerprintHex) })

    // 登録していない証明書では、リフレッシュトークンを使えない。
    const stolen = await token('bff-app', { grant_type: 'refresh_token', refresh_token: next.refresh_token }, await newCertificate())
    expect(stolen.status).toBe(401)
    expect((await stolen.json() as { error: string }).error).toBe('invalid_client')
  })

  it('証明書を出さなければ、認可コードをトークンに交換できない', async () => {
    const { verifier, challenge } = await pkce()
    const code = await authorize(authorizationQuery('bff-app', challenge))
    const response = await token('bff-app', { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier })
    expect(response.status).toBe(401)
    expect((await response.json() as { error: string }).error).toBe('invalid_client')
  })

  it('証明書を求めるホストで、認可リクエストを事前に登録できる（PAR）', async () => {
    const { verifier, challenge } = await pkce()
    const { client_id: _clientId, ...parameters } = authorizationQuery('bff-app', challenge)
    const pushed = await call(`${MTLS_ORIGIN}/par`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: 'bff-app', ...parameters }),
      cf: tlsOf(registered),
    }, HOSTS)
    expect(pushed.status).toBe(201)
    const { request_uri: requestUri } = await pushed.json() as { request_uri: string }

    const code = await authorize({ client_id: 'bff-app', request_uri: requestUri })
    expect(code).toBeTruthy()
    const response = await token('bff-app', { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier }, registered)
    expect(response.status).toBe(200)

    // 証明書を求めないホストの PAR は、証明書で認証するクライアントを認証できない。
    const withoutCertificate = await call(`${ORIGIN}/par`, { method: 'POST', body: new URLSearchParams({ client_id: 'bff-app', ...parameters }) }, HOSTS)
    expect(withoutCertificate.status).toBe(401)
  })

  it('証明書に結び付いたトークンは、UserInfo でも同じ証明書と一緒にだけ使える', async () => {
    const { verifier, challenge } = await pkce()
    const code = await authorize(authorizationQuery('bff-app', challenge))
    const issued = await (await token('bff-app', { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier }, registered)).json() as Record<string, any>
    const headers = { Authorization: `Bearer ${issued.access_token}` }

    const accepted = await call(`${MTLS_ORIGIN}/userinfo`, { headers, cf: tlsOf(registered) }, HOSTS)
    expect(accepted.status).toBe(200)
    expect((await accepted.json() as { sub: string }).sub).toBe('bob')

    expect((await call(`${MTLS_ORIGIN}/userinfo`, { headers, cf: tlsOf(await newCertificate()) }, HOSTS)).status).toBe(401)
    expect((await call(`${ORIGIN}/userinfo`, { headers }, HOSTS)).status).toBe(401)
  })

  it('利用者のトークンで、証明書を求める API のホストに質問できる', async () => {
    const { verifier, challenge } = await pkce()
    const code = await authorize(authorizationQuery('bff-app', challenge))
    const issued = await (await token('bff-app', { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier }, registered)).json() as Record<string, any>
    const jwks = await (await call(`${ORIGIN}/.well-known/jwks.json`, undefined, HOSTS)).text()
    const api = () => harness({ jwks } as Signer, { ISSUER: ORIGIN, AUTH_JWKS: jwks })
    const headers = { Authorization: `Bearer ${issued.access_token}` }

    const { env, quota, audits } = api()
    const accepted = await callApi(env, { host: MTLS_HOST, headers, tls: verifiedTls(registered.fingerprintHex) })
    expect(accepted.status).toBe(200)
    expect(quota.calls.map(entry => entry.method)).toEqual(expect.arrayContaining(['reserve', 'start', 'settle']))
    expect(audits.at(-1)).toMatchObject({ event: 'api.finished', outcome: 'completed', client_id: 'bff-app', binding: 'mtls' })

    // ほかの証明書の接続と、証明書を求めないホストでは、同じトークンを使えない。
    expect((await callApi(api().env, { host: MTLS_HOST, headers, tls: verifiedTls('cd'.repeat(32)) })).status).toBe(401)
    expect((await callApi(api().env, { host: API_HOST, headers })).status).toBe(401)
  })

  it('公開クライアントのトークンは、発行のときに提示した証明書に結び付く', async () => {
    const certificate = await newCertificate()
    const { verifier, challenge } = await pkce()
    const code = await authorize(authorizationQuery('device-app', challenge))
    const response = await token('device-app', { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier }, certificate)
    expect(response.status).toBe(200)
    const issued = await response.json() as Record<string, any>
    expect(issued.token_type).toBe('Bearer')
    expect(decodeJwt(issued.access_token).payload.cnf).toEqual({ 'x5t#S256': sha256HexToBase64Url(certificate.fingerprintHex) })

    // 公開クライアントのリフレッシュトークンは、発行のときの証明書と一緒にだけ使える（RFC 8705 §4）。
    const other = await token('device-app', { grant_type: 'refresh_token', refresh_token: issued.refresh_token }, await newCertificate())
    expect(other.status).toBe(400)
    expect((await other.json() as { error: string }).error).toBe('invalid_grant')
  })

  it('証明書を求めるホストは、ブラウザーが開くエンドポイントに応答しない', async () => {
    for (const path of ['/authorize', '/login', '/consent', '/.well-known/openid-configuration']) {
      expect((await call(`${MTLS_ORIGIN}${path}`, { cf: tlsOf(registered) }, HOSTS)).status).toBe(404)
    }
    expect((await call(`${MTLS_ORIGIN}/par`, { cf: tlsOf(registered) }, HOSTS)).status).toBe(404)
  })
})
