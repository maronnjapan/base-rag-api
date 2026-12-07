import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { wranglerConfig } from '../scripts/config.ts'
import { buildIndexes } from '../scripts/index.ts'
import { project } from './project.ts'

test('設定から SPEC §10・§33 と同じ形の wrangler.jsonc を作る', t => {
  const config = project(t, {})
  const wrangler = wranglerConfig(config)
  assert.equal(wrangler.name, 'oss-rag')
  assert.equal(wrangler.main, 'app/src/worker.ts')
  assert.deepEqual(wrangler.ai, { binding: 'AI', remote: true })
  assert.deepEqual(wrangler.vectorize, [
    { binding: 'DOCS', index_name: 'oss-docs', remote: true },
    { binding: 'SOURCE', index_name: 'oss-source', remote: true },
    { binding: 'TESTS', index_name: 'oss-tests', remote: true },
  ])
  assert.deepEqual(wrangler.vars, {
    CF_LLM_MODEL: '@cf/openai/gpt-oss-20b',
    CLAUDE_MODEL: 'claude-sonnet-4-6',
    LLM_MODE: 'auto',
    RAG_INDEXES: [
      { name: 'docs', binding: 'DOCS', instructions: '文書を確認する必要があるか？' },
      { name: 'source', binding: 'SOURCE', instructions: '実装を確認する必要があるか？' },
      { name: 'tests', binding: 'TESTS', instructions: 'テストを確認する必要があるか？' },
    ],
  })
})

test('buildIndexes は 16 件ずつ Embedding し、Index ごとの NDJSON を書き出す', async t => {
  const config = project(t, {
    'README.md': '# Hono',
    'src/values.ts': Array.from({ length: 20 }, (_, i) => `export const value${i} = ${i}`).join('\n'),
  })
  const vector = Array(1024).fill(0.25)
  const requests: string[][] = []
  const log = t.mock.method(console, 'log', () => {})
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/account-id/ai/run/@cf/baai/bge-m3')
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer api-token')
    requests.push(JSON.parse(String(init.body)).text)
    return Response.json({ success: true, result: { data: requests.at(-1)!.map(() => vector) } })
  })

  delete process.env.WORKERS_AI_ACCOUNT_ID
  await assert.rejects(buildIndexes(config), /WORKERS_AI_ACCOUNT_ID/)
  process.env.WORKERS_AI_ACCOUNT_ID = 'account-id'
  process.env.WORKERS_AI_API_TOKEN = 'api-token'
  await buildIndexes(config)

  assert.deepEqual(requests.map(texts => texts.length), [1, 16, 4])
  assert.equal(requests[0][0], 'README.md\n# Hono')
  assert.deepEqual(log.mock.calls.map(call => call.arguments[0]), ['docs: 1 chunks', 'source: 20 chunks', 'tests: 0 chunks'])
  const [docs, source, tests] = config.indexes.map(index => readFileSync(index.file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)))
  assert.deepEqual(docs, [{ id: docs[0].id, metadata: { repository: 'repo', kind: 'docs', path: 'README.md', text: '# Hono' }, values: vector }])
  assert.match(docs[0].id, /^[0-9a-f]{64}$/)
  assert.equal(source.length, 20)
  assert.equal(source[19].metadata.text, 'export const value19 = 19')
  assert.deepEqual(tests, [])
})

test('Embedding API のエラーは登録を止め、書きかけの NDJSON を残さない', async t => {
  const config = project(t, {
    'README.md': '# Hono',
    'src/values.ts': Array.from({ length: 20 }, (_, i) => `export const value${i} = ${i}`).join('\n'),
  })
  process.env.WORKERS_AI_ACCOUNT_ID = 'account-id'
  process.env.WORKERS_AI_API_TOKEN = 'api-token'
  t.mock.method(console, 'log', () => {})
  let failFrom = Infinity, requests = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (++requests >= failFrom) return Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 })
    return Response.json({ success: true, result: { data: JSON.parse(String(init.body)).text.map(() => [0.5]) } })
  })
  await buildIndexes(config)
  const source = config.indexes[1].file, before = readFileSync(source, 'utf8')
  assert.equal(before.split('\n').filter(Boolean).length, 20)

  // source の 2 回目のバッチで失敗させる。前回の完全なファイルがそのまま残る。
  requests = 0
  failFrom = 3
  await assert.rejects(buildIndexes(config), /Authentication error/)
  assert.equal(readFileSync(source, 'utf8'), before)
})
