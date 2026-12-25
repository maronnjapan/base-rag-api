import { beforeAll, describe, expect, it } from 'vitest'
import type { AuditEvent } from '../../shared/contracts.ts'
import type { AuthEnv } from '../src/env.ts'
import { accountKeyOf } from '../src/login-protection.ts'
import { registerClient, registerUser } from '../src/oidc-provider/db/index.js'
import { CookieJar, ISSUER, applySchema, call, database, hiddenFields } from './support.ts'

const PASSWORD = 'correct horse battery staple'

beforeAll(async () => {
  await applySchema()
  await registerClient(database, {
    clientId: 'web-app',
    clientType: 'public',
    redirectUris: ['https://app.example.com/callback'],
    grantTypes: ['authorization_code'],
    tokenEndpointAuthMethods: ['none'],
    scope: ['openid', 'rag:query'],
  })
  await registerUser(database, { sub: 'alice', password: PASSWORD })
})

/** ログインの保護を有効にした環境と、その呼び出しの記録を作る。 */
function protectedEnv(options: { rateLimited?: boolean; locked?: boolean; turnstile?: Record<string, unknown> } = {}) {
  const guardCalls: string[] = []
  const events: AuditEvent[] = []
  const guard = {
    check: async () => { guardCalls.push('check'); return { allowed: !options.locked, retryAfterSeconds: options.locked ? 60 : 0 } },
    recordFailure: async () => { guardCalls.push('recordFailure'); return { failures: 1, retryAfterSeconds: 0 } },
    recordSuccess: async () => { guardCalls.push('recordSuccess') },
  }
  const overrides = {
    LOGIN_PROTECTION: 'enforce',
    TURNSTILE_SITE_KEY: 'site-key',
    TURNSTILE_SECRET: 'turnstile-secret',
    LOGIN_RATE: { limit: async () => ({ success: !options.rateLimited }) },
    LOGIN_GUARD: { idFromName: (name: string) => name, get: () => guard },
    AUDIT_QUEUE: { send: async (event: AuditEvent) => { events.push(event) } },
  } as unknown as Partial<AuthEnv>
  const siteverify: { body?: URLSearchParams } = {}
  const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    siteverify.body = init?.body as URLSearchParams
    return Response.json(options.turnstile ?? { success: true, hostname: new URL(ISSUER).hostname, action: 'login' })
  }) as typeof fetch
  return { overrides, dependencies: { fetch: fetcher }, guardCalls, events, siteverify }
}

async function submitLogin(context: ReturnType<typeof protectedEnv>, password = PASSWORD, turnstileToken = 'token-from-widget') {
  const jar = new CookieJar()
  const query = new URLSearchParams({
    response_type: 'code', client_id: 'web-app', redirect_uri: 'https://app.example.com/callback', scope: 'openid rag:query', state: 's',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256',
  })
  const started = await call(`/authorize?${query}`, undefined, context.overrides, context.dependencies)
  jar.store(started)
  const location = started.headers.get('Location')!
  const page = await call(location, { headers: { Cookie: jar.header() } }, context.overrides, context.dependencies)
  jar.store(page)
  const html = await page.text()
  const response = await call(location, {
    method: 'POST',
    headers: { Cookie: jar.header(), Origin: ISSUER, 'CF-Connecting-IP': '203.0.113.7' },
    body: new URLSearchParams({ ...hiddenFields(html), username: 'alice', password, 'cf-turnstile-response': turnstileToken }),
  }, context.overrides, context.dependencies)
  return { page, html, response }
}

describe('ログインの保護', () => {
  it('ログイン画面に Turnstile を置き、読み込めるスクリプトを Turnstile だけにする', async () => {
    const { page, html } = await submitLogin(protectedEnv())
    expect(html).toContain('class="cf-turnstile"')
    expect(html).toContain('data-sitekey="site-key"')
    expect(html).toContain('https://challenges.cloudflare.com/turnstile/v0/api.js')
    expect(page.headers.get('Content-Security-Policy')).toContain('script-src https://challenges.cloudflare.com')
    expect(page.headers.get('Cache-Control')).toBe('no-store')
  })

  it('すべての検査を通ったログインを受け付け、成功を記録する', async () => {
    const context = protectedEnv()
    const { response } = await submitLogin(context)
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toContain('/consent')
    expect(context.guardCalls).toEqual(['check', 'recordSuccess'])
    expect(context.siteverify.body?.get('secret')).toBe('turnstile-secret')
    expect(context.siteverify.body?.get('response')).toBe('token-from-widget')
    expect(context.siteverify.body?.get('remoteip')).toBe('203.0.113.7')
    const event = context.events.find(item => item.event === 'auth.login_succeeded')
    expect(event?.actor_ref).toMatch(/^v1_[0-9a-f]{32}$/)
    expect(JSON.stringify(context.events)).not.toContain('alice')
  })

  it('パスワードが違うときは、失敗を記録する', async () => {
    const context = protectedEnv()
    const { response } = await submitLogin(context, 'wrong')
    expect(response.status).not.toBe(302)
    expect(context.guardCalls).toEqual(['check', 'recordFailure'])
    expect(context.events.map(item => item.event)).toContain('auth.login_failed')
  })

  it.each([
    ['検証に失敗した', { success: false, 'error-codes': ['invalid-input-response'] }],
    ['ほかのホスト名で得た', { success: true, hostname: 'other.example.com', action: 'login' }],
    ['ほかの画面で得た', { success: true, hostname: 'localhost', action: 'signup' }],
  ])('Turnstile のトークンが%sものなら、パスワードを確かめずに断る', async (_name, turnstile) => {
    const context = protectedEnv({ turnstile })
    const { response } = await submitLogin(context)
    expect(response.status).toBe(403)
    expect(context.guardCalls).toEqual([])
    expect(context.events.at(-1)).toMatchObject({ event: 'auth.login_blocked', reason: 'turnstile_failed' })
  })

  it('回数の上限を超えたアカウントは、パスワードを確かめずに断る', async () => {
    const context = protectedEnv({ rateLimited: true })
    const { response } = await submitLogin(context)
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('60')
    expect(context.guardCalls).toEqual([])
    expect(context.siteverify.body).toBeUndefined()
  })

  it('失敗が続いて待ち時間に入ったアカウントは、正しいパスワードでも受け付けない', async () => {
    const context = protectedEnv({ locked: true })
    const { response } = await submitLogin(context)
    expect(response.status).not.toBe(302)
    expect(context.guardCalls).toEqual(['check'])
    expect(context.events.at(-1)).toMatchObject({ event: 'auth.login_blocked', reason: 'locked' })
  })

  it('保護に必要な設定が欠けているときは、ログインを受け付けない', async () => {
    const context = protectedEnv()
    delete (context.overrides as Record<string, unknown>).TURNSTILE_SECRET
    const { response } = await submitLogin(context)
    expect(response.status).toBe(503)
    expect(context.guardCalls).toEqual([])
  })

  it('アカウントの鍵は、大文字と小文字、前後の空白を区別しない', async () => {
    expect(await accountKeyOf(' Alice ')).toBe(await accountKeyOf('alice'))
    expect(await accountKeyOf('alice')).not.toBe(await accountKeyOf('bob'))
    expect(await accountKeyOf('alice')).toMatch(/^[0-9a-f]{64}$/)
  })
})
