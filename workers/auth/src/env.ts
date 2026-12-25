import type { D1Database, DurableObjectNamespace, Queue, RateLimit } from '@cloudflare/workers-types'

/** Auth Worker のバインディング。`cloudflare.config.ts` の `env` と同じ名前にする。 */
export interface AuthEnv {
  /** 利用者、クライアント、認可コード、トークンを保存する D1。 */
  DB: D1Database
  /** 認可サーバーの issuer。 */
  ISSUER: string
  /** API を指すアクセストークンの `aud`。 */
  API_AUDIENCE: string
  /** 受け付けるホスト名。空のときは、ホスト名を確かめない（手元の開発とテスト）。 */
  AUTH_HOST: string
  /** クライアント証明書を求めるホスト名。空のときは、mTLS を使わない。 */
  AUTH_MTLS_HOST: string
  /** ブラウザーから直接呼んでよいオリジン（カンマ区切り）。 */
  CORS_ORIGINS: string
  /** `enforce` のときは、ログインの回数制限、連続失敗の記録、Turnstile の検証をすべて行う。`off` は手元の開発とテストだけで使う。 */
  LOGIN_PROTECTION: string
  TURNSTILE_SITE_KEY: string
  /** Secret。Turnstile の検証に使う。 */
  TURNSTILE_SECRET?: string
  /** Secret。署名鍵（秘密鍵の JWK Set の JSON）。 */
  OIDC_SIGNING_JWKS: string
  /** Secret。DPoP の nonce を作る鍵。 */
  DPOP_NONCE_SECRET: string
  /** Secret。利用者の仮名を作る鍵。API Worker と同じ値にする。 */
  PSEUDONYM_KEY: string
  /** アカウントごとのログインの回数制限。 */
  LOGIN_RATE?: RateLimit
  /** state Worker の Durable Object `LoginGuard`。 */
  LOGIN_GUARD?: DurableObjectNamespace
  /** 監査用の Queue。 */
  AUDIT_QUEUE?: Queue
}

/** Worker の入口が付ける、リクエスト ID の内部用ヘッダー。外から届いた同じ名前のヘッダーは、入口で取り除く。 */
export const REQUEST_ID_HEADER = 'x-rag-request-id'
