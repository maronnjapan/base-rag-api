import type { Ai, DurableObjectNamespace, Queue, RateLimit } from '@cloudflare/workers-types'
import type { Index, LlmMode } from './rag/config.ts'

/** API Worker のバインディング。`cloudflare.config.ts` の `env` と同じ名前にする。 */
export interface ApiEnv {
  AI: Ai
  /** 検索先のインデックス。`rag.config.ts` の `indexes` から作る。名前ごとに、同じ名前の Vectorize のバインディングがある。 */
  RAG_INDEXES: Index[]
  /** 回答を生成するモデルの提供元の選び方。`rag.config.ts` の `llm.mode`。 */
  LLM_MODE: LlmMode
  /** 回答を生成する Workers AI のモデル。 */
  CF_LLM_MODEL: string
  /** 回答を生成する Claude のモデル。 */
  CLAUDE_MODEL: string
  /** Workers AI の呼び出しを通す AI Gateway の ID。空のときは、AI Gateway を通さない。 */
  AI_GATEWAY_ID: string
  /** 認可サーバーの issuer。アクセストークンの `iss` と比べる。 */
  ISSUER: string
  /** この API を指す `aud`。 */
  API_AUDIENCE: string
  /** 受け付けるホスト名。空のときは、ホスト名を確かめない（テスト）。 */
  API_HOST: string
  /** クライアント証明書を求めるホスト名。空のときは、mTLS を使わない。 */
  API_MTLS_HOST: string
  /** 認可サーバーの公開鍵（JWK Set の JSON）。トークンに書かれた URL から鍵を取りに行かず、配っておいた鍵だけで検証する。 */
  AUTH_JWKS: string
  /** ブラウザーから直接呼んでよいオリジン（カンマ区切り）。 */
  CORS_ORIGINS: string
  /** 検索に使っているインデックスの世代。記録に残す。 */
  INDEX_GENERATION: string
  /** Secret。利用者の仮名と台帳を決める鍵。Auth Worker と同じ値にする。 */
  PSEUDONYM_KEY: string
  /** Secret。TypeSafe AI の API キー。検索先の選択と、資料が足りるかの判定（Jev）に使う。 */
  TYPESAFE_API_KEY: string
  /** Secret。Anthropic の API キー。回答の生成（Claude）に使う。`LLM_MODE` が `cloudflare` のときは要らない。 */
  ANTHROPIC_API_KEY?: string
  /** 利用者ごとの回数制限。 */
  USER_RATE?: RateLimit
  /** state Worker の Durable Object `Quota`（予算の台帳）。 */
  QUOTA?: DurableObjectNamespace
  /** state Worker の Durable Object `Replay`（DPoP proof の使用済みの記録）。 */
  REPLAY?: DurableObjectNamespace
  /** 監査用の Queue。 */
  AUDIT_QUEUE?: Queue
  /** いま動いているバージョン。記録に残す。 */
  CF_VERSION_METADATA?: { id?: string }
}
