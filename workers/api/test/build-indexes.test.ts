import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildIndexes } from '../scripts/build-indexes.ts'
import { AccessError, embedWithToken, type Embed } from '../scripts/embed.ts'
import { splitFiles } from '../scripts/split.ts'
import { CONFIG } from '../src/rag/config.ts'
import { project } from './project.ts'

const ORIGINAL_FETCH = globalThis.fetch
const vectorOf = (value: number) => Array<number>(CONFIG.dimensions).fill(value)
const linesOf = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
const files = {
  'README.md': '# Hono',
  'src/values.ts': Array.from({ length: 20 }, (_, i) => `export const value${i} = ${i}`).join('\n'),
}

/** 受け取った本文を記録する、偽の埋め込みの関数。 */
function recorder(value = 0.25) {
  const requests: string[][] = []
  const embed: Embed = async texts => {
    requests.push(texts)
    return texts.map(() => vectorOf(value))
  }
  return { requests, embed }
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
})

describe('埋め込みの計算', () => {
  it('種類ごとに 16 件ずつ計算し、NDJSON に書き出す', async () => {
    const config = project(files)
    const { requests, embed } = recorder()
    const progress = vi.fn<(index: string, done: number, total: number) => void>()
    await buildIndexes(config, await splitFiles(config), embed, { progress })

    expect(requests.map(texts => texts.length)).toEqual([1, 16, 4])
    // 検索の手がかりになるように、パスも本文と一緒に埋め込む。
    expect(requests[0][0]).toBe('README.md\n# Hono')
    expect(progress.mock.calls).toEqual([['docs', 0, 1], ['docs', 1, 1], ['source', 0, 20], ['source', 16, 20], ['source', 20, 20]])
    const [docs, source, tests] = config.indexes.map(index => linesOf(index.file))
    expect(docs).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{64}$/), metadata: { repository: 'repo', kind: 'docs', path: 'README.md', text: '# Hono' }, values: vectorOf(0.25) }])
    expect(source).toHaveLength(20)
    expect(source[19].metadata.text).toBe('export const value19 = 19')
    // 資料のない種類にも、空のファイルを作る。登録し直すときに、前回の資料を残さないためである。
    expect(tests).toEqual([])
  })

  it('本文が前回と同じ断片は、前回のベクトルを使う', async () => {
    const config = project(files)
    await buildIndexes(config, await splitFiles(config), recorder(0.25).embed, { reuse: true })
    writeFileSync(join(config.root, 'src/new.ts'), 'export const added = true')

    const { requests, embed } = recorder(0.5)
    await buildIndexes(config, await splitFiles(config), embed, { reuse: true })
    expect(requests).toEqual([['src/new.ts\nexport const added = true']])
    expect(linesOf(config.indexes[1].file).map(line => line.values[0]).sort()).toEqual([...Array(20).fill(0.25), 0.5])
  })

  it('モデルを変えたあとは、前のモデルのベクトルを使わない', async () => {
    const config = project(files)
    await buildIndexes(config, await splitFiles(config), recorder().embed, { reuse: true })
    writeFileSync(join(config.dir, 'data/models.json'), JSON.stringify({ docs: '@cf/other/model', source: CONFIG.embedding, tests: CONFIG.embedding }))
    const { requests, embed } = recorder()
    await buildIndexes(config, await splitFiles(config), embed, { reuse: true })
    expect(requests).toEqual([['README.md\n# Hono']])
  })

  it('途中で失敗したら、前回のファイルを残し、次は計算の済んだ分から続ける', async () => {
    const config = project(files)
    await buildIndexes(config, await splitFiles(config), recorder(0.25).embed)
    const source = config.indexes[1].file, before = readFileSync(source, 'utf8')

    // source の 2 回目の計算で失敗させる。
    let requests = 0
    const failing: Embed = async texts => {
      if (++requests === 3) throw new Error('Authentication error')
      return texts.map(() => vectorOf(0.5))
    }
    writeFileSync(join(config.dir, 'data/models.json'), '{}')
    const chunks = await splitFiles(config)
    await expect(buildIndexes(config, chunks, failing, { reuse: true })).rejects.toThrow('Authentication error')
    expect(readFileSync(source, 'utf8')).toBe(before)

    const next = recorder(0.75)
    await buildIndexes(config, chunks, next.embed, { reuse: true })
    expect(next.requests.map(texts => texts.length)).toEqual([4])
    expect(linesOf(source).map(line => line.values[0])).toEqual([...Array(16).fill(0.5), ...Array(4).fill(0.75)])
    expect(existsSync(`${source}.partial`)).toBe(false)
  })

  it('同時に送る数を増やしても、ファイルの順は変わらない', async () => {
    const config = project(files)
    const chunks = await splitFiles(config)
    await buildIndexes(config, chunks, recorder().embed, { concurrency: 4 })
    expect(linesOf(config.indexes[1].file).map(line => line.id)).toEqual(chunks.filter(chunk => chunk.metadata.kind === 'source').map(chunk => chunk.id))
  })

  it.each([
    ['数の足りない', () => []],
    ['次元の違う', (texts: string[]) => texts.map(() => [0.5])],
  ])('%s ベクトルが返ってきたら、書き出さない', async (_, vectors) => {
    const config = project(files)
    await expect(buildIndexes(config, await splitFiles(config), async texts => vectors(texts))).rejects.toThrow('Workers AI returned unexpected vectors')
    expect(existsSync(config.indexes[0].file)).toBe(false)
  })
})

describe('Workers AI の REST API', () => {
  /** 決まった応答を順に返す、偽の fetch に替える。 */
  function respondWith(...responses: (() => Response)[]) {
    const calls: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return responses[Math.min(calls.length, responses.length) - 1]()
    }) as typeof fetch
    return calls
  }
  const success = () => Response.json({ success: true, result: { data: [vectorOf(0.5)] } })

  it('トークンを付けて呼び出し、ベクトルを返す', async () => {
    const calls = respondWith(success)
    expect(await embedWithToken('account-id', 'api-token')(['本文'])).toEqual([vectorOf(0.5)])
    expect(calls[0].url).toBe('https://api.cloudflare.com/client/v4/accounts/account-id/ai/run/@cf/baai/bge-m3')
    expect(new Headers(calls[0].init.headers).get('authorization')).toBe('Bearer api-token')
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ text: ['本文'] })
  })

  it('混雑や通信の切断のときだけ、5 回まで試す', async () => {
    const calls = respondWith(() => new Response('busy', { status: 429 }), () => { throw new TypeError('fetch failed') }, success)
    expect(await embedWithToken('account-id', 'api-token', 0)(['本文'])).toEqual([vectorOf(0.5)])
    expect(calls).toHaveLength(3)

    const busy = respondWith(() => new Response('busy', { status: 503 }))
    await expect(embedWithToken('account-id', 'api-token', 0)(['本文'])).rejects.toThrow('Workers AI returned 503: busy')
    expect(busy).toHaveLength(5)
  })

  it('権限のないトークンは、やり直さずに、ほかのエラーと区別する', async () => {
    const calls = respondWith(() => Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 }))
    const error = await embedWithToken('account-id', 'api-token', 0)(['本文']).catch(reason => reason)
    expect(error).toBeInstanceOf(AccessError)
    expect(error.message).toContain('Authentication error')
    expect(calls).toHaveLength(1)
  })
})

describe('登録するファイルの分割', () => {
  const split = (input: string, out: string, ...limits: string[]) =>
    execFileSync('node', ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../scripts/ndjson-batches.ts'), input, out, ...limits], { encoding: 'utf8' }).trim().split('\n')

  it('行数とバイト数の上限ごとにファイルを分け、空行を除く', () => {
    const { dir } = project({})
    const input = join(dir, 'vectors.ndjson')
    writeFileSync(input, ['{"id":"1"}', '{"id":"2"}', '', '{"id":"3"}', '{"id":"4"}', '{"id":"5"}', ''].join('\n'))
    expect(split(input, join(dir, 'lines'), '2').map(file => linesOf(file).map(line => line.id))).toEqual([['1', '2'], ['3', '4'], ['5']])
    // 1 行は、改行を含めて 11 バイトである。
    expect(split(input, join(dir, 'bytes'), '1000', '33').map(file => linesOf(file).map(line => line.id))).toEqual([['1', '2', '3'], ['4', '5']])
  })
})
