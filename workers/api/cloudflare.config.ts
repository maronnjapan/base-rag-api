import { bindings, defineConfig } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }
import ragConfig from '../../rag.config.ts'
import { COMPATIBILITY_DATE, stackOf } from '../shared/stack.ts'
import { resolveConfig } from './scripts/config.ts'
import { providersOf } from './src/rag/config.ts'

/**
 * API Worker の構成。
 *
 * 検索先のインデックスとモデルは、リポジトリ直下の `rag.config.ts` から読む。
 * 名前とホスト名は、環境変数から決まる（`../shared/stack.ts`）。構築スクリプトが `production.env` から渡す。
 *
 * 手元（`cf dev`）では、TypeSafe AI と Anthropic の API キーを、このフォルダの `.dev.vars` に書く。
 */
export default defineConfig(({ mode }) => {
  const stack = stackOf()
  const local = mode !== 'production'
  const rag = resolveConfig(ragConfig, '.')
  // 世代を指定したときは、`<名前>-<種類>-<世代>` のインデックスを検索する。
  const indexNameOf = (name: string) => (stack.indexGeneration ? `${name}-${stack.indexGeneration}` : name)
  return {
    worker: {
      name: stack.names.api,
      compatibilityDate: COMPATIBILITY_DATE,
      entrypoint,
      // 決めたホスト名だけで受け付ける。workers.dev とプレビューの URL は作らない。
      domains: [stack.apiHost, stack.apiMtlsHost].filter((host): host is string => host !== undefined),
      workersDev: false,
      previewUrls: false,
      limits: { cpuMs: 2000 },
      logpush: false,
      observability: { enabled: true, headSamplingRate: 1, logs: { enabled: true, headSamplingRate: 1, invocationLogs: false } },
      env: {
        AI: bindings.ai(),
        ...Object.fromEntries(rag.indexes.map(index => [index.binding, bindings.vectorize({ name: indexNameOf(index.vectorize) })])),
        RAG_INDEXES: bindings.json(rag.indexes.map(({ name, binding, instructions }) => ({ name, binding, instructions }))),
        LLM_MODE: bindings.text(rag.llm.mode),
        CF_LLM_MODEL: bindings.text(rag.llm.cloudflare),
        CLAUDE_MODEL: bindings.text(rag.llm.claude),
        TYPESAFE_API_KEY: bindings.secret(),
        // Claude を使わない設定では、Anthropic の API キーを求めない。
        ...(providersOf(rag.llm.mode).includes('claude') ? { ANTHROPIC_API_KEY: bindings.secret() } : {}),
        // 手元では AI Gateway を通さない。
        AI_GATEWAY_ID: bindings.text(local ? '' : stack.names.aiGateway),
        ISSUER: bindings.text(stack.issuer),
        API_AUDIENCE: bindings.text(stack.apiAudience),
        API_HOST: bindings.text(stack.apiHost ?? ''),
        API_MTLS_HOST: bindings.text(stack.apiMtlsHost ?? ''),
        AUTH_JWKS: bindings.text(stack.authJwks),
        CORS_ORIGINS: bindings.text(stack.corsOrigins.join(',')),
        INDEX_GENERATION: bindings.text(stack.indexGeneration),
        PSEUDONYM_KEY: local ? bindings.text('local-only-pseudonym-key') : bindings.secret(),
        // 同じ利用者の質問は、60 秒に 20 回まで。namespace は、アカウントの中でこの用途だけに使う番号である。
        USER_RATE: bindings.rateLimit({ namespace: '2001', simple: { limit: 20, period: 60 } }),
        QUOTA: bindings.durableObject({ worker: stack.names.state, exportName: 'Quota' }),
        REPLAY: bindings.durableObject({ worker: stack.names.state, exportName: 'Replay' }),
        AUDIT_QUEUE: bindings.queue({ name: stack.names.auditQueue }),
        CF_VERSION_METADATA: bindings.versionMetadata(),
      },
    },
  }
})
