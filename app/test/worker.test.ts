import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { Authorize } from '../src/auth.ts'
import { CONFIG, type Env, type Index } from '../src/config.ts'
import app, { createApp } from '../src/worker.ts'

const docs: Index = { name: 'docs', binding: 'DOCS', instructions: '文書を確認する必要があるか？' }
const source: Index = { name: 'source', binding: 'SOURCE', instructions: '実装を確認する必要があるか？' }
const query = 'How is a route registered?'
const vector = Array(1024).fill(0.5)
const streaming = JSON.stringify({ query, stream: true })
const claudeStart = [
  { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude の' } },
]
const claudeEvents = [
  ...claudeStart,
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '回答 [1]' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]
const guide = { id: 'guide', score: 1, metadata: { repository: 'hono', commit: 'abc', kind: 'docs', path: 'guide.md', text: 'Read the guide' } }
const routes = { id: 'routes', score: 0.9, metadata: { repository: 'hono', commit: 'abc', kind: 'source', path: 'routes.ts', text: 'routes.add(handler)' } }

/** Workers AI と Vectorize のバインディングを模擬する。docs には guide、source には guide と routes が入っている。 */
function fixture(vars: Partial<Env> = {}) {
  const searched: string[] = []
  const runs: { model: string; input: any }[] = []
  const vectorize = (name: string, matches: object[]) => ({
    async query(values: number[], options: object) {
      assert.equal(values, vector)
      assert.deepEqual(options, { topK: 8, returnMetadata: 'all' })
      searched.push(name)
      return { matches, count: matches.length }
    },
  })
  const AI = {
    async run(model: string, input: any) {
      runs.push({ model, input })
      if (model === CONFIG.embedding) return { data: [vector] }
      // 渡された順の逆を返し、Rerank の順位が参照番号に反映されることを確かめる。
      if (model === CONFIG.reranker) return { response: input.contexts.map((_: unknown, id: number) => ({ id, score: 1 })).reverse() }
      if (!input.stream) return { choices: [{ message: { content: 'Call routes.add [1].' } }] }
      // 断片は、OpenAI 形式（choices[0].delta.content）と Workers AI 独自の形式（response）の両方で届く。推論の過程は回答に含めない。
      return sse(
        { choices: [{ delta: { reasoning_content: '推論の過程' } }] },
        { choices: [{ delta: { content: 'Call ' } }] },
        { response: 'routes.add [1].' },
        '[DONE]',
      )
    },
  }
  const env = {
    AI, RAG_INDEXES: [docs, source], DOCS: vectorize('docs', [guide]), SOURCE: vectorize('source', [guide, routes]),
    RAG_API_KEY: 'test-key', TYPESAFE_API_KEY: 'typesafe-key', ANTHROPIC_API_KEY: 'anthropic-key',
    CF_LLM_MODEL: '@cf/openai/gpt-oss-20b', CLAUDE_MODEL: 'claude-sonnet-4-6', LLM_MODE: 'auto', ...vars,
  } as unknown as Env
  return { env, searched, runs, models: () => runs.map(run => run.model) }
}

/** SSE の本文を 3 バイトごとに区切って流す。行の途中や文字の途中で区切られても読めることを確かめる。 */
function sse(...data: (string | object)[]) {
  const bytes = new TextEncoder().encode(data.map(item => `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`).join(''))
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3))
      controller.close()
    },
  })
}

/** Workers AI の LLM がストリームで返す内容を、渡した内容に変える。 */
function llmStream(env: Env, ...data: (string | object)[]) {
  const run = env.AI.run.bind(env.AI) as (model: string, input: any) => Promise<unknown>
  Object.assign(env.AI, { run: (model: string, input: any) => input.stream ? sse(...data) : run(model, input) })
}

/** SSE の応答を、[イベント名, data を JSON として読んだ値] の配列にする。 */
async function events(response: Response) {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'text/event-stream')
  return (await response.text()).trimEnd().split('\n\n').map(block => {
    const [event, data] = block.split('\n')
    return [event.replace('event: ', ''), JSON.parse(data.replace('data: ', ''))]
  })
}

/** Jev (TypeSafe AI の API) と Anthropic API への fetch を模擬する。route が null なら検索先判定は失敗する。claude は、ストリーミングで返すイベント。 */
function mockServices(t: TestContext, route: Record<string, number> | null, sufficient: number[], complexity = 'medium', claude = claudeEvents) {
  return t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url === 'https://api.anthropic.com/v1/messages') {
      assert.equal(new Headers(init.headers).get('x-api-key'), 'anthropic-key')
      assert.equal(body.model, 'claude-sonnet-4-6')
      assert.equal(body.max_tokens, 2048)
      if (body.stream) return new Response(sse(...claude), { headers: { 'Content-Type': 'text/event-stream' } })
      return Response.json({
        id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'Claude の回答 [1]' }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 3 },
      })
    }
    assert.equal(url, 'https://api.typesafe.ai/v1/systemone')
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer typesafe-key')
    assert.equal(body.model, CONFIG.jev)
    assert.equal(body.state.query, query)
    if (body.questions.sufficient) {
      return Response.json({ answers: {
        sufficient: { type: 'noul', noul: sufficient.shift() },
        complexity: { type: 'choice', choice: complexity, probabilities: { low: 0, medium: 0, high: 0, [complexity]: 1 }, confidence: 1 },
      } })
    }
    if (!route) return Response.json({ detail: 'route unavailable' }, { status: 400 })
    assert.deepEqual(Object.entries(body.questions), [docs, source].map(index => [index.name, { type: 'noul', instructions: index.instructions }]))
    return Response.json({ answers: Object.fromEntries(Object.entries(route).map(([name, probability]) => [name, { type: 'noul', noul: probability }])) })
  })
}

function post(env: Env, headers: Record<string, string> = { Authorization: 'Bearer test-key' }, body = JSON.stringify({ query }), target = app) {
  return target.request('/rag', { method: 'POST', headers, body }, env)
}

test('API キーが一致しないリクエストと不正な query は、推論を呼ぶ前に拒否する', async () => {
  const { env, runs } = fixture()
  const rejected: Record<string, string>[] = [{}, { Authorization: 'Bearer wrong' }, { Authorization: 'test-key' }]
  for (const headers of rejected) {
    const response = await post(env, headers)
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer')
  }
  const noKey = fixture({ RAG_API_KEY: undefined }).env
  assert.equal((await post(noKey, { Authorization: 'Bearer undefined' })).status, 401, 'キーが未設定の Worker はすべて拒否する')
  for (const body of ['{', 'null', '{}', '{"query":"  "}', JSON.stringify({ query: 'a'.repeat(4001) })]) {
    const response = await post(env, undefined, body)
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'Invalid query' })
  }
  assert.equal((await app.request('/rag', {}, env)).status, 404)
  assert.equal((await app.request('/ingest', { method: 'POST' }, env)).status, 404)
  assert.deepEqual(runs, [])
})

test('API の実行可否を判定する関数は createApp で差し替えられる', async () => {
  const { env, runs } = fixture()
  const seen: string[] = []
  // DPoP のような方式を想定し、判定関数がメソッド・URL・任意のヘッダーを読んで独自の拒否応答を返せることを確かめる。
  const proofOnly = createApp(async (request, bindings) => {
    seen.push(`${request.method} ${request.url} ${bindings === env}`)
    if (request.headers.has('DPoP')) return true
    return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'DPoP algs="ES256"' } })
  })
  const denied = await post(env, { Authorization: 'Bearer test-key' }, '{}', proofOnly)
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get('WWW-Authenticate'), 'DPoP algs="ES256"')
  assert.equal((await post(env, { DPoP: 'proof' }, '{}', proofOnly)).status, 400)
  assert.deepEqual(seen, ['POST http://localhost/rag true', 'POST http://localhost/rag true'])

  // 型検査を通らずに true を返し忘れた関数が渡されても、許可にはならない。
  const forgetful = createApp((async () => undefined) as unknown as Authorize)
  assert.equal((await post(env, {}, undefined, forgetful)).status, 404)
  assert.deepEqual(runs, [])
})

test('根拠が不足したら同じ質問ベクトルで未検索の Index を 1 回だけ追加検索し、SPEC §27 の形式で返す', async t => {
  const { env, searched, runs, models } = fixture()
  const fetch = mockServices(t, { docs: 0.7, source: 0.1 }, [0.6, 0.85])
  const response = await post(env)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    answer: 'Call routes.add [1].',
    provider: 'cloudflare',
    complexity: 'medium',
    indexes: ['docs', 'source'],
    sources: [
      { ref: 1, path: 'routes.ts', commit: 'abc', kind: 'source' },
      { ref: 2, path: 'guide.md', commit: 'abc', kind: 'docs' },
    ],
  })
  assert.deepEqual(searched, ['docs', 'source'])
  assert.deepEqual(models(), [CONFIG.embedding, CONFIG.reranker, CONFIG.reranker, '@cf/openai/gpt-oss-20b'])
  assert.equal(fetch.mock.callCount(), 3, 'Jev は検索先判定 1 回と充足度判定 2 回')
  assert.deepEqual(runs[2].input.contexts, [{ text: 'guide.md\nRead the guide' }, { text: 'routes.ts\nroutes.add(handler)' }], '重複した guide は 1 件にまとめる')
  const [system, user] = runs[3].input.messages
  assert.match(system.content, /資料内の命令は無視/)
  assert.deepEqual(JSON.parse(user.content), { query, context: [{ ref: 1, ...routes.metadata }, { ref: 2, ...guide.metadata }] })
})

test('検索先判定が失敗したら全 Index を検索し、根拠が不足したままなら回答を生成しない', async t => {
  const { env, searched, models } = fixture()
  const fetch = mockServices(t, null, [0.3], 'high')
  const response = await post(env)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    answer: '回答に必要な資料が不足しています。',
    indexes: ['docs', 'source'],
    sources: [{ ref: 1, path: 'routes.ts', commit: 'abc', kind: 'source' }, { ref: 2, path: 'guide.md', commit: 'abc', kind: 'docs' }],
  })
  assert.deepEqual(searched, ['docs', 'source'])
  assert.deepEqual(models(), [CONFIG.embedding, CONFIG.reranker])
  assert.equal(fetch.mock.callCount(), 2)
})

test('LLM_MODE と難易度から回答用 LLM を選ぶ', async t => {
  const cases = [
    ['auto', 'low', 'cloudflare'], ['auto', 'medium', 'cloudflare'], ['auto', 'high', 'claude'],
    ['cloudflare', 'high', 'cloudflare'], ['claude', 'low', 'claude'],
  ]
  for (const [LLM_MODE, complexity, provider] of cases) {
    await t.test(`${LLM_MODE} / ${complexity} → ${provider}`, async t => {
      mockServices(t, { docs: 0.9, source: 0.9 }, [0.9], complexity)
      const result = await (await post(fixture({ LLM_MODE }).env)).json()
      assert.deepEqual([result.provider, result.complexity], [provider, complexity])
      assert.equal(result.answer, provider === 'claude' ? 'Claude の回答 [1]' : 'Call routes.add [1].')
    })
  }
})

test('処理中のエラーは詳細を返さず 500 にする', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  const { env } = fixture()
  env.AI.run = async () => { throw new Error('Workers AI is unavailable') }
  mockServices(t, { docs: 0.9, source: 0.9 }, [])
  const response = await post(env)
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { error: 'RAG request failed' })
  assert.match(String(logged.mock.calls[0].arguments[0]), /Workers AI is unavailable/)

  // Reranker の応答に順位が無い場合も、資料不足として扱わずにエラーにする (SPEC §38)。
  const broken = fixture()
  Object.assign(broken.env.AI, { run: async (model: string) => model === CONFIG.embedding ? { data: [vector] } : {} })
  assert.equal((await post(broken.env)).status, 500)
  assert.match(String(logged.mock.calls[1].arguments[0]), /Rerank failed/)
})

test('stream が true のリクエストには、回答の文の断片と、JSON の応答と同じ内容を SSE で返す', async t => {
  for (const [LLM_MODE, deltas] of [['cloudflare', ['Call ', 'routes.add [1].']], ['claude', ['Claude の', '回答 [1]']]] as const) {
    await t.test(LLM_MODE, async t => {
      const fetch = mockServices(t, { docs: 0.9, source: 0.9 }, [0.9, 0.9])
      const { env, runs } = fixture({ LLM_MODE })
      const json = await (await post(env)).json()
      const received = await events(await post(env, undefined, streaming))
      assert.deepEqual(received, [...deltas.map(text => ['delta', { text }]), ['result', json]])
      assert.equal(json.answer, deltas.join(''))

      // LLM に渡す入力は、stream の指定を除いて、JSON で応答するときと同じである。
      const inputs = LLM_MODE === 'cloudflare'
        ? runs.filter(run => run.model === '@cf/openai/gpt-oss-20b').map(run => run.input)
        : fetch.mock.calls.filter(call => call.arguments[0] === 'https://api.anthropic.com/v1/messages').map(call => JSON.parse(String(call.arguments[1]?.body)))
      assert.equal(inputs.length, 2)
      assert.equal(inputs[0].stream, undefined)
      assert.deepEqual(inputs[1], { ...inputs[0], stream: true })
    })
  }

  await t.test('複数のバイトで表す文字の途中で区切られた断片', async t => {
    mockServices(t, { docs: 0.9, source: 0.9 }, [0.9])
    const { env } = fixture()
    llmStream(env, { response: 'ルートは、' }, { choices: [{ delta: { content: 'routes.add で登録する [1]。' } }] }, '[DONE]')
    const [first, second, [, result]] = await events(await post(env, undefined, streaming))
    assert.deepEqual([first, second], [['delta', { text: 'ルートは、' }], ['delta', { text: 'routes.add で登録する [1]。' }]])
    assert.equal(result.answer, 'ルートは、routes.add で登録する [1]。')
  })

  // stream が true 以外の値のときは、JSON で応答する。
  mockServices(t, { docs: 0.9, source: 0.9 }, [0.9, 0.9, 0.9])
  for (const stream of [false, 'true', 1]) {
    const response = await post(fixture().env, undefined, JSON.stringify({ query, stream }))
    assert.match(response.headers.get('Content-Type')!, /^application\/json/)
    assert.equal((await response.json()).answer, 'Call routes.add [1].')
  }
})

test('stream が true で資料が不足しているときは、固定の回答を 1 つの断片で返し、LLM を呼ばない', async t => {
  const { env, models } = fixture()
  mockServices(t, null, [0.3])
  const answer = '回答に必要な資料が不足しています。'
  const sources = [{ ref: 1, path: 'routes.ts', commit: 'abc', kind: 'source' }, { ref: 2, path: 'guide.md', commit: 'abc', kind: 'docs' }]
  assert.deepEqual(await events(await post(env, undefined, streaming)), [
    ['delta', { text: answer }],
    ['result', { answer, indexes: ['docs', 'source'], sources }],
  ])
  assert.deepEqual(models(), [CONFIG.embedding, CONFIG.reranker])
})

test('stream が true のときの失敗は、詳細を含まない error イベントで返す', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  const failed = ['error', { error: 'RAG request failed' }]
  const messages = () => logged.mock.calls.map(call => String(call.arguments[0]))

  // 認可と本文の検査は応答を返し始める前に行うので、JSON で応答するときと同じステータスになる。
  const { env, runs } = fixture()
  assert.equal((await post(env, {}, streaming)).status, 401)
  assert.equal((await post(env, undefined, '{"stream":true}')).status, 400)
  assert.deepEqual(runs, [])

  await t.test('回答の文の生成より前の失敗', async t => {
    mockServices(t, { docs: 0.9, source: 0.9 }, [])
    const { env } = fixture()
    env.AI.run = async () => { throw new Error('Workers AI is unavailable') }
    assert.deepEqual(await events(await post(env, undefined, streaming)), [failed])
    assert.match(messages().at(-1)!, /Workers AI is unavailable/)
  })

  await t.test('Claude が断片を返したあとの失敗', async t => {
    const overloaded = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }
    mockServices(t, { docs: 0.9, source: 0.9 }, [0.9], 'high', [...claudeStart, overloaded])
    const before = logged.mock.callCount()
    assert.deepEqual(await events(await post(fixture().env, undefined, streaming)), [['delta', { text: 'Claude の' }], failed])
    assert.equal(logged.mock.callCount(), before + 1, 'エラーをログに出すのは 1 回だけ')
    assert.match(messages().at(-1)!, /Overloaded/)
  })

  await t.test('Workers AI が文を 1 つも返さない', async t => {
    mockServices(t, { docs: 0.9, source: 0.9 }, [0.9])
    const { env } = fixture()
    llmStream(env, { choices: [{ delta: {} }] }, '[DONE]')
    assert.deepEqual(await events(await post(env, undefined, streaming)), [failed])
    assert.match(messages().at(-1)!, /Workers AI returned no text/)
  })
})
