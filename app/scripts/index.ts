import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONFIG } from '../src/config.ts'
import { embed, signedInToken, type Embed } from './cloudflare.ts'
import { loadConfig, type Config } from './config.ts'
import { splitFiles } from './split.ts'

type Options = {
  /** Embedding の呼び出し方。省くと .env の認証情報で Workers AI を呼ぶ。 */
  embed?: Embed
  /** 同時に送るリクエストの数。 */
  concurrency?: number
  /** 前回の結果と中断した実行の結果から、本文が同じチャンクのベクトルを使い回すか。 */
  reuse?: boolean
  /** Embedding を終えた件数を受け取る関数。 */
  progress?: (index: string, done: number, total: number) => void
}

const linesOf = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []

/** NDJSON の各行から、ID とベクトルの組を読む。書きかけで終わった行は捨てる。 */
function readVectors(file: string) {
  return linesOf(file).flatMap(line => {
    try {
      const { id, values, model } = JSON.parse(line)
      return id && values?.length === CONFIG.dimensions ? [{ id, values, model }] : []
    } catch {
      return []
    }
  })
}

/** チャンク分割 → Embedding → Index ごとの NDJSON 出力 (SPEC §16)。 */
export async function buildIndexes(config: Config, { embed: run = embed, concurrency = 1, reuse = false, progress }: Options = {}) {
  const chunks = await splitFiles(config)
  // どのモデルのベクトルかを Index ごとに記録する。モデルを変えたあとに、前のモデルのベクトルを使い回さないため。
  const modelsFile = join(dirname(config.indexes[0].file), 'models.json')
  const models: Record<string, string> = existsSync(modelsFile) ? JSON.parse(readFileSync(modelsFile, 'utf8')) : {}
  for (const index of config.indexes) {
    const group = chunks.filter(chunk => chunk.metadata.kind === index.name)
    const partial = `${index.file}.partial`, vectors = new Map<string, number[]>()
    mkdirSync(dirname(index.file), { recursive: true })
    if (reuse) {
      if (models[index.name] === CONFIG.embedding) for (const { id, values } of readVectors(index.file)) vectors.set(id, values)
      for (const { id, values, model } of readVectors(partial)) if (model === CONFIG.embedding) vectors.set(id, values)
    }
    // ID はパスと本文から決まるので、ID が同じチャンクは Embedding の結果も同じになる。
    const missing = group.filter(chunk => !vectors.has(chunk.id)), batches: typeof group[] = []
    for (let i = 0; i < missing.length; i += 16) batches.push(missing.slice(i, i + 16))
    let done = group.length - missing.length
    if (batches.length) progress?.(index.name, done, group.length)
    const workers = await Promise.allSettled(Array.from({ length: concurrency }, async () => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        const values = await run(batch.map(({ metadata }) => `${metadata.path}\n${metadata.text}`)).catch(error => {
          // 1 つの組が失敗したら、残りの組を送らない。
          batches.length = 0
          throw error
        })
        batch.forEach((chunk, j) => vectors.set(chunk.id, values[j]))
        if (reuse) appendFileSync(partial, batch.map((chunk, j) => JSON.stringify({ id: chunk.id, model: CONFIG.embedding, values: values[j] }) + '\n').join(''))
        done += batch.length
        progress?.(index.name, done, group.length)
      }
    }))
    for (const worker of workers) if (worker.status === 'rejected') throw worker.reason
    // Index の Embedding がすべて終わってから書くので、途中で失敗しても書きかけのファイルは残らない。
    writeFileSync(index.file, group.map(chunk => JSON.stringify({ ...chunk, values: vectors.get(chunk.id) }) + '\n').join(''))
    models[index.name] = CONFIG.embedding
    writeFileSync(modelsFile, JSON.stringify(models))
    rmSync(partial, { force: true })
    console.log(`${index.name}: ${group.length} chunks`)
  }
}

if (import.meta.main) {
  // .env に API トークンが無ければ、wrangler login の認証情報を使う。
  process.env.WORKERS_AI_API_TOKEN ||= signedInToken() ?? ''
  await buildIndexes(await loadConfig())
}
