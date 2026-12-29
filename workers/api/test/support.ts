import { QUOTA, type AuditEvent, type ReserveRequest, type ReserveResponse, type SettleRequest, type Stage } from '../../shared/contracts.ts'
import type { ApiEnv } from '../src/env.ts'
import { handle } from '../src/index.ts'

/**
 * API Worker のテストで使う、偽のバインディングと、トークンや DPoP proof を作る関数。
 * Cloudflare、TypeSafe AI、Anthropic のサービスは呼ばない。
 */

export const ISSUER = 'https://auth.example.test'
export const AUDIENCE = 'https://rag-api.example.test'
export const API_HOST = 'rag-api.example.test'
export const MTLS_HOST = 'rag-api-mtls.example.test'
export const MODEL = '@cf/openai/gpt-oss-20b'
export const JEV_MODEL = 'jev-latest'
export const CLAUDE_MODEL = 'claude-sonnet-4-6'

const encoder = new TextEncoder()

export function base64Url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof input === 'string' ? encoder.encode(input) : new Uint8Array(input)
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function signJwt(privateKey: CryptoKey, header: Record<string, unknown>, claims: Record<string, unknown>): Promise<string> {
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, encoder.encode(signingInput))
  return `${signingInput}.${base64Url(signature)}`
}

export interface Signer {
  /** 認可サーバーの公開鍵（JWK Set の JSON）。 */
  jwks: string
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>
}

/** 認可サーバーの署名鍵の代わりになる鍵を作る。 */
export async function newSigner(kid = 'test-es256'): Promise<Signer> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const publicJwk = { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid, alg: 'ES256', use: 'sig' }
  return {
    jwks: JSON.stringify({ keys: [publicJwk] }),
    sign: (claims, header = {}) => signJwt(pair.privateKey, { alg: 'ES256', typ: 'at+jwt', kid, ...header }, claims),
  }
}

export interface DpopKey {
  privateKey: CryptoKey
  publicJwk: { kty: string; crv: string; x: string; y: string }
  jkt: string
}

export async function newDpopKey(): Promise<DpopKey> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey) as { kty: string; crv: string; x: string; y: string }
  // RFC 7638 の JWK Thumbprint。必須の項目を、名前の順に並べた JSON のハッシュである。
  const jkt = base64Url(await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify({ crv, kty, x, y }))))
  return { privateKey: pair.privateKey, publicJwk: { kty, crv, x, y }, jkt }
}

export async function dpopProof(key: DpopKey, accessToken: string, overrides: Record<string, unknown> = {}, header: Record<string, unknown> = {}): Promise<string> {
  const claims: Record<string, unknown> = {
    jti: crypto.randomUUID(),
    htm: 'POST',
    htu: `${AUDIENCE}/rag`,
    iat: Math.floor(Date.now() / 1000),
    ath: base64Url(await crypto.subtle.digest('SHA-256', encoder.encode(accessToken))),
    ...overrides,
  }
  for (const name of Object.keys(claims)) {
    if (claims[name] === undefined) delete claims[name]
  }
  return signJwt(key.privateKey, { typ: 'dpop+jwt', alg: 'ES256', jwk: key.publicJwk, ...header }, claims)
}

export function tokenClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000)
  return {
    iss: ISSUER,
    aud: [AUDIENCE],
    sub: 'user-123',
    client_id: 'app-client',
    jti: crypto.randomUUID(),
    scope: 'rag:query rag:docs rag:source rag:tests',
    iat: now,
    exp: now + 300,
    ...overrides,
  }
}

type QuotaCall =
  | { method: 'reserve'; ledger: string; request: ReserveRequest }
  | { method: 'start'; ledger: string; operationId: string }
  | { method: 'checkpoint'; ledger: string; operationId: string; stage: Stage; model: string | null }
  | { method: 'settle'; ledger: string; request: SettleRequest }
  | { method: 'markUnknown'; ledger: string; operationId: string; reason: string }
  | { method: 'cancel'; ledger: string; operationId: string; reason: string }

/** state Worker の Quota（台帳）の代わり。呼ばれた内容を記録する。 */
export class FakeQuota {
  calls: QuotaCall[] = []
  reserveResponse: (request: ReserveRequest) => ReserveResponse = () => ({ outcome: 'reserved', operationId: 'op_test', startBy: Date.now() + 10_000 })
  startResponse = { started: true, state: 'running' as const }
  checkpointResponse: (stage: Stage, model: string | null) => { proceed: boolean; reason: string | null } = () => ({ proceed: true, reason: null })
  unreachable = false

  readonly namespace = {
    idFromName: (name: string) => name,
    get: (ledger: string) => {
      const guard = () => {
        if (this.unreachable) throw new Error('Durable Object is unreachable')
      }
      const view = (operationId: string) => ({ operationId, state: 'settled' as const, reservedMicroUsd: QUOTA.reservationMicroUsd, chargedMicroUsd: 0, stage: null })
      return {
        reserve: async (request: ReserveRequest) => {
          guard()
          this.calls.push({ method: 'reserve', ledger, request })
          return this.reserveResponse(request)
        },
        start: async (operationId: string) => {
          guard()
          this.calls.push({ method: 'start', ledger, operationId })
          return this.startResponse
        },
        checkpoint: async (operationId: string, stage: Stage, model: string | null) => {
          guard()
          this.calls.push({ method: 'checkpoint', ledger, operationId, stage, model })
          return this.checkpointResponse(stage, model)
        },
        settle: async (request: SettleRequest) => {
          guard()
          this.calls.push({ method: 'settle', ledger, request })
          return view(request.operationId)
        },
        markUnknown: async (operationId: string, reason: string) => {
          guard()
          this.calls.push({ method: 'markUnknown', ledger, operationId, reason })
          return view(operationId)
        },
        cancel: async (operationId: string, reason: string) => {
          guard()
          this.calls.push({ method: 'cancel', ledger, operationId, reason })
          return view(operationId)
        },
      }
    },
  }

  stages(): string[] {
    return this.calls.flatMap(call => (call.method === 'checkpoint' ? [call.stage] : []))
  }

  settled(): SettleRequest | undefined {
    return this.calls.flatMap(call => (call.method === 'settle' ? [call.request] : [])).at(-1)
  }

  unknown(): string | undefined {
    return this.calls.flatMap(call => (call.method === 'markUnknown' ? [call.reason] : [])).at(-1)
  }

  reserved(): ReserveRequest | undefined {
    return this.calls.flatMap(call => (call.method === 'reserve' ? [call.request] : [])).at(-1)
  }
}

/** 偽の応答に書く、使ったトークン数。書き方は、サービスごとの応答の形に合わせている。 */
export const USAGE = {
  jev: { input_tokens: 900, output_tokens: 2 },
  workersAi: { prompt_tokens: 1000, completion_tokens: 200 },
  claude: { input_tokens: 1000, output_tokens: 200 },
}

/**
 * SSE の本文を 3 バイトごとに区切って流す。行の途中や、文字の途中で区切られても読めることを確かめるためである。
 * `breakAfter` を渡すと、その数のイベントを流したあとで失敗する。
 */
export function sse(data: (string | object)[], { breakAfter, onCancel }: { breakAfter?: number; onCancel?: () => void } = {}): ReadableStream<Uint8Array> {
  const bytes = encoder.encode(data.slice(0, breakAfter).map(item => `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`).join(''))
  let position = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (position < bytes.length) controller.enqueue(bytes.slice(position, position += 3))
      else if (breakAfter !== undefined) controller.error(new Error('stream broke'))
      else controller.close()
    },
    cancel: onCancel,
  })
}

type AiKind = 'embed' | 'rerank' | 'generate'

/** Workers AI の代わり。モデルごとに、決まった形の応答を返す。 */
export class FakeAi {
  calls: { model: string; input: Record<string, unknown>; options: unknown }[] = []
  /** 回答の文の断片。 */
  answerText = ['回答', 'です。', '[1]']
  /** 例外を投げさせる呼び出し。 */
  failOn: (kind: AiKind) => boolean = () => false
  /** 応答を返さずに待たせる呼び出し。 */
  hangOn: (kind: AiKind) => boolean = () => false
  /** 回答のストリームを、この数のイベントのあとで失敗させる。 */
  breakAfter: number | undefined
  /** 決まったイベントの代わりに、回答のストリームで返すイベント。 */
  streamEvents: (string | object)[] | undefined
  /** 最後まで読まれずに閉じられた、回答のストリームの数。 */
  cancelled = 0

  run = async (model: string, input: Record<string, unknown>, options?: unknown): Promise<unknown> => {
    this.calls.push({ model, input, options })
    const kind = this.kindOf(model)
    if (this.failOn(kind)) throw new Error('Workers AI failed')
    if (this.hangOn(kind)) return new Promise(() => {})
    if (kind === 'embed') return { shape: [1, 1024], data: [Array<number>(1024).fill(0.01)] }
    if (kind === 'rerank') {
      const contexts = input.contexts as unknown[]
      return { response: contexts.map((_, id) => ({ id, score: 1 - id / 100 })).slice(0, input.top_k as number) }
    }
    if (input.stream !== true) return { choices: [{ message: { content: this.answerText.join('') } }], usage: USAGE.workersAi }
    const events = this.streamEvents ?? [...this.answerText.map(content => ({ choices: [{ delta: { content } }] })), { choices: [], usage: USAGE.workersAi }, '[DONE]']
    return sse(events, { breakAfter: this.breakAfter, onCancel: () => { this.cancelled += 1 } })
  }

  private kindOf(model: string): AiKind {
    if (model === '@cf/baai/bge-m3') return 'embed'
    return model === '@cf/baai/bge-reranker-base' ? 'rerank' : 'generate'
  }

  kinds(): string[] {
    return this.calls.map(call => this.kindOf(call.model))
  }
}

type ServiceKind = 'route' | 'assess' | 'generate'

/** Claude のストリームの、はじめの部分。 */
export const CLAUDE_START = [
  { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: CLAUDE_MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { ...USAGE.claude, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
]
export const claudeText = (text: string) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
/** Claude のストリームの、終わりの部分。 */
export const claudeEnd = (stopReason = 'end_turn') => [
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: USAGE.claude.output_tokens } },
  { type: 'message_stop' },
]

/** TypeSafe AI（Jev）と Anthropic（Claude）の API の代わり。ほかの URL への接続は失敗させる。 */
export class FakeServices {
  calls: { kind: ServiceKind; headers: Headers; body: Record<string, any> }[] = []
  /** 検索先の判定で返す確率。書かれていない種類は 0 になる。 */
  routes: Record<string, number> = { docs: 0.9 }
  /** 資料が足りるかの判定で返す確率。呼ばれるたびに、先頭から 1 つずつ使う。最後の 1 つは使い続ける。 */
  sufficiency = [0.9]
  complexity = 'medium'
  claudeText = ['Claude の', '回答 [1]']
  claudeStopReason = 'end_turn'
  /** 決まった応答の代わりに返す応答。 */
  respond: Partial<Record<ServiceKind, () => Response>> = {}
  /** 応答を返さずに待たせる呼び出し。 */
  hangOn: (kind: ServiceKind) => boolean = () => false
  /** 結果を待つのをやめたために、中断された呼び出し。 */
  aborted: ServiceKind[] = []

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = String(input)
    const body = JSON.parse(String(init.body)) as Record<string, any>
    let kind: ServiceKind
    if (url === 'https://api.anthropic.com/v1/messages') kind = 'generate'
    else if (url === 'https://api.typesafe.ai/v1/systemone') kind = 'sufficient' in body.questions ? 'assess' : 'route'
    else throw new Error(`Unexpected request to ${url}`)
    this.calls.push({ kind, headers: new Headers(init.headers), body })
    init.signal?.addEventListener('abort', () => this.aborted.push(kind))
    if (this.hangOn(kind)) return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
    return this.respond[kind]?.() ?? this.defaultResponse(kind, body)
  }

  private defaultResponse(kind: ServiceKind, body: Record<string, any>): Response {
    if (kind === 'route') {
      const answers = Object.fromEntries(Object.keys(body.questions).map(name => [name, { type: 'noul', noul: this.routes[name] ?? 0 }]))
      return Response.json({ model: 'jev-1.14.0', answers, usage: USAGE.jev })
    }
    if (kind === 'assess') {
      const sufficient = this.sufficiency.length > 1 ? this.sufficiency.shift() : this.sufficiency[0]
      const probabilities = { low: 0, medium: 0, high: 0, [this.complexity]: 1 }
      return Response.json({ model: 'jev-1.14.0', answers: { sufficient: { type: 'noul', noul: sufficient }, complexity: { type: 'choice', choice: this.complexity, probabilities, confidence: 1 } }, usage: USAGE.jev })
    }
    if (body.stream) return claudeStream(...CLAUDE_START, ...this.claudeText.map(claudeText), ...claudeEnd(this.claudeStopReason))
    return Response.json({
      id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: this.claudeText.join('') }],
      stop_reason: this.claudeStopReason, stop_sequence: null, usage: USAGE.claude,
    })
  }

  kinds(): string[] {
    return this.calls.map(call => call.kind)
  }

  /** 指定した種類の、最後の呼び出し。 */
  last(kind: ServiceKind): FakeServices['calls'][number] {
    const call = this.calls.findLast(entry => entry.kind === kind)
    if (!call) throw new Error(`No ${kind} call`)
    return call
  }
}

/** Claude のストリームの応答。 */
export function claudeStream(...events: object[]): Response {
  return new Response(sse(events) as BodyInit, { headers: { 'Content-Type': 'text/event-stream' } })
}

export interface Harness {
  env: ApiEnv
  quota: FakeQuota
  ai: FakeAi
  services: FakeServices
  /** 監査用の Queue に送られた記録。 */
  audits: AuditEvent[]
  /** 検索されたインデックスの名前。 */
  searches: string[]
  /** インデックスごとの検索結果。 */
  hits: Record<string, { id: string; metadata: Record<string, unknown> }[]>
  rate: { success: boolean; keys: string[] }
  replay: { seen: Map<string, number>; unreachable: boolean }
}

function hit(kind: string, number: number): { id: string; metadata: Record<string, unknown> } {
  return { id: `${kind}-${number}`, metadata: { repository: 'hono', commit: 'abc123', kind, path: `${kind}/file-${number}.md`, text: `${kind} の資料 ${number} の本文` } }
}

export function harness(signer: Signer, overrides: Partial<ApiEnv> = {}): Harness {
  const quota = new FakeQuota()
  const ai = new FakeAi()
  const services = new FakeServices()
  // TypeSafe AI と Anthropic は、バインディングではなく fetch で呼び出される。
  globalThis.fetch = services.fetch as typeof fetch
  const audits: AuditEvent[] = []
  const searches: string[] = []
  const hits: Harness['hits'] = { docs: [hit('docs', 1), hit('docs', 2)], source: [hit('source', 1)], tests: [hit('tests', 1)] }
  const rate = { success: true, keys: [] as string[] }
  const replay = { seen: new Map<string, number>(), unreachable: false }
  const vectorize = (name: string) => ({
    query: async () => {
      searches.push(name)
      return { matches: hits[name] ?? [], count: hits[name]?.length ?? 0 }
    },
  })
  const env = {
    AI: ai,
    DOCS: vectorize('docs'),
    SOURCE: vectorize('source'),
    TESTS: vectorize('tests'),
    RAG_INDEXES: [
      { name: 'docs', binding: 'DOCS', instructions: '文書を確認する必要があるか？' },
      { name: 'source', binding: 'SOURCE', instructions: '実装を確認する必要があるか？' },
      { name: 'tests', binding: 'TESTS', instructions: 'テストを確認する必要があるか？' },
    ],
    LLM_MODE: 'auto',
    CF_LLM_MODEL: MODEL,
    CLAUDE_MODEL,
    TYPESAFE_API_KEY: 'typesafe-key',
    ANTHROPIC_API_KEY: 'anthropic-key',
    AI_GATEWAY_ID: 'rag-gateway',
    ISSUER,
    API_AUDIENCE: AUDIENCE,
    API_HOST,
    API_MTLS_HOST: MTLS_HOST,
    AUTH_JWKS: signer.jwks,
    CORS_ORIGINS: 'https://app.example.test',
    INDEX_GENERATION: 'b',
    PSEUDONYM_KEY: 'test-pseudonym-key',
    USER_RATE: {
      limit: async ({ key }: { key: string }) => {
        rate.keys.push(key)
        return { success: rate.success }
      },
    },
    QUOTA: quota.namespace,
    REPLAY: {
      idFromName: (name: string) => name,
      get: () => ({
        consume: async (key: string, expiresAt: number) => {
          if (replay.unreachable) throw new Error('Durable Object is unreachable')
          if (replay.seen.has(key)) return false
          replay.seen.set(key, expiresAt)
          return true
        },
      }),
    },
    AUDIT_QUEUE: {
      send: async (event: AuditEvent) => {
        audits.push(event)
      },
    },
    CF_VERSION_METADATA: { id: 'version-1' },
    ...overrides,
  } as unknown as ApiEnv
  return { env, quota, ai, services, audits, searches, hits, rate, replay }
}

export interface CallOptions {
  host?: string
  path?: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
  /** `request.cf.tlsClientAuth` に入れる値。 */
  tls?: Record<string, string>
}

export function call(env: ApiEnv, options: CallOptions = {}): Promise<Response> {
  const method = options.method ?? 'POST'
  const body = method === 'POST' ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body ?? { query: 'Hono のミドルウェアの書き方は？' })) : undefined
  const request = new Request(`https://${options.host ?? API_HOST}${options.path ?? '/rag'}`, {
    method,
    headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    body,
  })
  if (options.tls) Object.defineProperty(request, 'cf', { value: { tlsClientAuth: options.tls } })
  return handle(request, env)
}

/** 有効なアクセストークンと DPoP proof を付けて呼ぶ。 */
export async function callWithDpop(signer: Signer, env: ApiEnv, options: CallOptions & { claims?: Record<string, unknown>; key?: DpopKey } = {}): Promise<Response> {
  const key = options.key ?? await newDpopKey()
  const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt }, ...options.claims }))
  return call(env, { ...options, headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token), ...options.headers } })
}

export const CERTIFICATE_SHA256 = 'ab'.repeat(32)

export function verifiedTls(fingerprint = CERTIFICATE_SHA256): Record<string, string> {
  return { certPresented: '1', certVerified: 'SUCCESS', certRevoked: '0', certFingerprintSHA256: fingerprint }
}

export function thumbprintOf(fingerprintHex: string): string {
  const bytes = Uint8Array.from(fingerprintHex.match(/../g) ?? [], pair => Number.parseInt(pair, 16))
  return base64Url(bytes)
}

/** SSE の本文を、イベントの配列にする。 */
export async function readEvents(response: Response): Promise<{ event: string; data: Record<string, unknown> }[]> {
  const text = await response.text()
  return text.split('\n\n').filter(Boolean).map(block => {
    const event = /^event: (.*)$/m.exec(block)?.[1] ?? ''
    const data = /^data: (.*)$/m.exec(block)?.[1] ?? '{}'
    return { event, data: JSON.parse(data) as Record<string, unknown> }
  })
}
