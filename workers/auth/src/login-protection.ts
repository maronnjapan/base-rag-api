import type { Context, MiddlewareHandler } from 'hono'
import type { LoginGuardRpc } from '../../shared/contracts.ts'
import { actorRefOf } from '../../shared/pseudonym.ts'
import type { AuthAudit } from './audit.ts'
import { REQUEST_ID_HEADER, type AuthEnv } from './env.ts'
import type { ProviderRequest } from './oidc-provider/http.js'
import type { UserStorage } from './oidc-provider/store.js'

/**
 * ログインを守る 3 つの仕組み。
 *
 * 1. アカウントごとの回数制限（Rate Limiting のバインディング）。短い時間に試せる回数を抑える。
 * 2. Turnstile。プログラムによる自動の試行を減らす。
 * 3. アカウントごとの連続失敗の記録（state Worker の LoginGuard）。失敗が続いたアカウントを、しばらく受け付けない。
 *
 * 1 と 2 は、OP がパスワードを確かめる前に、このファイルのミドルウェアが行う。
 * 3 は、OP のユーザーストアを包んで行う（`guardedUserStore()`）。
 * どの理由で断るときも、利用者に見せる内容は同じにする。アカウントがあるかどうかを、応答から読み取らせないためである。
 */

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

/** ログイン画面の Turnstile に付ける action。検証の結果と比べる。 */
export const TURNSTILE_ACTION = 'login'

export function loginProtectionEnforced(env: Pick<AuthEnv, 'LOGIN_PROTECTION'>): boolean {
  // `off` と書いたときだけ無効にする。値がないときや書き間違えたときは、有効として扱う。
  return env.LOGIN_PROTECTION !== 'off'
}

/** ユーザー名から、回数制限と LoginGuard の鍵を作る。ユーザー名そのものは、鍵にもログにも使わない。 */
export async function accountKeyOf(username: string): Promise<string> {
  const normalized = username.trim().toLowerCase()
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`account:${normalized}`)))
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export interface TurnstileCheck {
  secret: string
  token: string
  /** 検証の結果にあるはずのホスト名。ログイン画面を出したホスト名である。 */
  hostname: string
  remoteIp?: string
}

/**
 * Turnstile のトークンを、Cloudflare の Siteverify で確かめる。
 *
 * 成功の結果に加えて、ホスト名と action が、ログイン画面のものと同じであることを確かめる。
 * ほかのサイトやほかの画面で得たトークンを、ここで使わせないためである。
 */
export async function verifyTurnstile(fetcher: typeof fetch, check: TurnstileCheck): Promise<boolean> {
  if (!check.token) return false
  const form = new URLSearchParams({ secret: check.secret, response: check.token })
  if (check.remoteIp) form.set('remoteip', check.remoteIp)
  const response = await fetcher(TURNSTILE_VERIFY_URL, { method: 'POST', body: form })
  if (!response.ok) return false
  const result = await response.json() as { success?: boolean; hostname?: string; action?: string }
  return result.success === true && result.hostname === check.hostname && result.action === TURNSTILE_ACTION
}

function refuse(c: Context, status: 403 | 429 | 503, retryAfterSeconds?: number): Response {
  if (retryAfterSeconds !== undefined) c.header('Retry-After', String(retryAfterSeconds))
  c.header('Cache-Control', 'no-store')
  return c.html('<!DOCTYPE html><title>Login</title><p>The sign-in could not be accepted. Wait a while and sign in again.</p>', status)
}

/**
 * POST `/login` を、OP に渡す前に確かめるミドルウェア。
 *
 * 本文は `c.req.text()` で読む。Hono は読んだ本文を覚えているので、あとで OP が同じ本文を読める。
 */
export function loginProtection(env: AuthEnv, audit: AuthAudit, fetcher: typeof fetch): MiddlewareHandler<{ Bindings: AuthEnv }> {
  return async (c, next) => {
    if (c.req.method !== 'POST' || !loginProtectionEnforced(env)) return next()
    const requestId = c.req.header(REQUEST_ID_HEADER)
    // 必要なバインディングと Secret がそろっていないときは、ログインを受け付けない。保護なしで動かさないためである。
    if (!env.LOGIN_RATE || !env.LOGIN_GUARD || !env.TURNSTILE_SECRET) {
      console.error(JSON.stringify({ event: 'login.protection_misconfigured', request_id: requestId }))
      return refuse(c, 503)
    }
    const form = new URLSearchParams(await c.req.text())
    const username = form.get('username') ?? ''
    const actorRef = await actorRefOf(env.PSEUDONYM_KEY, username.trim())

    const { success } = await env.LOGIN_RATE.limit({ key: await accountKeyOf(username) })
    if (!success) {
      await audit('auth.login_blocked', { request_id: requestId, actor_ref: actorRef, reason: 'rate_limited', http_status: 429 })
      return refuse(c, 429, 60)
    }
    const passed = await verifyTurnstile(fetcher, {
      secret: env.TURNSTILE_SECRET,
      token: form.get('cf-turnstile-response') ?? '',
      hostname: new URL(c.req.url).hostname,
      remoteIp: c.req.header('cf-connecting-ip'),
    })
    if (!passed) {
      await audit('auth.login_blocked', { request_id: requestId, actor_ref: actorRef, reason: 'turnstile_failed', http_status: 403 })
      return refuse(c, 403)
    }
    return next()
  }
}

function loginGuardOf(env: AuthEnv, accountKey: string): LoginGuardRpc {
  if (!env.LOGIN_GUARD) throw new Error('LOGIN_GUARD is not bound')
  return env.LOGIN_GUARD.get(env.LOGIN_GUARD.idFromName(accountKey)) as unknown as LoginGuardRpc
}

/**
 * OP のユーザーストアを包み、パスワードを確かめる前後で LoginGuard を呼ぶ。
 *
 * 待ち時間の間は、パスワードを確かめずに「認証情報が違う」と同じ結果（`undefined`）を返す。
 * LoginGuard を呼べないときは、例外をそのまま投げる。記録できないままログインを通さないためである。
 */
export function guardedUserStore(inner: UserStorage, env: AuthEnv, audit: AuthAudit, request: ProviderRequest): UserStorage {
  return {
    getClaims: sub => inner.getClaims(sub),
    linkFederatedIdentity: identity => inner.linkFederatedIdentity(identity),
    async authenticate(username, password) {
      const requestId = request.headers[REQUEST_ID_HEADER]
      const actorRef = await actorRefOf(env.PSEUDONYM_KEY, username.trim())
      const guard = loginProtectionEnforced(env) ? loginGuardOf(env, await accountKeyOf(username)) : undefined
      if (guard && !(await guard.check()).allowed) {
        await audit('auth.login_blocked', { request_id: requestId, actor_ref: actorRef, reason: 'locked' })
        return undefined
      }
      const user = await inner.authenticate(username, password)
      if (guard) await (user ? guard.recordSuccess() : guard.recordFailure())
      await audit(user ? 'auth.login_succeeded' : 'auth.login_failed', { request_id: requestId, actor_ref: actorRef })
      return user
    },
  }
}
