import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONFIG, type Hit } from '../src/rag/config.ts'
import type { Config } from './config.ts'
import type { Embed } from './embed.ts'

interface Options {
  /** 同時に送るリクエストの数。 */
  concurrency?: number
  /** 前回の結果と、途中で止まった実行の結果から、本文が同じ断片のベクトルを使い回すか。 */
  reuse?: boolean
  /** 埋め込みの計算を終えた件数を受け取る関数。 */
  progress?: (index: string, done: number, total: number) => void
}

/** 1 回のリクエストで送る断片の数。 */
const BATCH_SIZE = 16

const linesOf = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []

/** 埋め込む文字列。検索の手がかりになるように、パスも本文と一緒に埋め込む。 */
const inputOf = ({ metadata }: Pick<Hit, 'metadata'>) => `${metadata.path}\n${metadata.text}`

/** NDJSON の各行から、埋め込んだ文字列とベクトルの組を読む。書きかけで終わった行と、本文のない行は捨てる。 */
function readVectors(file: string) {
  return linesOf(file).flatMap(line => {
    try {
      const { metadata, values, model } = JSON.parse(line)
      return metadata && values?.length === CONFIG.dimensions ? [{ input: inputOf({ metadata }), values, model }] : []
    } catch {
      return []
    }
  })
}

/** 分割した資料の埋め込みを計算し、種類ごとの NDJSON に書き出す（SPEC §16）。 */
export async function buildIndexes({ indexes }: Pick<Config, 'indexes'>, chunks: Hit[], embed: Embed, { concurrency = 1, reuse = false, progress }: Options = {}): Promise<void> {
  // どのモデルのベクトルかを、種類ごとに記録する。モデルを変えたあとに、前のモデルのベクトルを使い回さないためである。
  const modelsFile = join(dirname(indexes[0].file), 'models.json')
  const models: Record<string, string> = existsSync(modelsFile) ? JSON.parse(readFileSync(modelsFile, 'utf8')) : {}
  for (const index of indexes) {
    const group = chunks.filter(chunk => chunk.metadata.kind === index.name)
    const partial = `${index.file}.partial`, vectors = new Map<string, number[]>()
    mkdirSync(dirname(index.file), { recursive: true })
    if (reuse) {
      if (models[index.name] === CONFIG.embedding) for (const { input, values } of readVectors(index.file)) vectors.set(input, values)
      for (const { input, values, model } of readVectors(partial)) if (model === CONFIG.embedding) vectors.set(input, values)
    }
    // 関数の断片は、本文が変わっても ID が変わらない。そのため、ID ではなく、埋め込む文字列が同じかどうかを比べる。
    const missing = group.filter(chunk => !vectors.has(inputOf(chunk))), batches: typeof group[] = []
    for (let i = 0; i < missing.length; i += BATCH_SIZE) batches.push(missing.slice(i, i + BATCH_SIZE))
    let done = group.length - missing.length
    if (batches.length) progress?.(index.name, done, group.length)
    const workers = await Promise.allSettled(Array.from({ length: concurrency }, async () => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        try {
          const values = await embed(batch.map(inputOf))
          if (values.length !== batch.length || values.some(vector => vector.length !== CONFIG.dimensions)) throw new Error('Workers AI returned unexpected vectors')
          batch.forEach((chunk, i) => vectors.set(inputOf(chunk), values[i]))
          if (reuse) appendFileSync(partial, batch.map((chunk, i) => JSON.stringify({ ...chunk, model: CONFIG.embedding, values: values[i] }) + '\n').join(''))
        } catch (error) {
          // 1 つの組が失敗したら、残りの組を送らない。
          batches.length = 0
          throw error
        }
        done += batch.length
        progress?.(index.name, done, group.length)
      }
    }))
    for (const worker of workers) if (worker.status === 'rejected') throw worker.reason
    // 種類ごとに、埋め込みの計算がすべて終わってから書く。途中で失敗しても、書きかけのファイルは残らない。
    writeFileSync(index.file, group.map(chunk => JSON.stringify({ ...chunk, values: vectors.get(inputOf(chunk)) }) + '\n').join(''))
    models[index.name] = CONFIG.embedding
    writeFileSync(modelsFile, JSON.stringify(models))
    rmSync(partial, { force: true })
  }
}
