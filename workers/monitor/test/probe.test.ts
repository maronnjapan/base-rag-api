import { describe, expect, it } from 'vitest'
import { RAG_SCOPES } from '../../shared/contracts.ts'
import { base64Url } from '../src/dpop.ts'
import { formEncode, runProbe, type ProbeConfig, type ProbeMode } from '../src/probe.ts'

const config: ProbeConfig = {
  issuer: 'https://auth.example.com',
  apiUrl: 'https://rag-api.example.com/rag',
  apiAudience: 'https://rag-api.example.com',
  clientId: 'rag-monitor',
  clientSecret: 's3cret/+ value:1',
  query: '導入の手順を教えてください。',
}
const TOKEN_URL = 'https://auth.example.com/token'
const ACCESS_TOKEN = 'eyJhbGciOiJFUzI1NiJ9.access.token'

interface Call {
  url: string
  init: RequestInit
  headers: Headers
  /** リクエストに付いていた DPoP proof のヘッダーとクレーム。 */
  proof: { header: Record<string, unknown>; claims: Record<string, unknown>; raw: string }
}

type Responder = (call: Call) => Response | Promise<Response>

const bytesOf = (part: string) => Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
const decodePart = (part: string) => JSON.parse(new TextDecoder().decode(bytesOf(part))) as Record<string, unknown>

/**
 * 認可サーバーと API の代わり。URL ごとに、応答を返す関数を順に並べて渡す。
 * 並べた数より多く呼ばれたときと、知らない URL が呼ばれたときは、テストを失敗させる。
 */
function fakeServers(routes: Record<string, Responder[]>) {
  const calls: Call[] = []
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers)
    const raw = headers.get('DPoP') ?? ''
    const [header, claims] = raw.split('.')
    const call: Call = { url, init, headers, proof: { header: decodePart(header), claims: decodePart(claims), raw } }
    calls.push(call)
    const respond = routes[url]?.shift()
    if (!respond) throw new Error(`unexpected request to ${url}`)
    return respond(call)
  }
  return { calls, fetch }
}

const tokenIssued: Responder = () => Response.json({ access_token: ACCESS_TOKEN, token_type: 'DPoP', expires_in: 300 })
const answered: Responder = () => Response.json({ answer: '手順は次のとおりです。', indexes: ['docs'], sources: [], operation_id: 'op_922b' })

/** 断片に分けて送られる SSE の応答。 */
function sse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}

function probe(mode: ProbeMode, routes: Record<string, Responder[]>, timeoutMs = 5_000) {
  const servers = fakeServers(routes)
  return { ...servers, result: runProbe(config, mode, { fetch: servers.fetch, timeoutMs }) }
}

async function verifySignature(call: Call): Promise<boolean> {
  const [header, payload, signature] = call.proof.raw.split('.')
  const key = await crypto.subtle.importKey('jwk', call.proof.header.jwk as JsonWebKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, bytesOf(signature), new TextEncoder().encode(`${header}.${payload}`))
}

describe('JSON の応答での試験', () => {
  it('トークンを受け取り、質問を送って、回答を確かめる', async () => {
    const { calls, result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [answered] })

    expect(await result).toMatchObject({ mode: 'json', ok: true, httpStatus: 200, stage: null, reason: null })
    expect((await result).elapsedMs).toBeGreaterThanOrEqual(0)
    expect(calls.map(call => call.url)).toEqual([TOKEN_URL, config.apiUrl])
  })

  it('トークンは、Client Credentials と DPoP proof で求める', async () => {
    const { calls, result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [answered] })
    await result
    const [token] = calls

    expect(token.init.method).toBe('POST')
    expect(token.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded')
    expect(Object.fromEntries(new URLSearchParams(token.init.body as string))).toEqual({
      grant_type: 'client_credentials',
      // 資料の種類を増やしても、検索できる種類が足りずに 403 になることがないように、すべての権限を求める。
      scope: RAG_SCOPES.join(' '),
      audience: 'https://rag-api.example.com',
    })

    // クライアント ID とシークレットは、フォームの形に符号化してから Basic 認証で送る。
    const [scheme, credentials] = (token.headers.get('Authorization') ?? '').split(' ')
    expect(scheme).toBe('Basic')
    expect(atob(credentials)).toBe('rag-monitor:s3cret%2F%2B+value%3A1')
    const [id, secret] = atob(credentials).split(':').map(part => decodeURIComponent(part.replaceAll('+', '%20')))
    expect([id, secret]).toEqual([config.clientId, config.clientSecret])

    expect(token.proof.header).toMatchObject({ typ: 'dpop+jwt', alg: 'ES256' })
    expect(token.proof.claims).toMatchObject({ htm: 'POST', htu: TOKEN_URL })
    expect(token.proof.claims).not.toHaveProperty('ath')
    expect(token.proof.claims).not.toHaveProperty('nonce')
    expect(await verifySignature(token)).toBe(true)
    expect(token.init.signal).toBeInstanceOf(AbortSignal)
  })

  it('質問は、受け取ったトークンと、そのトークンに結び付けた proof を付けて送る', async () => {
    const { calls, result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [answered] })
    await result
    const [token, api] = calls

    expect(api.init.method).toBe('POST')
    expect(api.headers.get('Authorization')).toBe(`DPoP ${ACCESS_TOKEN}`)
    expect(api.headers.get('Content-Type')).toBe('application/json')
    expect(api.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(JSON.parse(api.init.body as string)).toEqual({ query: config.query, stream: false })

    const ath = base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ACCESS_TOKEN)))
    expect(api.proof.claims).toMatchObject({ htm: 'POST', htu: config.apiUrl, ath })
    expect(await verifySignature(api)).toBe(true)
    // 2 つの proof は同じ鍵で署名し、jti は変える。
    expect(api.proof.header.jwk).toEqual(token.proof.header.jwk)
    expect(api.proof.claims.jti).not.toBe(token.proof.claims.jti)
  })
})

describe('SSE の応答での試験', () => {
  it('result イベントが届けば成功とする', async () => {
    const { calls, result } = probe('sse', {
      [TOKEN_URL]: [tokenIssued],
      // 行の途中で断片が切れていても読める。
      [config.apiUrl]: [() => sse(['event: delta\ndata: {"text":"手順は"}\n\n', 'event: del', 'ta\ndata: {"text":"次のとおりです。"}\n\nevent: result\nda', 'ta: {"answer":"手順は次のとおりです。"}\n', '\n'])],
    })

    expect(await result).toMatchObject({ mode: 'sse', ok: true, httpStatus: 200, stage: null, reason: null })
    expect(JSON.parse(calls[1].init.body as string)).toEqual({ query: config.query, stream: true })
  })

  it('行の終わりが CRLF でも読める', async () => {
    const { result } = probe('sse', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [() => sse(['event: result\r\ndata: {"answer":"a"}\r\n\r\n'])] })

    expect(await result).toMatchObject({ ok: true })
  })

  it('error イベントが届いたら失敗とし、理由のコードを残す', async () => {
    const { result } = probe('sse', {
      [TOKEN_URL]: [tokenIssued],
      [config.apiUrl]: [() => sse(['event: delta\ndata: {"text":"手順は"}\n\n', 'event: error\ndata: {"error":"upstream_failed","operation_id":"op_922b"}\n\n'])],
    })

    expect(await result).toMatchObject({ mode: 'sse', ok: false, httpStatus: 200, stage: 'answer', reason: 'upstream_failed' })
  })

  it('error イベントの内容を読めないときは、決まった理由を残す', async () => {
    const { result } = probe('sse', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [() => sse(['event: error\ndata: not json\n\n'])] })

    expect(await result).toMatchObject({ ok: false, stage: 'answer', reason: 'sse_error' })
  })

  it('result も error も届かずに応答が終わったら、失敗とする', async () => {
    const { result } = probe('sse', {
      [TOKEN_URL]: [tokenIssued],
      // 最後のイベントは、終わりを示す空行の前で切れている。
      [config.apiUrl]: [() => sse(['event: delta\ndata: {"text":"手順は"}\n\n', 'event: result\ndata: {"answer":"手順は'])],
    })

    expect(await result).toMatchObject({ ok: false, httpStatus: 200, stage: 'answer', reason: 'sse_incomplete' })
  })
})

describe('nonce を求められたとき', () => {
  const nonceRequired = (status: number): Responder => () => Response.json({ error: 'use_dpop_nonce' }, { status, headers: { 'DPoP-Nonce': 'auth-nonce-1' } })

  it.each([400, 401])('認可サーバーが %i で nonce を求めたら、その値を入れた proof で 1 回だけ送り直す', async status => {
    const { calls, result } = probe('json', { [TOKEN_URL]: [nonceRequired(status), tokenIssued], [config.apiUrl]: [answered] })

    expect(await result).toMatchObject({ ok: true, httpStatus: 200 })
    expect(calls.map(call => call.url)).toEqual([TOKEN_URL, TOKEN_URL, config.apiUrl])
    expect(calls[0].proof.claims).not.toHaveProperty('nonce')
    expect(calls[1].proof.claims).toMatchObject({ nonce: 'auth-nonce-1', htm: 'POST', htu: TOKEN_URL })
    expect(calls[1].proof.claims.jti).not.toBe(calls[0].proof.claims.jti)
    expect(await verifySignature(calls[1])).toBe(true)
    // API には、認可サーバーの nonce を持ち込まない。
    expect(calls[2].proof.claims).not.toHaveProperty('nonce')
  })

  it('送り直しても nonce を求められたら、失敗とする', async () => {
    const { calls, result } = probe('json', { [TOKEN_URL]: [nonceRequired(400), nonceRequired(400)], [config.apiUrl]: [answered] })

    expect(await result).toMatchObject({ ok: false, httpStatus: 400, stage: 'token', reason: 'use_dpop_nonce' })
    expect(calls).toHaveLength(2)
  })

  it('DPoP-Nonce ヘッダーがない拒否では、送り直さない', async () => {
    const { calls, result } = probe('json', { [TOKEN_URL]: [() => Response.json({ error: 'use_dpop_nonce' }, { status: 400 })] })

    expect(await result).toMatchObject({ ok: false, stage: 'token', reason: 'use_dpop_nonce' })
    expect(calls).toHaveLength(1)
  })

  it('API が 401 で nonce を求めたら、同じ質問として 1 回だけ送り直す', async () => {
    const challenge: Responder = () => Response.json({ error: 'invalid_dpop_proof' }, { status: 401, headers: { 'DPoP-Nonce': 'api-nonce-1', 'WWW-Authenticate': 'DPoP error="use_dpop_nonce"' } })
    const { calls, result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [challenge, answered] })

    expect(await result).toMatchObject({ ok: true, httpStatus: 200 })
    const [, first, second] = calls
    expect(first.proof.claims).not.toHaveProperty('nonce')
    expect(second.proof.claims).toMatchObject({ nonce: 'api-nonce-1', htm: 'POST', htu: config.apiUrl })
    expect(second.proof.claims.ath).toBe(first.proof.claims.ath)
    expect(second.proof.claims.jti).not.toBe(first.proof.claims.jti)
    expect(second.headers.get('Idempotency-Key')).toBe(first.headers.get('Idempotency-Key'))
    expect(second.headers.get('Authorization')).toBe(`DPoP ${ACCESS_TOKEN}`)
  })

  it('API が送り直しのあとも 401 を返したら、失敗とする', async () => {
    const challenge: Responder = () => Response.json({ error: 'invalid_dpop_proof' }, { status: 401, headers: { 'DPoP-Nonce': 'api-nonce-1' } })
    const { calls, result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [challenge, challenge] })

    expect(await result).toMatchObject({ ok: false, httpStatus: 401, stage: 'api', reason: 'invalid_dpop_proof' })
    expect(calls).toHaveLength(3)
  })
})

describe('試験が失敗したとき', () => {
  it('クライアント認証に失敗したら、トークンの段階で止まったと記録する', async () => {
    const { calls, result } = probe('json', { [TOKEN_URL]: [() => Response.json({ error: 'invalid_client', error_description: 'Client authentication failed' }, { status: 401 })] })

    expect(await result).toMatchObject({ mode: 'json', ok: false, httpStatus: 401, stage: 'token', reason: 'invalid_client' })
    expect(calls).toHaveLength(1)
  })

  it('認可サーバーが JSON ではないエラーを返したら、HTTP ステータスを理由にする', async () => {
    const { result } = probe('json', { [TOKEN_URL]: [() => new Response('<html>Bad Gateway</html>', { status: 502 })] })

    expect(await result).toMatchObject({ ok: false, httpStatus: 502, stage: 'token', reason: 'http_502' })
  })

  it('応答にアクセストークンがなければ、失敗とする', async () => {
    const { result } = probe('json', { [TOKEN_URL]: [() => Response.json({ token_type: 'DPoP' })] })

    expect(await result).toMatchObject({ ok: false, httpStatus: 200, stage: 'token', reason: 'invalid_response' })
  })

  it('鍵に結び付いていないトークンが返ったら、API を呼ばずに失敗とする', async () => {
    const { calls, result } = probe('json', { [TOKEN_URL]: [() => Response.json({ access_token: ACCESS_TOKEN, token_type: 'Bearer' })] })

    expect(await result).toMatchObject({ ok: false, httpStatus: 200, stage: 'token', reason: 'token_type_not_dpop' })
    expect(calls).toHaveLength(1)
  })

  it('API がエラーを返したら、API の段階で止まったと記録し、応答のコードを理由にする', async () => {
    const { result } = probe('json', {
      [TOKEN_URL]: [tokenIssued],
      [config.apiUrl]: [() => Response.json({ error: 'temporarily_unavailable', request_id: 'req_7f12' }, { status: 503 })],
    })

    expect(await result).toMatchObject({ ok: false, httpStatus: 503, stage: 'api', reason: 'temporarily_unavailable' })
  })

  it('SSE を求めた質問で API がエラーを返したときも、API の段階で止まったと記録する', async () => {
    const { result } = probe('sse', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [() => new Response('upstream timeout', { status: 504 })] })

    expect(await result).toMatchObject({ mode: 'sse', ok: false, httpStatus: 504, stage: 'api', reason: 'http_504' })
  })

  it('コードの形をしていない値は、理由に入れない', async () => {
    const { result } = probe('json', {
      [TOKEN_URL]: [tokenIssued],
      [config.apiUrl]: [() => Response.json({ error: 'Internal error for user alice@example.com' }, { status: 500 })],
    })

    expect(await result).toMatchObject({ ok: false, stage: 'api', reason: 'http_500' })
  })

  it('200 の応答に answer がなければ、回答の段階で止まったと記録する', async () => {
    const { result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [() => Response.json({ sources: [] })] })

    expect(await result).toMatchObject({ ok: false, httpStatus: 200, stage: 'answer', reason: 'no_answer' })
  })

  it('200 の応答が JSON として読めなければ、回答の段階で止まったと記録する', async () => {
    const { result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [() => new Response('not json')] })

    expect(await result).toMatchObject({ ok: false, httpStatus: 200, stage: 'answer', reason: 'no_answer' })
  })

  it('認可サーバーにつながらなければ、応答なしで失敗とする', async () => {
    const { result } = probe('json', { [TOKEN_URL]: [() => { throw new TypeError('connection refused') }] })

    expect(await result).toMatchObject({ ok: false, httpStatus: null, stage: 'token', reason: 'network_error' })
  })

  it('API につながらなければ、API の段階で止まったと記録する', async () => {
    const { result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [() => { throw new TypeError('connection reset') }] })

    // トークンを受け取ったときの 200 は残さない。
    expect(await result).toMatchObject({ ok: false, httpStatus: null, stage: 'api', reason: 'network_error' })
  })

  it('制限時間のうちに終わらなければ、打ち切って時間切れと記録する', async () => {
    const never: Responder = call => new Promise<Response>((_, reject) => {
      call.init.signal?.addEventListener('abort', () => reject(call.init.signal?.reason))
    })
    const { result } = probe('json', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [never] }, 30)

    expect(await result).toMatchObject({ ok: false, httpStatus: null, stage: 'api', reason: 'timeout' })
    expect((await result).elapsedMs).toBeGreaterThanOrEqual(20)
  })

  it('SSE の応答の途中で制限時間が来たら、時間切れと記録する', async () => {
    const stalled: Responder = call => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: delta\ndata: {"text":"手順は"}\n\n'))
          call.init.signal?.addEventListener('abort', () => controller.error(call.init.signal?.reason))
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    const { result } = probe('sse', { [TOKEN_URL]: [tokenIssued], [config.apiUrl]: [stalled] }, 30)

    expect(await result).toMatchObject({ ok: false, httpStatus: 200, stage: 'answer', reason: 'timeout' })
  })
})

describe('Basic 認証で送る値の符号化', () => {
  it('フォームの形に符号化する', () => {
    expect(formEncode('rag-monitor')).toBe('rag-monitor')
    expect(formEncode('a b+c:d/e')).toBe('a+b%2Bc%3Ad%2Fe')
    expect(formEncode("!'()*~")).toBe('%21%27%28%29*%7E')
    expect(formEncode('鍵')).toBe('%E9%8D%B5')
  })
})
