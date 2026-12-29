import type { ExecutionContext } from '@cloudflare/workers-types'
import { auditBudget, newEventId, newRequestId, sealAuditEvent } from '../../shared/audit.ts'
import { QUOTA, type AuditEvent, type AuditEventName, type Principal, type QuotaRpc, type SettleOutcome, type Stage } from '../../shared/contracts.ts'
import { actorRefOf, grantRefOf, keyedHash, ledgerOf } from '../../shared/pseudonym.ts'
import { assertPermitted, authorizerOf, hostRoleOf, type Authorizer, type HostRole } from './authorize.ts'
import type { ApiEnv } from './env.ts'
import { ApiError } from './errors.ts'
import { Meter, StopError } from './meter.ts'
import { LIMITS, PRICE_VERSION, assertWithinReservation, callLimits } from './prices.ts'
import { providersOf } from './rag/config.ts'
import { StageError } from './rag/errors.ts'
import { answerModelsOf } from './rag/llm.ts'
import { answer, type AnswerResult } from './rag/pipeline.ts'

/**
 * API Worker の入口。受け付けるのは `POST /rag` だけである。
 *
 * 費用のかからない検査から順に行い、どれかに失敗したら、そこで断る。
 * 1. ホスト名、パス、メソッド、本文の形式と大きさ
 * 2. 送信者（アクセストークン、DPoP か mTLS、権限）
 * 3. 利用者ごとの回数制限
 * 4. 本文の内容
 * 5. 予算の予約（台帳）
 * 予約できた質問だけが、検索と生成に進む。終わったら、かかった金額で精算する。
 */

/** 受付から、この時間までに終わらない質問は打ち切る。 */
const DEADLINE_MS = 45_000
/** 本文の大きさの上限。 */
const MAX_BODY_BYTES = 32 * 1024
/** 拒否の記録を、Worker の実行環境 1 つが 1 分に Queue へ送る件数の上限。 */
const REJECTIONS_PER_MINUTE = 60

type Waiter = Pick<ExecutionContext, 'waitUntil'>

interface Context {
  authorize: Authorizer | undefined
  origins: string[]
  /** 設定の誤り。`null` でなければ、質問を受け付けない。 */
  configError: string | null
  rejectionBudget: () => boolean
}

const contexts = new WeakMap<ApiEnv, Context>()

function contextOf(env: ApiEnv): Context {
  let context = contexts.get(env)
  if (context) return context
  let authorize: Authorizer | undefined
  let configError: string | null = null
  try {
    for (const name of ['PSEUDONYM_KEY', 'TYPESAFE_API_KEY', 'QUOTA', 'REPLAY', 'USER_RATE'] as const) {
      if (!env[name]) throw new Error(`${name} is not bound`)
    }
    if (providersOf(env.LLM_MODE).includes('claude') && !env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not bound')
    assertWithinReservation(answerModelsOf(env), env.RAG_INDEXES)
    authorize = authorizerOf(env)
  } catch (error) {
    configError = String(error)
    console.error(JSON.stringify({ event: 'api.misconfigured', message: configError }))
  }
  context = {
    authorize,
    origins: env.CORS_ORIGINS.split(',').map(origin => origin.trim()).filter(Boolean),
    configError,
    rejectionBudget: auditBudget(REJECTIONS_PER_MINUTE),
  }
  contexts.set(env, context)
  return context
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } })
}

function corsHeadersOf(context: Context, request: Request): Record<string, string> {
  const origin = request.headers.get('origin')
  // 許可したオリジンにだけ、CORS のヘッダーを返す。ほかのオリジンのページは、応答を読めない。
  if (!origin || !context.origins.includes(origin)) return {}
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'DPoP-Nonce, WWW-Authenticate, Retry-After, X-Request-ID', Vary: 'Origin' }
}

function withCommonHeaders(response: Response, requestId: string, cors: Record<string, string>): Response {
  const headers = new Headers(response.headers)
  headers.set('X-Request-ID', requestId)
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Strict-Transport-Security', 'max-age=86400')
  if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'no-store')
  for (const [name, value] of Object.entries(cors)) headers.set(name, value)
  return new Response(response.body, { status: response.status, headers })
}

type AuditFields = Partial<Omit<AuditEvent, 'event_id' | 'ts' | 'source' | 'seq' | 'event' | 'hash'>>

/**
 * 記録を Workers Logs に出し、監査用の Queue に送る。質問、回答、トークン、IP アドレスは書かない。
 * `limited` が true の記録は、Queue に送る件数を抑える。
 */
async function record(env: ApiEnv, context: Context, event: AuditEventName, fields: AuditFields, limited: boolean): Promise<void> {
  const sealed = await sealAuditEvent({
    event_id: newEventId(),
    ts: new Date().toISOString(),
    source: 'api',
    seq: 0,
    event,
    release: env.CF_VERSION_METADATA?.id || undefined,
    index_generation: env.INDEX_GENERATION || undefined,
    ...fields,
  })
  console.log(JSON.stringify(sealed))
  if (!env.AUDIT_QUEUE || (limited && !context.rejectionBudget())) return
  try {
    await env.AUDIT_QUEUE.send(sealed)
  } catch (error) {
    console.error(JSON.stringify({ event: 'audit.send_failed', event_id: sealed.event_id, message: String(error) }))
  }
}

async function readBody(request: Request): Promise<string> {
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    // Content-Length のない本文も、読みながら大きさを確かめる。
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {})
      throw new ApiError(413, 'payload_too_large', 'body_too_large')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new ApiError(400, 'invalid_request', 'body_not_utf8')
  }
}

function parseBody(text: string): { query: string; stream: boolean } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ApiError(400, 'invalid_request', 'body_not_json')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError(400, 'invalid_request', 'body_not_object')
  const { query, stream, ...unknownFields } = parsed as Record<string, unknown>
  if (Object.keys(unknownFields).length) throw new ApiError(400, 'invalid_request', 'unknown_field')
  if (typeof query !== 'string' || !query.trim() || query.length > LIMITS.queryChars) throw new ApiError(400, 'invalid_request', 'invalid_query')
  if (stream !== undefined && typeof stream !== 'boolean') throw new ApiError(400, 'invalid_request', 'invalid_stream')
  return { query, stream: stream === true }
}

interface Failure {
  status: number
  code: string
  outcome: SettleOutcome
  reason: string
}

function failureOf(error: unknown): Failure {
  if (error instanceof StopError) {
    if (error.reason === 'deadline') return { status: 504, code: 'deadline_exceeded', outcome: 'failed', reason: 'deadline' }
    if (error.reason === 'client_disconnected') return { status: 499, code: 'client_closed_request', outcome: 'aborted', reason: 'client_disconnected' }
    if (error.reason === 'checkpoint_refused') return { status: 503, code: 'temporarily_unavailable', outcome: 'failed', reason: `checkpoint:${error.detail}` }
    return { status: 500, code: 'internal_error', outcome: 'failed', reason: error.reason }
  }
  if (error instanceof StageError) return { status: 503, code: 'temporarily_unavailable', outcome: 'failed', reason: `${error.stage}:${error.reason}` }
  // モデルか Vectorize の呼び出しが失敗した。メッセージは Workers Logs にだけ残す。
  console.error(JSON.stringify({ event: 'api.upstream_error', message: String(error).slice(0, 300) }))
  return { status: 503, code: 'temporarily_unavailable', outcome: 'failed', reason: 'upstream_error' }
}

/** 回答ができたときに、JSON の応答と SSE の `result` イベントで返す内容。 */
function bodyOf({ answer, provider, complexity, indexes, sources }: AnswerResult, operationId: string): Record<string, unknown> {
  return { answer, provider, complexity, indexes, sources, operation_id: operationId }
}

interface Finish {
  outcome: string
  reason?: string
  status: number
  stage?: Stage | null
  firstDeliveryMs?: number
}

async function rag(request: Request, env: ApiEnv, context: Context, role: HostRole, requestId: string, receivedAt: number, waiter: Waiter | undefined): Promise<Response> {
  const defer = (work: Promise<unknown>) => (waiter ? waiter.waitUntil(work) : work)

  // 1. 本文の形式と大きさ。ここまでは、送信者を確かめなくても分かる。
  const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') throw new ApiError(415, 'unsupported_media_type', 'content_type')
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large', 'body_too_large')
  if (context.configError !== null || !context.authorize) throw new ApiError(503, 'temporarily_unavailable', 'misconfigured')

  // 2. 送信者。
  let principal: Principal
  try {
    principal = await context.authorize(request, role)
  } catch (error) {
    if (error instanceof ApiError) await defer(record(env, context, 'api.rejected', { request_id: requestId, reason: error.reason, binding: role, http_status: error.status }, true))
    throw error
  }
  const actorRef = await actorRefOf(env.PSEUDONYM_KEY, principal.subject)
  const who: AuditFields = { request_id: requestId, actor_ref: actorRef, grant_ref: await grantRefOf(principal.tokenId), client_id: principal.clientId, binding: principal.binding }
  const reject = async (error: ApiError): Promise<never> => {
    await defer(record(env, context, 'api.rejected', { ...who, reason: error.reason, http_status: error.status }, true))
    throw error
  }
  try {
    assertPermitted(principal)
  } catch (error) {
    if (error instanceof ApiError) await reject(error)
    throw error
  }

  // 3. 利用者ごとの回数制限。
  const { success } = await env.USER_RATE!.limit({ key: actorRef })
  if (!success) await reject(new ApiError(429, 'rate_limited', 'rate_limited', { 'Retry-After': '60' }))

  // 4. 本文の内容。
  const { query, stream } = parseBody(await readBody(request))
  const idempotencyKey = request.headers.get('idempotency-key') ?? crypto.randomUUID()
  if (!/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) throw new ApiError(400, 'invalid_request', 'invalid_idempotency_key')

  // 5. 予算の予約。同じ利用者の質問は、いつも同じ台帳に届く。
  const ledger = await ledgerOf(env.PSEUDONYM_KEY, principal.subject)
  const quota = env.QUOTA!.get(env.QUOTA!.idFromName(`ledger-${ledger}`)) as unknown as QuotaRpc
  const finish = (result: Finish, extra: AuditFields = {}) => defer(record(env, context, 'api.finished', {
    ...who,
    outcome: result.outcome,
    reason: result.reason,
    http_status: result.status,
    stage: result.stage ?? undefined,
    elapsed_ms: Date.now() - receivedAt,
    first_delivery_ms: result.firstDeliveryMs,
    price_version: PRICE_VERSION,
    ...extra,
  }, false))

  let operationId: string
  try {
    const reservation = await quota.reserve({
      ledger,
      // 利用者、所属先、クライアント、操作、Idempotency-Key が同じなら、同じ質問として扱う。
      operationKey: await keyedHash(env.PSEUDONYM_KEY, 'operation', principal.subject, principal.tenant, principal.clientId, 'POST /rag', idempotencyKey),
      inputHash: await keyedHash(env.PSEUDONYM_KEY, 'input', query, String(stream)),
      actorRef,
      requestId,
      amountMicroUsd: QUOTA.reservationMicroUsd,
      priceVersion: PRICE_VERSION,
    })
    if (reservation.outcome === 'duplicate') {
      await finish({ outcome: 'duplicate', status: 409 }, { operation_id: reservation.operationId })
      // 同じ質問を、もう一度は実行しない。元の質問の ID と状態を返す。
      throw new ApiError(409, 'duplicate_request', 'duplicate', {}, { operation_id: reservation.operationId, state: reservation.state, same_input: reservation.sameInput })
    }
    if (reservation.outcome === 'limited') {
      await finish({ outcome: 'limited', reason: reservation.limit, status: 429 })
      const retry: Record<string, string> = reservation.retryAfterSeconds === null ? {} : { 'Retry-After': String(reservation.retryAfterSeconds) }
      throw new ApiError(429, 'limit_reached', reservation.limit, retry, { limit: reservation.limit })
    }
    if (reservation.outcome === 'stopped') {
      await finish({ outcome: 'stopped', reason: reservation.reason, status: 503 })
      throw new ApiError(503, 'temporarily_unavailable', `stopped:${reservation.reason}`)
    }
    operationId = reservation.operationId
    const { started } = await quota.start(operationId)
    if (!started) {
      await finish({ outcome: 'failed', reason: 'start_refused', status: 503 }, { operation_id: operationId })
      throw new ApiError(503, 'temporarily_unavailable', 'start_refused')
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    // 台帳に届かないときは、予算を確かめられないので、質問を実行しない。
    console.error(JSON.stringify({ event: 'api.ledger_unreachable', request_id: requestId, message: String(error) }))
    await finish({ outcome: 'failed', reason: 'ledger_unreachable', status: 503 })
    throw new ApiError(503, 'temporarily_unavailable', 'ledger_unreachable', { 'Retry-After': '5' })
  }

  // 6. 検索と生成。
  let disconnected = false
  const deadline = receivedAt + DEADLINE_MS
  const permitted = env.RAG_INDEXES.filter(index => principal.indexes.includes(index.name))
  const meter = new Meter({ quota, operationId, deadline, aborted: () => disconnected || request.signal?.aborted === true, limits: callLimits(permitted.length) })

  /** かかった金額を台帳に記録し、結果を記録する。 */
  const settle = async (result: Finish): Promise<void> => {
    const total = meter.total()
    try {
      if (total.certain) {
        await quota.settle({ operationId, amountMicroUsd: total.microUsd, outcome: result.outcome as SettleOutcome, reason: result.reason })
      } else {
        // 結果を受け取れなかった呼び出しがある。払い戻さず、予約した金額を確保したままにする。
        await quota.markUnknown(operationId, `${total.lastStage}:${result.reason ?? 'unknown'}`)
      }
    } catch (error) {
      // 精算を記録できなかった質問は、台帳が、費用が不明の質問として扱う。
      console.error(JSON.stringify({ event: 'api.settle_failed', request_id: requestId, operation_id: operationId, message: String(error) }))
    }
    await finish({ ...result, stage: result.outcome === 'completed' || result.outcome === 'insufficient' ? undefined : total.lastStage }, {
      operation_id: operationId,
      amount_microusd: total.certain ? total.microUsd : undefined,
      model: total.lastModel ?? undefined,
    })
  }

  if (!stream) {
    try {
      const result = await answer({ env, meter }, query, permitted)
      await settle({ outcome: result.outcome, status: 200, firstDeliveryMs: Date.now() - receivedAt })
      return json(200, bodyOf(result, operationId))
    } catch (error) {
      const failure = failureOf(error)
      await settle(failure)
      throw new ApiError(failure.status, failure.code, failure.reason, {}, { operation_id: operationId })
    }
  }

  // 応答を返し始めたあとは HTTP ステータスを変えられない。そこで、最初の断片ができるまでは応答を返さず、それまでの失敗は HTTP ステータスで伝える。
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const encoder = new TextEncoder()
  const send = (event: string, data: unknown, withinMs: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // 利用者が読まなくなったときに、待ち続けないようにする。
    const timeout = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error('write timed out')), Math.max(withinMs, 0))
    })
    return Promise.race([writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)), timeout])
      .catch(() => {
        disconnected = true
        throw new StopError('client_disconnected', 'generate')
      })
      .finally(() => clearTimeout(timer))
  }
  let firstDeliveryMs: number | undefined
  const ready = Promise.withResolvers<void>()
  const work = (async () => {
    try {
      const result = await answer({ env, meter }, query, permitted, text => {
        if (firstDeliveryMs === undefined) {
          firstDeliveryMs = Date.now() - receivedAt
          ready.resolve()
        }
        return send('delta', { text }, deadline - Date.now())
      })
      await settle({ outcome: result.outcome, status: 200, firstDeliveryMs })
      // result は、正常に終わったときにだけ送る。
      await send('result', bodyOf(result, operationId), 5_000).catch(() => {})
    } catch (error) {
      const failure = failureOf(error)
      await settle({ ...failure, status: firstDeliveryMs === undefined ? failure.status : 200, firstDeliveryMs })
      if (firstDeliveryMs === undefined) {
        ready.reject(new ApiError(failure.status, failure.code, failure.reason, {}, { operation_id: operationId }))
        void writer.abort().catch(() => {})
        return
      }
      await send('error', { error: failure.code, operation_id: operationId, request_id: requestId }, 5_000).catch(() => {})
    }
    await writer.close().catch(() => {})
  })()
  defer(work)
  await ready.promise
  return new Response(readable, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } })
}

export async function handle(request: Request, env: ApiEnv, waiter?: Waiter): Promise<Response> {
  const requestId = newRequestId()
  const receivedAt = Date.now()
  const context = contextOf(env)
  const url = new URL(request.url)
  const role = hostRoleOf(env, url.hostname)
  const cors = role === 'dpop' ? corsHeadersOf(context, request) : {}
  let response: Response
  try {
    if (!role || url.pathname !== '/rag') throw new ApiError(404, 'not_found', 'not_found')
    if (request.method === 'OPTIONS' && role === 'dpop') {
      if (!cors['Access-Control-Allow-Origin']) throw new ApiError(403, 'origin_not_allowed', 'origin_not_allowed')
      response = new Response(null, { status: 204, headers: { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, DPoP, Content-Type, Idempotency-Key', 'Access-Control-Max-Age': '600' } })
    } else {
      if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'method_not_allowed', { Allow: 'POST' })
      response = await rag(request, env, context, role, requestId, receivedAt, waiter)
    }
  } catch (error) {
    if (!(error instanceof ApiError)) console.error(JSON.stringify({ event: 'api.unexpected_error', request_id: requestId, message: String(error).slice(0, 300) }))
    const failure = error instanceof ApiError ? error : new ApiError(500, 'internal_error', 'unexpected_error')
    // 応答には、エラーの種類だけを書く。内部の理由は Workers Logs に残す。
    console.log(JSON.stringify({ event: 'api.refused', request_id: requestId, status: failure.status, reason: failure.reason }))
    response = json(failure.status, { error: failure.code, request_id: requestId, ...failure.detail }, failure.headers)
  }
  return withCommonHeaders(response, requestId, cors)
}

export default {
  fetch(request: Request, env: ApiEnv, ctx: ExecutionContext): Promise<Response> {
    return handle(request, env, ctx)
  },
}
