import { bindings, defineConfig, triggers } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }
import { COMPATIBILITY_DATE, stackOf } from '../shared/stack.ts'

/**
 * Auth Worker（認可サーバー）の構成。
 *
 * 名前とホスト名は、環境変数から決まる（`../shared/stack.ts`）。構築スクリプトが `production.env` から渡す。
 * `cf dev` とテストでは、Secret とほかの Worker へのバインディングを使わず、起動のたびに作る値で動かす。
 */
export default defineConfig(async ({ mode }) => {
  const stack = stackOf()
  const local = mode !== 'production'
  return {
    worker: {
      name: stack.names.auth,
      compatibilityDate: COMPATIBILITY_DATE,
      entrypoint,
      // 決めたホスト名だけで受け付ける。workers.dev とプレビューの URL は作らない。
      domains: [stack.authHost, stack.authMtlsHost].filter((host): host is string => host !== undefined),
      workersDev: false,
      previewUrls: false,
      limits: { cpuMs: 1000 },
      logpush: false,
      observability: { enabled: true, headSamplingRate: 1, logs: { enabled: true, headSamplingRate: 1, invocationLogs: false } },
      // 期限が切れた行を、1 時間に 1 回消す。
      triggers: [triggers.scheduled({ schedule: '17 * * * *' })],
      env: {
        DB: bindings.d1({ name: stack.names.authDb }),
        ISSUER: bindings.text(stack.issuer),
        API_AUDIENCE: bindings.text(stack.apiAudience),
        AUTH_HOST: bindings.text(stack.authHost ?? ''),
        AUTH_MTLS_HOST: bindings.text(stack.authMtlsHost ?? ''),
        CORS_ORIGINS: bindings.text(stack.corsOrigins.join(',')),
        TURNSTILE_SITE_KEY: bindings.text(local ? '' : stack.turnstileSiteKey),
        ...(local
          ? {
              LOGIN_PROTECTION: bindings.text('off'),
              OIDC_SIGNING_JWKS: bindings.text(await temporarySigningJwks()),
              DPOP_NONCE_SECRET: bindings.text(crypto.randomUUID()),
              PSEUDONYM_KEY: bindings.text('local-only-pseudonym-key'),
            }
          : {
              LOGIN_PROTECTION: bindings.text('enforce'),
              OIDC_SIGNING_JWKS: bindings.secret(),
              DPOP_NONCE_SECRET: bindings.secret(),
              PSEUDONYM_KEY: bindings.secret(),
              TURNSTILE_SECRET: bindings.secret(),
              // 同じアカウントへのログインは、60 秒に 5 回まで。namespace は、アカウントの中でこの用途だけに使う番号である。
              LOGIN_RATE: bindings.rateLimit({ namespace: '1001', simple: { limit: 5, period: 60 } }),
              LOGIN_GUARD: bindings.durableObject({ worker: stack.names.state, exportName: 'LoginGuard' }),
              AUDIT_QUEUE: bindings.queue({ name: stack.names.auditQueue }),
            }),
      },
    },
  }
})

/**
 * 手元の開発とテストで使う署名鍵を、起動のたびに作る。鍵をリポジトリに置かないためである。
 * 本番の鍵は、構築スクリプトが作って Secret に入れる。
 */
async function temporarySigningJwks(): Promise<string> {
  const algorithms = [
    { alg: 'ES256', params: { name: 'ECDSA', namedCurve: 'P-256' } },
    { alg: 'RS256', params: { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' } },
  ]
  const keys = await Promise.all(algorithms.map(async ({ alg, params }) => {
    const pair = await crypto.subtle.generateKey(params, true, ['sign', 'verify']) as CryptoKeyPair
    return { ...await crypto.subtle.exportKey('jwk', pair.privateKey), kid: `local-${alg.toLowerCase()}`, alg, use: 'sig' }
  }))
  return JSON.stringify({ keys })
}
