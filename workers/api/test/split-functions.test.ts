import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildIndexes } from '../scripts/build-indexes.ts'
import type { Config } from '../scripts/config.ts'
import { splitFiles } from '../scripts/split.ts'
import { CONFIG, type Chunk } from '../src/rag/config.ts'
import { project } from './project.ts'

const idOf = (symbol: string, part = 0) => createHash('sha256').update(JSON.stringify(['repo', symbol, part])).digest('hex')
const metadataOf = async (config: Config) => (await splitFiles(config)).map(({ metadata }) => metadata)
/** 関数ごとに登録した断片を、ID から求められるようにする。 */
const bySymbol = (chunks: Chunk[]) => new Map(chunks.filter(({ symbol }) => symbol).map(chunk => [`${chunk.symbol}${chunk.part ? `/${chunk.part}` : ''}`, chunk]))

const files = {
  'apps/hono/cart.ts': "import { priceOf } from './price'\nexport interface Cart { total: number }\n/** 合計を計算する。 */\nexport function total(items: string[]) {\n  return items.map(priceOf).length\n}\nexport const empty = () => total([])\n",
  'apps/hono/price.ts': 'export function priceOf(item: string) { return item.length }\n',
  'apps/next/cart.ts': "import { priceOf } from './price'\n/** 合計を計算する。 */\nexport function total(items: string[]) {\n  return items.map(priceOf).length\n}\nexport function page() { return total([]) }\n",
  'apps/next/price.ts': '// 定価\nexport function priceOf(item: string) { return item.length }\n',
  'apps/next/price.test.ts': "import { priceOf } from './price'\nfunction check() { return priceOf('a') }\n",
  'README.md': '# Shop',
}
const functions = { targets: { hono: { directory: 'apps/hono' }, next: { directory: 'apps/next' } } }

describe('関数ごとの登録', () => {
  it('関数を 1 つの断片にし、本文が同じ関数をまとめ、ほかの文はファイルから分割する', async () => {
    const config = project(files, { functions })
    const chunks = await splitFiles(config)
    const total = chunks.find(({ id }) => id === idOf('hono:cart.ts#total'))
    expect(total?.metadata).toEqual({
      repository: 'repo', commit: undefined, kind: 'source', path: 'apps/hono/cart.ts',
      text: 'total\n合計を計算する。\nexport function total(items: string[]) {\n  return items.map(priceOf).length\n}',
      symbol: 'hono:cart.ts#total', symbolKind: 'function', start: 4, end: 6, part: 0, parts: 1, sameAs: ['next:cart.ts#total'],
      // まとめた関数の ID は、残した関数の ID に置き換わる。
      calls: ['hono:price.ts#priceOf'], calledBy: ['next:cart.ts#page'],
    })
    expect(chunks.map(({ metadata: { kind, path, symbol, text } }) => [kind, path, symbol ?? text.trim()])).toEqual([
      ['docs', 'README.md', '# Shop'],
      ['source', 'apps/hono/cart.ts', "import { priceOf } from './price'"],
      ['source', 'apps/hono/cart.ts', 'export interface Cart { total: number }'],
      ['source', 'apps/hono/cart.ts', 'export const empty = () => total([])'],
      ['source', 'apps/next/cart.ts', "import { priceOf } from './price'"],
      ['tests', 'apps/next/price.test.ts', "import { priceOf } from './price'"],
      ['source', 'apps/hono/cart.ts', 'hono:cart.ts#total'],
      ['source', 'apps/hono/price.ts', 'hono:price.ts#priceOf'],
      ['source', 'apps/next/cart.ts', 'next:cart.ts#page'],
      ['tests', 'apps/next/price.test.ts', 'next:price.test.ts#check'],
    ])
    // classify が undefined を返したファイルの関数は登録せず、つながりからも除く。
    const only = bySymbol(await metadataOf({ ...config, include: [], classify: path => path.endsWith('price.ts') ? undefined : 'source' }))
    expect([...only.keys()]).toEqual(['hono:cart.ts#total', 'next:cart.ts#page', 'next:price.test.ts#check'])
    expect(only.get('hono:cart.ts#total')!.calls).toBeUndefined()
    await expect(splitFiles({ ...config, include: [], classify: () => 'guides' })).rejects.toThrow('classify returned unknown index "guides": apps/hono/cart.ts')
  })

  it('1800 文字を超える関数だけを分け、断片ごとに行番号を付ける', async () => {
    const body = Array.from({ length: 120 }, (_, i) => `  console.log('line ${i + 5}')`)
    const code = ['export function long() {', ...body, '}']
    const config = project({ 'src/long.ts': ['// 長い関数', '', '/** 長い関数。 */', ...code].join('\n') }, { functions: { targets: { app: { directory: 'src' } } }, include: [] })
    const chunks = await metadataOf(config)
    expect(chunks.map(({ symbol, part, parts }) => [symbol, part, parts])).toEqual([['app:long.ts#long', 0, 2], ['app:long.ts#long', 1, 2]])
    for (const { text, start, end, part } of chunks) {
      const lines = code.slice(start! - 4, end! - 3).join('\n').trim()
      expect(text).toBe(part ? lines : `long\n長い関数。\n${lines}`)
      expect(text.length).toBeLessThanOrEqual(1800)
    }
    // 2 つの断片は、少し重なる。
    expect([chunks[0].start, chunks[1].end, chunks[1].start! <= chunks[0].end!]).toEqual([4, 125, true])
  })

  it('作成済みの JSONL を読み、行の file を出典のパスにする', async () => {
    const row = { id: 'core:a.ts#a', kind: 'function', root: 'core', file: 'a.ts', start: 3, end: 3, code: 'function a() {}', text: 'a\nfunction a() {}', links: { calls: ['core:none.ts#none'], implementations: [], calledBy: [] } }
    const config = project({ 'rows.jsonl': `${JSON.stringify(row)}\n\n` }, { functions: { file: 'rows.jsonl' }, include: [] })
    expect(await splitFiles(config)).toEqual([{
      id: idOf('core:a.ts#a'),
      metadata: { repository: 'repo', commit: undefined, kind: 'source', path: 'a.ts', text: 'a\nfunction a() {}', symbol: 'core:a.ts#a', symbolKind: 'function', start: 3, end: 3, part: 0, parts: 1 },
    }])
    for (const broken of ['{', '[]', 'null', JSON.stringify({ ...row, start: '3' }), JSON.stringify({ ...row, links: { calls: [] } })]) {
      writeFileSync(join(config.root, 'rows.jsonl'), `${JSON.stringify(row)}\n${broken}`)
      await expect(splitFiles(config)).rejects.toThrow('Line 2 is not a function row')
    }
  })

  it('metadata が 10 KiB を超えるときは、本文を残して、つながりの一覧を短くする', async () => {
    const callers = Array.from({ length: 600 }, (_, i) => `export function caller${i}() { return used('あ') }`)
    const config = project({ 'src/used.ts': ['export function used(a: string) { return a }', ...callers].join('\n') }, { functions: { targets: { app: { directory: 'src' } } }, include: [] })
    const used = bySymbol(await metadataOf(config)).get('app:used.ts#used')!
    const size = Buffer.byteLength(JSON.stringify(used))
    expect(size).toBeLessThanOrEqual(10_240)
    expect(size).toBeGreaterThan(10_000)
    expect(used.calledBy).toEqual(callers.map((_, i) => `app:used.ts#caller${i}`).sort().slice(0, used.calledBy!.length))
    expect(used.text).toBe('used\nexport function used(a: string) { return a }')
  })

  it('関数の本文が変わっても ID は変わらず、本文が変わった関数だけを計算し直す', async () => {
    const config = project(files, { functions, include: [] })
    const embedded: string[][] = []
    const embed = async (texts: string[]) => {
      embedded.push(texts)
      return texts.map(() => Array<number>(CONFIG.dimensions).fill(embedded.length))
    }
    const build = async () => {
      await buildIndexes(config, await splitFiles(config), embed, { reuse: true })
      return new Map(readFileSync(config.indexes[1].file, 'utf8').trim().split('\n').map(line => JSON.parse(line)).map(line => [line.id, line]))
    }
    const before = await build()
    // 2 行足すと、total の行番号が変わる。priceOf は本文が変わる。
    writeFileSync(join(config.root, 'apps/hono/cart.ts'), `\n\n${files['apps/hono/cart.ts']}`)
    for (const app of ['hono', 'next']) writeFileSync(join(config.root, `apps/${app}/price.ts`), 'export function priceOf(item: string) { return item.length * 2 }\n')
    embedded.length = 0
    const after = await build()
    expect([...after.keys()]).toEqual([...before.keys()])
    expect(embedded).toEqual([['apps/hono/price.ts\npriceOf\nexport function priceOf(item: string) { return item.length * 2 }']])
    expect(after.get(idOf('hono:cart.ts#total')).metadata).toMatchObject({ start: 6, end: 8 })
    expect(after.get(idOf('hono:price.ts#priceOf')).metadata.text).toContain('* 2')
  })
})
