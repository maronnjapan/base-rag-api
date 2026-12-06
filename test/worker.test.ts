import assert from 'node:assert/strict'
import test from 'node:test'
import app from '../src/worker.ts'
import { EMBEDDING_MODEL, SEARCH, type Env, type SearchIndex } from '../src/config.ts'
import { generateAnswer } from '../src/llm.ts'

const manuals: SearchIndex = { name: 'manuals', binding: 'IDX_MANUALS', namespace: 'docs-v2', description: '導入手順' }
const api: SearchIndex = { name: 'api', binding: 'IDX_API', namespace: 'src-v3', description: 'ルーターの実装' }
const query = 'How is a route registered?'
const vector = Array(1024).fill(0.5)
const paths = ['guide.md', 'routes.ts']

function fixture() {
  const reads: string[] = []
  const runs: string[] = []
  const rankings: string[][] = []
  const shared = { repository: 'project', commit: 'abc', path: paths[0], text: 'Read the guide', kind: 'docs' }
  const define = (index: SearchIndex) => ({
    async query(values, options) {
      assert.equal(values, vector)
      assert.deepEqual(options, { topK: 8, returnMetadata: 'all', namespace: index.namespace })
      reads.push(index.name)
      const matches = [{ id: 'same-doc', score: 1, metadata: shared }]
      if (index === api) matches.push({ id: 'code', score: 0.9, metadata: { ...shared, kind: 'source', path: paths[1], text: 'routes.add(handler)' } })
      return { matches, count: matches.length }
    },
  } satisfies Env['IDX_API'])
  const ai = {
    async run(model: string, input: { text: string[]; query: string; contexts: { text: string }[]; top_k: number; input: string }) {
      runs.push(model)
      if (model === EMBEDDING_MODEL) {
        assert.deepEqual(input.text, [query])
        return { data: [vector] }
      }
      if (model === SEARCH.reranker) {
        assert.equal(input.query, query)
        rankings.push(input.contexts.map(c => c.text.split('\n')[0]))
        assert.equal(input.top_k, input.contexts.length)
        return { response: input.contexts.map((_c, id) => ({ id, score: 1 })).reverse() }
      }
      assert.equal(model, '@cf/openai/gpt-oss-20b')
      assert.equal(JSON.parse(input.input).context[0].path, 'routes.ts')
      return { output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', content: [{ type: 'output_text', text: 'Call routes.add [1].' }] },
      ] }
    },
  }
  const env: Env = {
    AI: ai as unknown as Env['AI'], RAG_INDEXES: [manuals, api],
    IDX_MANUALS: define(manuals), IDX_API: define(api), LLM_MODE: 'auto',
    AI_GATEWAY_API_KEY: 'test-gateway', ANTHROPIC_API_KEY: 'test-claude', RAG_API_KEY: 'test-key',
    CF_LLM_MODEL: '@cf/openai/gpt-oss-20b', CLAUDE_MODEL: 'claude-sonnet-4-6',
  }
  return { env, reads, runs, rankings }
}

function request(env: Env, body = JSON.stringify({ query }), key = 'test-key') {
  return app.request('/rag', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body,
  }, env)
}

test('Hono rejects unauthorized and malformed requests before inference', async () => {
  const { env, runs } = fixture()
  assert.equal((await request(env, '{}', 'wrong')).status, 401)
  assert.equal((await request({ ...env, RAG_API_KEY: '' })).status, 401)
  for (const body of ['{', 'null', '{}', '{"query":"  "}', JSON.stringify({ query: 'a'.repeat(4001) })]) {
    assert.equal((await request(env, body)).status, 400)
  }
  assert.equal((await app.request('/rag', {}, env)).status, 404)
  assert.equal((await app.request('/ingest', { method: 'POST' }, env)).status, 404)
  assert.deepEqual(runs, [])
})

test('the API reuses the query vector for one extra search and returns ranked citations', async t => {
  const { env, reads, runs, rankings } = fixture()
  let assessments = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.ok(String(url).endsWith('/decision-model'))
    assert.equal(new Headers(init.headers).get('ai-model-id'), SEARCH.jev)
    const { questions } = JSON.parse(String(init.body))
    if (!questions.sufficient) {
      assert.deepEqual(Object.keys(questions), ['manuals', 'api'])
      assert.match(questions.api.instructions, /ルーター/)
      return Response.json({ answers: { manuals: { type: 'boolean', probability: 0.7 }, api: { type: 'boolean', probability: 0.1 } } })
    }
    return Response.json({ answers: {
      sufficient: { type: 'boolean', probability: ++assessments === 1 ? 0.6 : 0.85 },
      complexity: { type: 'choice', choice: 'medium' },
    } })
  })
  const response = await request(env)
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.deepEqual(reads, ['manuals', 'api'])
  assert.deepEqual(rankings, [[paths[0]], paths])
  assert.equal(assessments, 2)
  assert.equal(runs.filter(model => model === EMBEDDING_MODEL).length, 1)
  assert.deepEqual(result.indexes, reads)
  assert.equal(result.answer, 'Call routes.add [1].')
  assert.equal(result.model, env.CF_LLM_MODEL)
  assert.equal(result.provider, 'cloudflare')
  assert.equal(result.sources[0].index, 'api')
  assert.equal(result.sources[0].kind, 'source')
  assert.deepEqual(result.sources.map((s: { ref: number; path: string }) => [s.ref, s.path]), [[1, paths[1]], [2, paths[0]]])
})

test('routing failure searches all configured indexes, insufficient evidence skips generation', async t => {
  const { env, reads, runs } = fixture()
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { questions } = JSON.parse(String(init.body))
    if (!questions.sufficient) return Response.json({ error: 'route unavailable' }, { status: 400 })
    return Response.json({ answers: {
      sufficient: { type: 'boolean', probability: 0.3 }, complexity: { type: 'choice', choice: 'high' },
    } })
  })
  const response = await request(env)
  assert.equal(response.status, 200)
  assert.match((await response.json()).answer, /資料が不足/)
  assert.deepEqual(reads, ['manuals', 'api'])
  assert.deepEqual(runs, [EMBEDDING_MODEL, SEARCH.reranker])
})

test('auto high and fixed Claude call Anthropic directly and return its model ID', async t => {
  const { env } = fixture()
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'https://api.anthropic.com/v1/messages')
    assert.equal(new Headers(init.headers).get('x-api-key'), env.ANTHROPIC_API_KEY)
    const body = JSON.parse(String(init.body))
    assert.equal(body.model, env.CLAUDE_MODEL)
    return Response.json({
      id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: '根拠 [1]' }],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 3 },
    })
  })
  for (const [mode, difficulty] of [['auto', 'high'], ['claude', 'low']] as const) {
    const result = await generateAnswer({ ...env, LLM_MODE: mode }, difficulty, 'context')
    assert.deepEqual(result, { provider: 'claude', model: env.CLAUDE_MODEL, answer: '根拠 [1]' })
  }
})
