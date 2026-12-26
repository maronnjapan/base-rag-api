import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types'
import type { Hono } from 'hono'
import { newRequestId } from '../../shared/audit.ts'
import { createApp, type AppDependencies } from './app.tsx'
import { deleteExpiredRows } from './cleanup.ts'
import { VERIFIED_CERTIFICATE_HEADER, withVerifiedClientCertificate } from './client-certificate.ts'
import { REQUEST_ID_HEADER, type AuthEnv } from './env.ts'

/**
 * Auth Worker の入口。
 *
 * OP に渡す前に、次の 3 つを行う。
 * 1. 受け付けるホスト名、パス、メソッドを確かめる。WAF の設定を誤っても、決めた宛先のほかでは応答しないためである。
 * 2. クライアント証明書の検証結果を、Cloudflare の値だけから作り直す（`client-certificate.ts`）。
 * 3. リクエスト ID を決め、応答の `X-Request-ID` で返す。
 */

/**
 * クライアント証明書を求めるホストで受け付けるパスと、パスごとのメソッド。
 *
 * クライアントが直接呼ぶエンドポイントだけを置く（RFC 8705 §5）。
 * Client Credentials だけでなく、認可コードフローのクライアントも証明書を使えるように、PAR と UserInfo も受け付ける。
 * ブラウザーが開く `/authorize`、`/login`、`/consent` は、証明書を求めないホストだけで受け付ける。
 */
const MTLS_ROUTES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['/token', new Set(['POST'])],
  ['/revoke', new Set(['POST'])],
  ['/par', new Set(['POST'])],
  ['/userinfo', new Set(['GET', 'POST'])],
])

type HostRole = 'public' | 'mtls'

function hostRoleOf(env: AuthEnv, hostname: string): HostRole | undefined {
  // ホスト名の設定がないのは、手元の開発とテストだけである。
  if (!env.AUTH_HOST) return 'public'
  if (hostname === env.AUTH_HOST) return 'public'
  if (env.AUTH_MTLS_HOST && hostname === env.AUTH_MTLS_HOST) return 'mtls'
  return undefined
}

/** HTML の応答に付ける Content-Security-Policy。読み込めるスクリプトと枠は、Turnstile のものだけにする。 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  'script-src https://challenges.cloudflare.com',
  'frame-src https://challenges.cloudflare.com',
  "style-src 'unsafe-inline'",
  'img-src https: data:',
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

function withSecurityHeaders(response: Response, requestId: string): Response {
  const secured = new Response(response.body, response)
  secured.headers.set('X-Request-ID', requestId)
  // 最初は 1 日にしておく。HTTPS だけで問題なく動くことを確かめてから、長くする。
  secured.headers.set('Strict-Transport-Security', 'max-age=86400')
  secured.headers.set('X-Content-Type-Options', 'nosniff')
  secured.headers.set('Referrer-Policy', 'no-referrer')
  secured.headers.set('X-Frame-Options', 'DENY')
  if (!secured.headers.has('Cache-Control')) secured.headers.set('Cache-Control', 'no-store')
  if (secured.headers.get('Content-Type')?.startsWith('text/html')) secured.headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY)
  return secured
}

function refuse(status: number, error: string, requestId: string): Response {
  return withSecurityHeaders(Response.json({ error }, { status }), requestId)
}

let cached: { env: AuthEnv; app: Hono<{ Bindings: AuthEnv }> } | undefined

function appOf(env: AuthEnv): Hono<{ Bindings: AuthEnv }> {
  // env は isolate ごとに同じオブジェクトなので、アプリは isolate ごとに 1 回だけ作られる。
  if (cached?.env !== env) cached = { env, app: createApp(env) }
  return cached.app
}

/** リクエストを処理する。`dependencies` を渡すと、その値でアプリを作る（テスト用）。 */
export async function handle(request: Request, env: AuthEnv, ctx?: ExecutionContext, dependencies?: AppDependencies): Promise<Response> {
  const requestId = newRequestId()
  const url = new URL(request.url)
  const role = hostRoleOf(env, url.hostname)
  if (!role) return refuse(404, 'not_found', requestId)
  if (role === 'mtls' && !MTLS_ROUTES.get(url.pathname)?.has(request.method)) return refuse(404, 'not_found', requestId)

  const prepared = withVerifiedClientCertificate(request, role === 'mtls')
  if (role === 'mtls' && !prepared.headers.has(VERIFIED_CERTIFICATE_HEADER)) {
    // 通常は WAF が先に拒否する。WAF の設定が外れていても、証明書のない通信はここで断る。
    return refuse(401, 'invalid_client', requestId)
  }
  prepared.headers.set(REQUEST_ID_HEADER, requestId)

  const app = dependencies ? createApp(env, dependencies) : appOf(env)
  return withSecurityHeaders(await app.fetch(prepared, env, ctx), requestId)
}

export default {
  fetch: (request: Request, env: AuthEnv, ctx: ExecutionContext) => handle(request, env, ctx),
  async scheduled(_controller: ScheduledController, env: AuthEnv, ctx: ExecutionContext) {
    ctx.waitUntil(deleteExpiredRows(env.DB).then(deleted => console.log(JSON.stringify({ event: 'auth.cleanup', deleted }))))
  },
}
