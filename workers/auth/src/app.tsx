/** @jsxImportSource hono/jsx */
import { Hono, type MiddlewareHandler } from 'hono'
import { actorRefOf, grantRefOf } from '../../shared/pseudonym.ts'
import { authAuditOf, type AuthAudit } from './audit.ts'
import { REQUEST_ID_HEADER, type AuthEnv } from './env.ts'
import { guardedUserStore, loginProtection } from './login-protection.ts'
import { createDatabase, createProviderStores } from './oidc-provider/db/index.js'
import { applyOidc } from './oidc-provider/hono.js'
import { secretSigningKeyProvider } from './signing-keys.ts'
import { loginPageOf } from './views.tsx'

/** アクセストークンの有効期間（秒）。失効させたトークンは、長くてもこの時間のあとに使えなくなる。 */
export const ACCESS_TOKEN_SECONDS = 5 * 60
/** 認可コードの有効期間（秒）。 */
export const AUTHORIZATION_CODE_SECONDS = 60
/** リフレッシュトークンを使い続けられる長さ（秒）。過ぎると、利用者はもう一度ログインする。 */
export const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60

export interface AppDependencies {
  /** 外部（Turnstile の検証）を呼ぶ fetch。テストで差し替える。 */
  fetch?: typeof fetch
}

/**
 * 認可サーバーのアプリを作る。
 *
 * OP の本体は、maronn-oidc が `src/oidc-provider/` に生成したコードである。
 * このファイルは、OP に渡す設定と、OP の前後に置く処理（ログインの保護、記録）を決める。
 */
export function createApp(env: AuthEnv, dependencies: AppDependencies = {}): Hono<{ Bindings: AuthEnv }> {
  const app = new Hono<{ Bindings: AuthEnv }>()
  const audit = authAuditOf(env)
  // 何も渡されなかったときは、呼ぶたびに実行環境の fetch を使う。メソッドを取り出して呼ぶと、this が外れて失敗するためである。
  const fetcher: typeof fetch = dependencies.fetch ?? ((input, init) => fetch(input, init))

  app.use('/login', loginProtection(env, audit, fetcher))
  app.use('/token', tokenAudit(env, audit))
  app.use('/revoke', revocationAudit(audit))

  const mtlsHost = env.AUTH_MTLS_HOST
  applyOidc(app, {
    config: {
      issuer: env.ISSUER,
      accessTokenFormat: 'jwt',
      accessTokenExpiresIn: ACCESS_TOKEN_SECONDS,
      idTokenExpiresIn: ACCESS_TOKEN_SECONDS,
      authorizationCodeTtl: AUTHORIZATION_CODE_SECONDS,
      refreshTokenAbsoluteLifetime: REFRESH_TOKEN_SECONDS,
      // PKCE のない認可コードフローと、送信者に結び付いていないアクセストークンは発行しない。
      allowNonPkceAuthorizationCodeFlow: false,
      requireSenderConstrainedAccessTokens: true,
      // Client Credentials で要求できる `audience` は、API だけにする。
      clientCredentialsAllowedAudiences: [env.API_AUDIENCE],
      // 証明書を使うクライアントには、クライアント証明書を求めるホストのエンドポイントを知らせる（RFC 8705 §5）。
      // 認可コードフローのクライアントも証明書を使えるように、PAR と UserInfo も知らせる。
      mtlsEndpointAliases: mtlsHost
        ? {
            token_endpoint: `https://${mtlsHost}/token`,
            revocation_endpoint: `https://${mtlsHost}/revoke`,
            pushed_authorization_request_endpoint: `https://${mtlsHost}/par`,
            userinfo_endpoint: `https://${mtlsHost}/userinfo`,
          }
        : {},
      dpopSigningAlgValuesSupported: ['ES256'],
      dpopProofLeewaySeconds: 5,
    },
    signingKeyProvider: secretSigningKeyProvider(() => env.OIDC_SIGNING_JWKS),
    dpopNonceSecret: env.DPOP_NONCE_SECRET,
    corsOrigins: env.CORS_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean),
    views: { loginPage: loginPageOf(env.TURNSTILE_SITE_KEY) },
    storage: request => {
      const stores = createProviderStores(createDatabase(request))
      return { ...stores, userStore: guardedUserStore(stores.userStore, env, audit, request) }
    },
  })

  app.notFound(c => c.json({ error: 'not_found' }, 404))
  app.onError((error, c) => {
    // 例外の内容は Workers Logs にだけ残し、応答には入れない。
    console.error(JSON.stringify({ event: 'auth.error', request_id: c.req.header(REQUEST_ID_HEADER), message: String(error) }))
    return c.json({ error: 'server_error' }, 500)
  })
  return app
}

/** リクエストを送ったクライアントの ID。認証する前の値なので、記録では長さを切り詰める。 */
function clientIdOf(authorization: string | undefined, form: URLSearchParams): string | undefined {
  let clientId = form.get('client_id') ?? undefined
  if (!clientId && authorization?.toLowerCase().startsWith('basic ')) {
    try {
      clientId = decodeURIComponent(atob(authorization.slice(6).trim()).split(':')[0])
    } catch {
      clientId = undefined
    }
  }
  return clientId?.slice(0, 200)
}

interface IssuedTokenClaims {
  sub?: string
  jti?: string
  cnf?: { jkt?: string; 'x5t#S256'?: string }
}

/** 発行したばかりのアクセストークン（JWT）から、記録に使うクレームを読む。自分が署名したトークンなので、署名は確かめない。 */
function claimsOf(accessToken: unknown): IssuedTokenClaims {
  if (typeof accessToken !== 'string') return {}
  try {
    const payload = accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), char => char.charCodeAt(0)))) as IssuedTokenClaims
  } catch {
    return {}
  }
}

/** トークンエンドポイントの結果を記録する。記録するのは、発行したか拒否したかと、その理由だけである。 */
function tokenAudit(env: AuthEnv, audit: AuthAudit): MiddlewareHandler<{ Bindings: AuthEnv }> {
  return async (c, next) => {
    if (c.req.method !== 'POST') return next()
    const form = new URLSearchParams(await c.req.text())
    await next()
    const fields = {
      request_id: c.req.header(REQUEST_ID_HEADER),
      grant_type: form.get('grant_type')?.slice(0, 100) ?? undefined,
      client_id: clientIdOf(c.req.header('authorization'), form),
      http_status: c.res.status,
    }
    const body = await c.res.clone().json().catch(() => null) as { access_token?: unknown; error?: unknown } | null
    if (c.res.status !== 200 || !body?.access_token) {
      await audit('auth.token_rejected', { ...fields, reason: typeof body?.error === 'string' ? body.error : 'unknown' })
      return
    }
    const claims = claimsOf(body.access_token)
    await audit('auth.token_issued', {
      ...fields,
      actor_ref: claims.sub ? await actorRefOf(env.PSEUDONYM_KEY, claims.sub) : undefined,
      grant_ref: claims.jti ? await grantRefOf(claims.jti) : undefined,
      binding: claims.cnf?.jkt ? 'dpop' : claims.cnf?.['x5t#S256'] ? 'mtls' : undefined,
    })
  }
}

/** 失効エンドポイントが受け付けた失効を記録する。 */
function revocationAudit(audit: AuthAudit): MiddlewareHandler<{ Bindings: AuthEnv }> {
  return async (c, next) => {
    if (c.req.method !== 'POST') return next()
    const form = new URLSearchParams(await c.req.text())
    await next()
    if (c.res.status !== 200) return
    await audit('auth.token_revoked', {
      request_id: c.req.header(REQUEST_ID_HEADER),
      client_id: clientIdOf(c.req.header('authorization'), form),
      http_status: 200,
    })
  }
}
