import { RAG_SCOPES } from '../../shared/contracts.ts'
import { createDpopProof, generateDpopKey, type DpopKey } from './dpop.ts'

/**
 * 定期試験。アプリと同じ手順で、トークンの取得から回答の受け取りまでを確かめる。
 *
 * 1. 認可サーバーから、DPoP の鍵に結び付いたアクセストークンを受け取る（Client Credentials）。
 * 2. そのトークンと proof を付けて、API に決まった質問を送る。
 * 3. JSON の応答なら `answer` があること、SSE の応答なら `result` イベントが届くことを確かめる。
 */

export type ProbeMode = 'json' | 'sse'

/** 試験が止まった段階。`token` はトークンの取得、`api` は API の呼び出し、`answer` は回答の内容である。 */
export type ProbeStage = 'token' | 'api' | 'answer'

export interface ProbeConfig {
  issuer: string
  apiUrl: string
  apiAudience: string
  clientId: string
  clientSecret: string
  /** 試験で送る質問。 */
  query: string
}

export interface ProbeDeps {
  /** HTTP の呼び出し。テストでは、決まった応答を返すものに差し替える。 */
  fetch(url: string, init: RequestInit): Promise<Response>
  /** 試験の全体を打ち切るまでの時間（ミリ秒）。 */
  timeoutMs: number
}

export interface ProbeResult {
  mode: ProbeMode
  ok: boolean
  /**
   * 最後に受け取った応答の HTTP ステータス。トークンの段階では認可サーバーの応答、そのあとの段階では API の応答の値である。
   * その段階の応答を受け取る前に止まったときは `null`。
   */
  httpStatus: number | null
  elapsedMs: number
  /** 失敗したときに、止まった段階と理由のコード。成功したときは `null`。 */
  stage: ProbeStage | null
  reason: string | null
}

type Send = (url: string, init: RequestInit) => Promise<Response>

/**
 * 試験用のクライアントに求める権限。質問する権限と、すべての種類の資料を検索する権限である。
 * 種類を 1 つに決めておくと、その種類が `rag.config.ts` にないとき、API が 403 を返して試験が失敗する。
 */
const PROBE_SCOPE = RAG_SCOPES.join(' ')

/** 応答の本文から理由のコードとして受け取る形。これに合わない値は、記録にも通知にも入れない。 */
const ERROR_CODE = /^[a-z0-9_]{1,40}$/

class ProbeFailure extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

export async function runProbe(config: ProbeConfig, mode: ProbeMode, deps: ProbeDeps): Promise<ProbeResult> {
  const startedAt = Date.now()
  // トークンの取得から回答の終わりまでを、1 つの制限時間で打ち切る。
  const signal = AbortSignal.timeout(deps.timeoutMs)
  let stage: ProbeStage = 'token'
  let httpStatus: number | null = null
  const send: Send = async (url, init) => {
    const response = await deps.fetch(url, { ...init, signal })
    httpStatus = response.status
    return response
  }

  try {
    const key = await generateDpopKey()
    const accessToken = await requestToken(config, key, send)
    stage = 'api'
    // ここからは、API の応答の HTTP ステータスだけを残す。
    httpStatus = null
    const response = await callApi(config, mode, key, accessToken, send)
    stage = 'answer'
    if (mode === 'sse') await expectResultEvent(response)
    else await expectAnswer(response)
    return { mode, ok: true, httpStatus, elapsedMs: Date.now() - startedAt, stage: null, reason: null }
  } catch (error) {
    // 制限時間を過ぎたあとの失敗は、どの形で現れても時間切れとして扱う。
    const reason = signal.aborted ? 'timeout' : error instanceof ProbeFailure ? error.reason : 'network_error'
    return { mode, ok: false, httpStatus, elapsedMs: Date.now() - startedAt, stage, reason }
  }
}

/** `application/x-www-form-urlencoded` の形に符号化する。クライアント ID とシークレットを Basic 認証で送るときの決まりである（RFC 6749 §2.3.1）。 */
export function formEncode(value: string): string {
  return new URLSearchParams({ value }).toString().slice('value='.length)
}

/** 応答の本文を JSON のオブジェクトとして読む。読めないときは `null` を返す。 */
async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : null
  } catch {
    return null
  }
}

function errorCodeOf(body: Record<string, unknown> | null): string | undefined {
  return typeof body?.error === 'string' && ERROR_CODE.test(body.error) ? body.error : undefined
}

async function requestToken(config: ProbeConfig, key: DpopKey, send: Send): Promise<string> {
  const url = `${config.issuer}/token`
  const attempt = async (nonce?: string) => {
    const response = await send(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${formEncode(config.clientId)}:${formEncode(config.clientSecret)}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        DPoP: await createDpopProof(key, { htm: 'POST', htu: url, nonce }),
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: PROBE_SCOPE, audience: config.apiAudience }).toString(),
    })
    return { response, body: await readJson(response) }
  }

  let { response, body } = await attempt()
  const nonce = response.headers.get('DPoP-Nonce')
  // 認可サーバーが nonce を求めたときは、その値を入れた proof で 1 回だけ送り直す。
  if ((response.status === 400 || response.status === 401) && nonce && body?.error === 'use_dpop_nonce') {
    ({ response, body } = await attempt(nonce))
  }
  if (response.status !== 200) throw new ProbeFailure(errorCodeOf(body) ?? `http_${response.status}`)
  if (typeof body?.access_token !== 'string' || body.access_token === '') throw new ProbeFailure('invalid_response')
  // 鍵に結び付いていないトークンは、API が受け付けない。
  if (typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'dpop') throw new ProbeFailure('token_type_not_dpop')
  return body.access_token
}

async function callApi(config: ProbeConfig, mode: ProbeMode, key: DpopKey, accessToken: string, send: Send): Promise<Response> {
  // 送り直すときも同じ質問として扱われるように、キーは 1 回だけ作る。
  const idempotencyKey = crypto.randomUUID()
  const attempt = async (nonce?: string) => send(config.apiUrl, {
    method: 'POST',
    headers: {
      Authorization: `DPoP ${accessToken}`,
      DPoP: await createDpopProof(key, { htm: 'POST', htu: config.apiUrl, accessToken, nonce }),
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ query: config.query, stream: mode === 'sse' }),
  })

  let response = await attempt()
  const nonce = response.headers.get('DPoP-Nonce')
  // API が nonce を求めたときも、1 回だけ送り直す。認可サーバーの nonce とは別の値である。
  if (response.status === 401 && nonce) {
    await response.body?.cancel()
    response = await attempt(nonce)
  }
  if (response.status !== 200) throw new ProbeFailure(errorCodeOf(await readJson(response)) ?? `http_${response.status}`)
  return response
}

async function expectAnswer(response: Response): Promise<void> {
  const body = await readJson(response)
  if (typeof body?.answer !== 'string') throw new ProbeFailure('no_answer')
}

/**
 * SSE の応答を読み、`result` イベントが届くことを確かめる。
 * `error` イベントが届いたときと、どちらも届かずに応答が終わったときは、失敗として扱う。
 */
async function expectResultEvent(response: Response): Promise<void> {
  if (!response.body) throw new ProbeFailure('sse_incomplete')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  let event = ''
  let data = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) throw new ProbeFailure('sse_incomplete')
      buffered += value
      const lines = buffered.split('\n')
      // 最後の要素は、まだ行の終わりが届いていない部分である。
      buffered = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data += line.slice(5).trim()
        // 空行で、イベント 1 つが終わる。
        else if (line === '') {
          if (event === 'result') return
          if (event === 'error') throw new ProbeFailure(sseErrorCodeOf(data) ?? 'sse_error')
          event = ''
          data = ''
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function sseErrorCodeOf(data: string): string | undefined {
  try {
    const body: unknown = JSON.parse(data)
    return typeof body === 'object' && body !== null ? errorCodeOf(body as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}
