import type { AuditEvent, ReserveRequest, ReserveResponse, SettleRequest, Stage } from '../../shared/contracts.ts'
import type { ApiEnv } from '../src/env.ts'
import { handle } from '../src/index.ts'

/**
 * API Worker のテストで使う、偽のバインディングと、トークンや DPoP proof を作る関数。
 * テストは Node.js で動かす。Cloudflare のサービスは呼ばない。
 */

export const ISSUER = 'https://auth.example.test'
export const AUDIENCE = 'https://rag-api.example.test'
export const API_HOST = 'rag-api.example.test'
export const MTLS_HOST = 'rag-api-mtls.example.test'
export const MODEL = '@cf/openai/gpt-oss-20b'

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
      const view = (operationId: string) => ({ operationId, state: 'settled' as const, reservedMicroUsd: 25_000, chargedMicroUsd: 0, stage: null })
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

export const USAGE = {
  judge: { prompt_tokens: 900, completion_tokens: 40 },
  answer: { prompt_tokens: 1000, completion_tokens: 200 },
}

/** Workers AI の代わり。モデルごとに、決まった形の応答を返す。 */
export class FakeAi {
  calls: { model: string; input: Record<string, unknown>; options: unknown }[] = []
  /** 判定の出力。呼ばれるたびに、先頭から 1 つずつ使う。最後の 1 つは使い続ける。 */
  judgments = ['SUFFICIENT']
  answerText = ['回答', 'です。', '[1]']
  /** 例外を投げさせる呼び出し。 */
  failOn: (kind: 'embed' | 'rerank' | 'judge' | 'answer') => boolean = () => false
  /** 応答を返さずに待たせる呼び出し。 */
  hangOn: (kind: 'embed' | 'rerank' | 'judge' | 'answer') => boolean = () => false
  /** 回答のストリームを、最初の断片のあとで失敗させる。 */
  breakStream = false

  run = async (model: string, input: Record<string, unknown>, options?: unknown): Promise<unknown> => {
    this.calls.push({ model, input, options })
    const kind = this.kindOf(model, input)
    if (this.failOn(kind)) throw new Error('Workers AI failed')
    if (this.hangOn(kind)) return new Promise(() => {})
    if (kind === 'embed') return { shape: [1, 1024], data: [Array<number>(1024).fill(0.01)] }
    if (kind === 'rerank') {
      const contexts = input.contexts as unknown[]
      return { response: contexts.map((_, id) => ({ id, score: 1 - id / 100 })).slice(0, input.top_k as number) }
    }
    if (kind === 'judge') {
      const text = this.judgments.length > 1 ? this.judgments.shift() : this.judgments[0]
      return { choices: [{ message: { content: text } }], usage: USAGE.judge }
    }
    if (input.stream !== true) return { choices: [{ message: { content: this.answerText.join('') } }], usage: USAGE.answer }
    const chunks = [
      ...this.answerText.map(text => ({ choices: [{ delta: { content: text } }] })),
      { choices: [], usage: USAGE.answer },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`)
    const broken = this.breakStream
    let position = 0
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (broken && position === 1) return controller.error(new Error('stream broke'))
        if (position < chunks.length) return controller.enqueue(encoder.encode(chunks[position++]))
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
  }

  private kindOf(model: string, input: Record<string, unknown>): 'embed' | 'rerank' | 'judge' | 'answer' {
    if (model === '@cf/baai/bge-m3') return 'embed'
    if (model === '@cf/baai/bge-reranker-base') return 'rerank'
    const system = (input.messages as { content: string }[])[0].content
    return system.includes('INSUFFICIENT') ? 'judge' : 'answer'
  }

  kinds(): string[] {
    return this.calls.map(call => this.kindOf(call.model, call.input))
  }
}

export interface Harness {
  env: ApiEnv
  quota: FakeQuota
  ai: FakeAi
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
      { name: 'docs', binding: 'DOCS', instructions: '' },
      { name: 'source', binding: 'SOURCE', instructions: '' },
      { name: 'tests', binding: 'TESTS', instructions: '' },
    ],
    CF_LLM_MODEL: MODEL,
    CF_JUDGE_MODEL: MODEL,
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
  return { env, quota, ai, audits, searches, hits, rate, replay }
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
