import { beforeAll, describe, expect, it } from 'vitest'
import * as entrypoint from '../src/index.ts'
import {
  API_HOST,
  AUDIENCE,
  CERTIFICATE_SHA256,
  MTLS_HOST,
  call,
  callWithDpop,
  dpopProof,
  harness,
  newDpopKey,
  newSigner,
  thumbprintOf,
  tokenClaims,
  verifiedTls,
  type Signer,
} from './support.ts'

let signer: Signer

beforeAll(async () => {
  signer = await newSigner()
})

describe('Worker の入口', () => {
  it('関数とハンドラーだけを公開する', () => {
    // 入口のモジュールが数値や文字列を公開していると、Workers の実行環境が Worker を起動できない。
    const { default: handler, ...named } = entrypoint
    expect(handler.fetch).toBeTypeOf('function')
    for (const [name, value] of Object.entries(named)) expect(value, name).toBeTypeOf('function')
  })
})

describe('受け付けるリクエスト', () => {
  it('知らないホスト名とパスには 404 を返す', async () => {
    const { env } = harness(signer)
    expect((await call(env, { host: 'other.example.test' })).status).toBe(404)
    expect((await call(env, { path: '/' })).status).toBe(404)
    expect((await call(env, { path: '/rag/extra' })).status).toBe(404)
  })

  it('POST 以外のメソッドには 405 を返す', async () => {
    const { env } = harness(signer)
    const response = await call(env, { method: 'GET' })
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
  })

  it('すべての応答に X-Request-ID を付け、キャッシュさせない', async () => {
    const { env } = harness(signer)
    for (const response of [await call(env, { path: '/unknown' }), await call(env), await callWithDpop(signer, env)]) {
      expect(response.headers.get('x-request-id')).toMatch(/^req_[0-9a-f]{32}$/)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    }
  })

  it('JSON 以外の本文には 415 を返す', async () => {
    const { env, ai } = harness(signer)
    const response = await callWithDpop(signer, env, { headers: { 'Content-Type': 'text/plain' } })
    expect(response.status).toBe(415)
    expect(ai.calls).toHaveLength(0)
  })

  it('32 KiB を超える本文には 413 を返す', async () => {
    const { env, ai } = harness(signer)
    const declared = await call(env, { headers: { 'Content-Length': String(32 * 1024 + 1) } })
    expect(declared.status).toBe(413)
    // Content-Length を小さく偽っても、読みながら大きさを確かめる。
    const large = await callWithDpop(signer, env, { body: { query: 'a'.repeat(33 * 1024) }, headers: { 'Content-Length': '10' } })
    expect(large.status).toBe(413)
    expect(ai.calls).toHaveLength(0)
  })

  it.each([
    ['JSON でない', '{'],
    ['オブジェクトでない', '[]'],
    ['query がない', {}],
    ['query が空白だけ', { query: '   ' }],
    ['query が 4,000 文字を超える', { query: 'あ'.repeat(4001) }],
    ['query が文字列でない', { query: 1 }],
    ['stream が真偽値でない', { query: '質問', stream: 'true' }],
    ['知らない項目がある', { query: '質問', top_k: 100 }],
  ])('本文が正しくない（%s）ときは 400 を返す', async (_, body) => {
    const { env, ai, quota } = harness(signer)
    const response = await callWithDpop(signer, env, { body })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid_request' })
    expect(ai.calls).toHaveLength(0)
    expect(quota.calls).toHaveLength(0)
  })

  it('4,000 文字ちょうどの質問は受け付ける', async () => {
    const { env } = harness(signer)
    expect((await callWithDpop(signer, env, { body: { query: 'あ'.repeat(4000) } })).status).toBe(200)
  })
})

describe('送信者の確認（DPoP）', () => {
  it('トークンと proof が正しければ回答を返す', async () => {
    const { env, audits } = harness(signer)
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ answer: '回答です。[1]', indexes: ['docs'], operation_id: 'op_test' })
    expect(audits.map(event => event.event)).toEqual(['api.finished'])
    expect(audits[0]).toMatchObject({ source: 'api', outcome: 'completed', binding: 'dpop', http_status: 200, client_id: 'app-client', release: 'version-1', index_generation: 'b' })
  })

  it('Authorization がなければ 401 と DPoP のチャレンジを返す', async () => {
    const { env, audits, ai } = harness(signer)
    const response = await call(env)
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toBe('DPoP algs="ES256"')
    expect(audits).toMatchObject([{ event: 'api.rejected', reason: 'token_missing', binding: 'dpop', http_status: 401 }])
    expect(ai.calls).toHaveLength(0)
  })

  it('Bearer で送られたトークンは受け付けない', async () => {
    const { env } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const response = await call(env, { headers: { Authorization: `Bearer ${token}`, DPoP: await dpopProof(key, token) } })
    expect(response.status).toBe(401)
  })

  it.each([
    ['宛先が違う', { aud: ['https://other.example.test'] }, {}],
    ['発行者が違う', { iss: 'https://evil.example.test' }, {}],
    ['期限が切れている', { exp: Math.floor(Date.now() / 1000) - 31 }, {}],
    ['まだ有効になっていない', { nbf: Math.floor(Date.now() / 1000) + 120 }, {}],
    ['typ が at+jwt でない', {}, { typ: 'JWT' }],
    ['知らない kid', {}, { kid: 'unknown' }],
    ['署名がない方式', {}, { alg: 'none' }],
    ['知らない署名の方式', {}, { alg: 'toString' }],
    ['HMAC で署名したと名乗る', {}, { alg: 'HS256' }],
    ['sub がない', { sub: undefined }, {}],
    ['jti がない', { jti: undefined }, {}],
  ])('トークンが正しくない（%s）ときは 401 を返す', async (_, claims, header) => {
    const { env, audits, quota } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt }, ...claims }), header)
    const response = await call(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token) } })
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"')
    expect(audits[0].reason).toMatch(/^token_/)
    expect(quota.calls).toHaveLength(0)
  })

  it('期限の 30 秒後までは、時計のずれとして受け付ける', async () => {
    const { env } = harness(signer)
    expect((await callWithDpop(signer, env, { claims: { exp: Math.floor(Date.now() / 1000) - 20 } })).status).toBe(200)
  })

  it('ほかの鍵で署名されたトークンは受け付けない', async () => {
    const { env } = harness(signer)
    const other = await newSigner()
    expect((await callWithDpop(other, env)).status).toBe(401)
  })

  it('cnf のないトークンと、cnf が 2 つあるトークンは受け付けない', async () => {
    const { env } = harness(signer)
    const key = await newDpopKey()
    for (const cnf of [undefined, {}, { jkt: key.jkt, 'x5t#S256': thumbprintOf(CERTIFICATE_SHA256) }]) {
      const token = await signer.sign(tokenClaims({ cnf }))
      const response = await call(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token) } })
      expect(response.status).toBe(401)
    }
  })

  it('proof がなければ 401 を返す', async () => {
    const { env, audits } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const response = await call(env, { headers: { Authorization: `DPoP ${token}` } })
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_dpop_proof"')
    expect(audits[0]).toMatchObject({ event: 'api.rejected', reason: 'dpop_missing' })
  })

  it('トークンと結び付いていない鍵の proof は受け付けない', async () => {
    const { env, audits } = harness(signer)
    const bound = await newDpopKey()
    const stolen = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: bound.jkt } }))
    const response = await call(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(stolen, token) } })
    expect(response.status).toBe(401)
    expect(audits[0].reason).toBe('dpop_invalid')
  })

  it.each([
    ['メソッドが違う', { htm: 'GET' }],
    ['URL が違う', { htu: 'https://rag-api.example.test/other' }],
    ['ホストが違う', { htu: 'https://evil.example.test/rag' }],
    ['ath がない', { ath: undefined }],
    ['ath がほかのトークンのもの', { ath: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }],
    ['60 秒より古い', { iat: Math.floor(Date.now() / 1000) - 70 }],
    ['5 秒より先の時刻', { iat: Math.floor(Date.now() / 1000) + 30 }],
    ['jti がない', { jti: undefined }],
  ])('proof が正しくない（%s）ときは 401 を返す', async (_, overrides) => {
    const { env, quota } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const response = await call(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token, overrides) } })
    expect(response.status).toBe(401)
    expect(quota.calls).toHaveLength(0)
  })

  it('typ が dpop+jwt でない proof は受け付けない', async () => {
    const { env } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const response = await call(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token, {}, { typ: 'JWT' }) } })
    expect(response.status).toBe(401)
  })

  it('同じ proof は 1 回だけ受け付ける', async () => {
    const { env, audits, ai } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const headers = { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token) }
    expect((await call(env, { headers })).status).toBe(200)
    const calls = ai.calls.length
    const replayed = await call(env, { headers })
    expect(replayed.status).toBe(401)
    expect(audits.at(-1)).toMatchObject({ event: 'api.rejected', reason: 'dpop_replayed' })
    expect(ai.calls).toHaveLength(calls)
  })

  it('検査に失敗した proof は、使用済みとして記録しない', async () => {
    const { env, replay } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    await call(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token, { htm: 'GET' }) } })
    expect(replay.seen.size).toBe(0)
  })

  it('使用済みの記録は、proof の期限から 120 秒以上あとまで残す', async () => {
    const { env, replay } = harness(signer)
    const before = Math.floor(Date.now() / 1000)
    await callWithDpop(signer, env)
    const [[key, expiresAt]] = [...replay.seen]
    expect(key).toContain(`${AUDIENCE}/rag`)
    expect(expiresAt).toBeGreaterThanOrEqual(before + 120)
  })

  it('使用済みかどうかを確かめられないときは 503 を返す', async () => {
    const { env, replay, ai, audits } = harness(signer)
    replay.unreachable = true
    const response = await callWithDpop(signer, env)
    expect(response.status).toBe(503)
    expect(audits[0]).toMatchObject({ event: 'api.rejected', reason: 'sender_unverifiable' })
    expect(ai.calls).toHaveLength(0)
  })

  it('証明書に結び付いたトークンは、DPoP のホストでは受け付けない', async () => {
    const { env } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { 'x5t#S256': thumbprintOf(CERTIFICATE_SHA256) } }))
    const response = await call(env, { headers: { Authorization: `DPoP ${token}`, DPoP: await dpopProof(key, token) }, tls: verifiedTls() })
    expect(response.status).toBe(401)
  })
})

describe('送信者の確認（mTLS）', () => {
  const mtlsToken = (claims: Record<string, unknown> = {}) =>
    signer.sign(tokenClaims({ sub: 'admin-server', client_id: 'admin-server', cnf: { 'x5t#S256': thumbprintOf(CERTIFICATE_SHA256) }, ...claims }))

  it('トークンと同じ証明書で呼ばれたら回答を返す', async () => {
    const { env, audits } = harness(signer)
    const response = await call(env, { host: MTLS_HOST, headers: { Authorization: `Bearer ${await mtlsToken()}` }, tls: verifiedTls() })
    expect(response.status).toBe(200)
    expect(audits[0]).toMatchObject({ event: 'api.finished', binding: 'mtls', client_id: 'admin-server' })
  })

  it.each([
    ['証明書がない', undefined],
    ['証明書が提示されていない', { ...verifiedTls(), certPresented: '0' }],
    ['証明書の検証に失敗した', { ...verifiedTls(), certVerified: 'FAILED:self signed certificate' }],
    ['証明書が失効している', { ...verifiedTls(), certRevoked: '1' }],
    ['失効の情報がない', { certPresented: '1', certVerified: 'SUCCESS', certFingerprintSHA256: CERTIFICATE_SHA256 }],
  ])('%s ときは 401 を返す', async (_, tls) => {
    const { env, audits, ai } = harness(signer)
    const response = await call(env, { host: MTLS_HOST, headers: { Authorization: `Bearer ${await mtlsToken()}` }, tls })
    expect(response.status).toBe(401)
    expect(audits[0]).toMatchObject({ event: 'api.rejected', reason: 'mtls_missing', binding: 'mtls' })
    expect(ai.calls).toHaveLength(0)
  })

  it('有効でも、トークンと違う証明書では受け付けない', async () => {
    const { env, audits } = harness(signer)
    const response = await call(env, { host: MTLS_HOST, headers: { Authorization: `Bearer ${await mtlsToken()}` }, tls: verifiedTls('cd'.repeat(32)) })
    expect(response.status).toBe(401)
    expect(audits[0].reason).toBe('mtls_mismatch')
  })

  it('ヘッダーに書かれた証明書の情報は使わない', async () => {
    const { env } = harness(signer)
    const headers = { Authorization: `Bearer ${await mtlsToken()}`, 'Client-Cert': ':AAAA:', 'X-Rag-Verified-Client-Cert-Sha256': CERTIFICATE_SHA256, 'Cf-Client-Cert-Sha256': CERTIFICATE_SHA256 }
    expect((await call(env, { host: MTLS_HOST, headers })).status).toBe(401)
  })

  it('DPoP に結び付いたトークンは、mTLS のホストでは受け付けない', async () => {
    const { env } = harness(signer)
    const key = await newDpopKey()
    const token = await signer.sign(tokenClaims({ cnf: { jkt: key.jkt } }))
    const response = await call(env, { host: MTLS_HOST, headers: { Authorization: `Bearer ${token}`, DPoP: await dpopProof(key, token) }, tls: verifiedTls() })
    expect(response.status).toBe(401)
  })

  it('mTLS のホスト名を設定していなければ、そのホスト名では受け付けない', async () => {
    const { env } = harness(signer, { API_MTLS_HOST: '' })
    const response = await call(env, { host: MTLS_HOST, headers: { Authorization: `Bearer ${await mtlsToken()}` }, tls: verifiedTls() })
    expect(response.status).toBe(404)
  })
})

describe('権限', () => {
  it('rag:query のないトークンには 403 を返し、権限の違反として記録する', async () => {
    const { env, audits, ai, quota } = harness(signer)
    const response = await callWithDpop(signer, env, { claims: { scope: 'openid rag:docs' } })
    expect(response.status).toBe(403)
    expect(response.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
    expect(audits).toMatchObject([{ event: 'api.rejected', reason: 'scope_violation', http_status: 403, client_id: 'app-client' }])
    expect(audits[0].actor_ref).toMatch(/^v1_[0-9a-f]{32}$/)
    expect(ai.calls).toHaveLength(0)
    expect(quota.calls).toHaveLength(0)
  })

  it('検索できる資料の種類が 1 つもないトークンには 403 を返す', async () => {
    const { env } = harness(signer)
    expect((await callWithDpop(signer, env, { claims: { scope: 'rag:query' } })).status).toBe(403)
  })

  it('許可された種類の資料だけを検索する', async () => {
    const { env, searches, services } = harness(signer)
    // 最初の検索で足りないと判定させ、追加の検索まで進める。
    services.sufficiency = [0.1]
    const response = await callWithDpop(signer, env, { claims: { scope: 'rag:query rag:source' } })
    expect(response.status).toBe(200)
    expect(searches).toEqual(['source'])
    expect(await response.json()).toMatchObject({ indexes: ['source'] })
  })
})

describe('CORS', () => {
  it('許可したオリジンのプリフライトに応える', async () => {
    const { env } = harness(signer)
    const response = await call(env, { method: 'OPTIONS', headers: { Origin: 'https://app.example.test', 'Access-Control-Request-Method': 'POST' } })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.test')
    expect(response.headers.get('access-control-allow-headers')).toBe('Authorization, DPoP, Content-Type, Idempotency-Key')
  })

  it('許可したオリジンには、応答を読むためのヘッダーを返す', async () => {
    const { env } = harness(signer)
    const response = await callWithDpop(signer, env, { headers: { Origin: 'https://app.example.test' } })
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.test')
    expect(response.headers.get('access-control-expose-headers')).toContain('X-Request-ID')
    expect(response.headers.get('vary')).toBe('Origin')
  })

  it('ほかのオリジンには CORS のヘッダーを返さない', async () => {
    const { env } = harness(signer)
    const preflight = await call(env, { method: 'OPTIONS', headers: { Origin: 'https://evil.example.test' } })
    expect(preflight.status).toBe(403)
    const response = await callWithDpop(signer, env, { headers: { Origin: 'https://evil.example.test' } })
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('mTLS のホストでは CORS に応えない', async () => {
    const { env } = harness(signer)
    const response = await call(env, { host: MTLS_HOST, method: 'OPTIONS', headers: { Origin: 'https://app.example.test' } })
    expect(response.status).toBe(405)
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('ホスト名の設定', () => {
  it('ホスト名を設定していないとき（テスト）は、どのホスト名でも DPoP で受け付ける', async () => {
    const { env } = harness(signer, { API_HOST: '', API_MTLS_HOST: '' })
    expect((await callWithDpop(signer, env, { host: 'localhost' })).status).toBe(200)
    expect(API_HOST).toBe('rag-api.example.test')
  })
})
