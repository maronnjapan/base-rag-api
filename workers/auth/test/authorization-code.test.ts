import { beforeAll, describe, expect, it } from 'vitest'
import { registerClient, registerUser } from '../src/oidc-provider/db/index.js'
import { API_AUDIENCE, CookieJar, ISSUER, applySchema, base64Url, call, database, decodeJwt, dpopProof, hiddenFields, newDpopKey, type DpopKey } from './support.ts'

const TOKEN_URL = `${ISSUER}/token`
const REDIRECT_URI = 'https://app.example.com/callback'

beforeAll(async () => {
  await applySchema()
  await registerClient(database, {
    clientId: 'web-app',
    clientType: 'public',
    redirectUris: [REDIRECT_URI],
    grantTypes: ['authorization_code', 'refresh_token'],
    tokenEndpointAuthMethods: ['none'],
    scope: ['openid', 'offline_access', 'rag:query', 'rag:docs'],
    dpopBoundAccessTokens: true,
  })
  await registerUser(database, { sub: 'alice', email: 'alice@example.com', email_verified: true, password: 'correct horse battery staple' })
})

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)))
  return { verifier, challenge: base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))) }
}

/** ブラウザーの操作（認可リクエスト、ログイン、同意）を行い、リダイレクト先に付いた認可コードを返す。 */
async function authorize(key: DpopKey, challenge: string, password = 'correct horse battery staple', extra: Record<string, string> = {}): Promise<{ code?: string; error?: string; loginStatus: number }> {
  const jar = new CookieJar()
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: 'web-app',
    redirect_uri: REDIRECT_URI,
    scope: 'openid offline_access rag:query rag:docs',
    state: 'state-1',
    nonce: 'nonce-1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    dpop_jkt: key.thumbprint,
    audience: API_AUDIENCE,
    ...extra,
  })
  const started = await call(`/authorize?${query}`)
  jar.store(started)
  if (started.status !== 302) return { error: `authorize ${started.status}: ${await started.text()}`, loginStatus: 0 }
  const location = started.headers.get('Location')!
  if (location.startsWith(REDIRECT_URI)) return { error: new URL(location).searchParams.get('error') ?? 'redirected', loginStatus: 0 }

  const loginPage = await call(location, { headers: { Cookie: jar.header() } })
  jar.store(loginPage)
  const loginForm = hiddenFields(await loginPage.text())
  const loggedIn = await call(location, {
    method: 'POST',
    headers: { Cookie: jar.header(), Origin: ISSUER },
    body: new URLSearchParams({ ...loginForm, username: 'alice', password }),
  })
  jar.store(loggedIn)
  if (loggedIn.status !== 302) return { loginStatus: loggedIn.status }

  const consentLocation = loggedIn.headers.get('Location')!
  const consentPage = await call(consentLocation, { headers: { Cookie: jar.header() } })
  jar.store(consentPage)
  const consentForm = hiddenFields(await consentPage.text())
  const decided = await call(consentLocation, {
    method: 'POST',
    headers: { Cookie: jar.header(), Origin: ISSUER },
    body: new URLSearchParams({ ...consentForm, action: 'approve' }),
  })
  const redirected = new URL(decided.headers.get('Location')!)
  expect(`${redirected.origin}${redirected.pathname}`).toBe(REDIRECT_URI)
  expect(redirected.searchParams.get('state')).toBe('state-1')
  return { code: redirected.searchParams.get('code') ?? undefined, error: redirected.searchParams.get('error') ?? undefined, loginStatus: 302 }
}

async function exchange(key: DpopKey, body: Record<string, string>): Promise<Response> {
  return call('/token', {
    method: 'POST',
    headers: { DPoP: await dpopProof(key, { htm: 'POST', htu: TOKEN_URL }) },
    body: new URLSearchParams({ client_id: 'web-app', ...body }),
  })
}

describe('認可コードフロー（PKCE と DPoP）', () => {
  it('ログインと同意のあと、DPoP の鍵に結び付いたトークンを発行する', async () => {
    const key = await newDpopKey()
    const { verifier, challenge } = await pkce()
    const { code } = await authorize(key, challenge)
    expect(code).toBeTruthy()

    const response = await exchange(key, { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier })
    expect(response.status).toBe(200)
    const token = await response.json() as Record<string, any>
    expect(token.token_type).toBe('DPoP')
    expect(token.expires_in).toBe(300)
    expect(token.refresh_token).toBeTruthy()
    expect(token.id_token).toBeTruthy()
    const { header, payload } = decodeJwt(token.access_token)
    expect(header.typ).toBe('at+jwt')
    expect(payload.sub).toBe('alice')
    expect(payload.client_id).toBe('web-app')
    expect(payload.aud).toContain(API_AUDIENCE)
    expect(payload.cnf).toEqual({ jkt: key.thumbprint })
    expect(payload.scope.split(' ')).toEqual(expect.arrayContaining(['rag:query', 'rag:docs']))
    expect(decodeJwt(token.id_token).payload.nonce).toBe('nonce-1')

    // 認可コードは 1 回しか使えない。
    const reused = await exchange(key, { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier })
    expect(reused.status).toBe(400)
    expect((await reused.json() as { error: string }).error).toBe('invalid_grant')
  })

  it('認可リクエストと違う DPoP の鍵では、認可コードを交換できない', async () => {
    const key = await newDpopKey()
    const { verifier, challenge } = await pkce()
    const { code } = await authorize(key, challenge)
    const response = await exchange(await newDpopKey(), { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier })
    expect(response.status).toBe(400)
  })

  it('PKCE の検証値が違えば、認可コードを交換できない', async () => {
    const key = await newDpopKey()
    const { challenge } = await pkce()
    const { code } = await authorize(key, challenge)
    const response = await exchange(key, { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: (await pkce()).verifier })
    expect(response.status).toBe(400)
    expect((await response.json() as { error: string }).error).toBe('invalid_grant')
  })

  it('PKCE のない認可リクエストは受け付けない', async () => {
    const key = await newDpopKey()
    const result = await authorize(key, '', undefined, { code_challenge: '', code_challenge_method: '' })
    expect(result.code).toBeUndefined()
    expect(result.error).toBeTruthy()
  })

  it('リフレッシュトークンは使うたびに替わり、使用済みの値を出すと系列ごと失効する', async () => {
    const key = await newDpopKey()
    const { verifier, challenge } = await pkce()
    const { code } = await authorize(key, challenge)
    const first = await (await exchange(key, { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT_URI, code_verifier: verifier })).json() as Record<string, any>

    const refreshed = await exchange(key, { grant_type: 'refresh_token', refresh_token: first.refresh_token })
    expect(refreshed.status).toBe(200)
    const second = await refreshed.json() as Record<string, any>
    expect(second.refresh_token).toBeTruthy()
    expect(second.refresh_token).not.toBe(first.refresh_token)
    expect(decodeJwt(second.access_token).payload.cnf).toEqual({ jkt: key.thumbprint })

    // 別の鍵では更新できない。
    const otherKey = await exchange(await newDpopKey(), { grant_type: 'refresh_token', refresh_token: second.refresh_token })
    expect(otherKey.status).toBe(400)

    // 使用済みのリフレッシュトークンを出すと、新しいほうも使えなくなる。
    const replayed = await exchange(key, { grant_type: 'refresh_token', refresh_token: first.refresh_token })
    expect(replayed.status).toBe(400)
    const afterReplay = await exchange(key, { grant_type: 'refresh_token', refresh_token: second.refresh_token })
    expect(afterReplay.status).toBe(400)
  })

  it('パスワードが違えば、認可コードを発行しない', async () => {
    const key = await newDpopKey()
    const { challenge } = await pkce()
    const result = await authorize(key, challenge, 'wrong password')
    expect(result.code).toBeUndefined()
    expect(result.loginStatus).not.toBe(302)
  })
})
