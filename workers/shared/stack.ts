/**
 * 本番の構成で、Worker とリソースに付ける名前とホスト名。
 *
 * `cloudflare.config.ts`（Node.js で評価される）と構築スクリプトが、同じ値を読む。
 * 値は環境変数で渡す。構築スクリプト（`scripts/production/setup.sh`）は、リポジトリ直下の `production.env` から読み込む。
 * 環境変数がないときは、手元の開発とテストで使う値になる。
 */
export interface Stack {
  /** Worker とリソースの名前の先頭に付ける語。 */
  prefix: string
  /** Cloudflare に登録したゾーン（ドメイン）。手元の開発では `undefined`。 */
  zone: string | undefined
  /** 認可サーバーのホスト名。利用者のブラウザーと、DPoP を使うアプリが呼ぶ。 */
  authHost: string | undefined
  /** クライアント証明書を求める、認可サーバーのホスト名。mTLS を使うサーバーが呼ぶ。 */
  authMtlsHost: string | undefined
  /** API のホスト名。DPoP を使うアプリが呼ぶ。 */
  apiHost: string | undefined
  /** クライアント証明書を求める、API のホスト名。mTLS を使うサーバーが呼ぶ。 */
  apiMtlsHost: string | undefined
  /** 認可サーバーの issuer。 */
  issuer: string
  /** API を指すアクセストークンの `aud`。 */
  apiAudience: string
  names: {
    auth: string
    api: string
    state: string
    audit: string
    monitor: string
    authDb: string
    auditDb: string
    auditQueue: string
    auditDeadLetterQueue: string
    auditBucket: string
    /** 運用の指示（受付の停止など）を state Worker に届ける Queue。 */
    controlQueue: string
    /** Workers AI の呼び出しを通す AI Gateway。 */
    aiGateway: string
  }
  /**
   * 検索に使う Vectorize インデックスの世代。空のときは `<名前>-<種類>`、`b` のときは `<名前>-<種類>-b` を使う。
   * 資料を入れ替えるときは、新しい世代のインデックスを作ってから、この値を切り替える。
   */
  indexGeneration: string
  /** 通知を送る先のメールアドレス。空のときは、メールでは通知しない。 */
  alertEmailTo: string | undefined
  /** 通知の送信元のメールアドレス。Cloudflare Email Service に登録したドメインのアドレスを使う。 */
  alertEmailFrom: string | undefined
  /** ブラウザーから認可サーバーと API を直接呼んでよいオリジン。なければ、ほかのオリジンのページからは呼べない。 */
  corsOrigins: string[]
  /** ログイン画面に置く Turnstile のサイトキー。 */
  turnstileSiteKey: string
  /**
   * 認可サーバーの公開鍵（JWK Set の JSON）。API Worker は、この鍵だけでアクセストークンを検証する。
   * 構築スクリプトが、署名鍵を作るときに `production.env` に書く。
   */
  authJwks: string
  /** 資料が足りるかを判定する Workers AI のモデル。空のときは、回答を生成するモデルを使う。 */
  judgeModel: string
}

type EnvSource = Record<string, string | undefined>

/** Node.js で評価されるときの環境変数。Worker の中には `process` がないので、そのときは空になる。 */
const processEnv: EnvSource = (globalThis as { process?: { env?: EnvSource } }).process?.env ?? {}

export function stackOf(env: EnvSource = processEnv): Stack {
  const prefix = env.RAG_STACK_PREFIX || 'rag'
  const zone = env.RAG_ZONE || undefined
  const authHost = zone && (env.RAG_AUTH_HOST || `auth.${zone}`)
  const apiHost = zone && (env.RAG_API_HOST || `rag-api.${zone}`)
  const mtls = zone !== undefined && env.RAG_MTLS !== 'off'
  const authMtlsHost = mtls ? env.RAG_AUTH_MTLS_HOST || `auth-mtls.${zone}` : undefined
  const apiMtlsHost = mtls ? env.RAG_API_MTLS_HOST || `rag-api-mtls.${zone}` : undefined
  return {
    prefix,
    zone,
    authHost,
    authMtlsHost,
    apiHost,
    apiMtlsHost,
    issuer: authHost ? `https://${authHost}` : 'http://localhost:8787',
    apiAudience: apiHost ? `https://${apiHost}` : 'http://localhost:8788',
    names: {
      auth: `${prefix}-auth`,
      api: `${prefix}-api`,
      state: `${prefix}-state`,
      audit: `${prefix}-audit`,
      monitor: `${prefix}-monitor`,
      authDb: `${prefix}-auth`,
      auditDb: `${prefix}-audit`,
      auditQueue: `${prefix}-audit`,
      auditDeadLetterQueue: `${prefix}-audit-dlq`,
      auditBucket: `${prefix}-audit`,
      controlQueue: `${prefix}-control`,
      aiGateway: `${prefix}-gateway`,
    },
    indexGeneration: env.RAG_INDEX_GENERATION || '',
    alertEmailTo: env.RAG_ALERT_EMAIL_TO || undefined,
    alertEmailFrom: env.RAG_ALERT_EMAIL_FROM || undefined,
    corsOrigins: (env.RAG_CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean),
    turnstileSiteKey: env.RAG_TURNSTILE_SITE_KEY || '',
    authJwks: env.RAG_AUTH_JWKS || '{"keys":[]}',
    judgeModel: env.RAG_JUDGE_MODEL || '',
  }
}

/** この日付までの実行環境の変更を、すべての Worker が受け取る。 */
export const COMPATIBILITY_DATE = '2026-12-17'
