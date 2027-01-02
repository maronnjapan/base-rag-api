import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters'
import type { Chunk, Hit } from '../src/rag/config.ts'
import type { Config } from './config.ts'
import { findFiles } from './files.ts'
import { splitCode } from './split-code.ts'
import { splitDocs } from './split-docs.ts'
import { functionRows, mergeRows, splitRow } from './split-functions.ts'

// 断片の大きさ（SPEC §8）。文字数で数える。Embedding のモデルのトークン数ではない。
const splitter = new RecursiveCharacterTextSplitter({ chunkSize: 1800, chunkOverlap: 200 })

/** Vectorize が 1 つのベクトルに保存できる metadata の大きさ（10 KiB）。 */
const METADATA_BYTES = 10_240

/** 拡張子に合った構文木で分割する。Markdown と JavaScript、TypeScript のほかは、このあとの文字数による分割だけになる。 */
function sections(path: string, text: string, extracted?: ReadonlySet<number>) {
  if (/\.mdx?$/i.test(path)) return splitDocs(path, text)
  if (/\.([cm]?[jt]s|[jt]sx)$/i.test(path)) return splitCode(path, text, extracted)
  return [text]
}

/** metadata が上限を超えるときは、つながりのある関数の一覧を、後ろから短くする。本文は短くしない。 */
function fit(metadata: Chunk): Chunk {
  const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  let excess = bytesOf(metadata) - METADATA_BYTES
  if (excess <= 0) return metadata
  const fitted = { ...metadata }
  for (const key of ['calledBy', 'implementations', 'calls', 'sameAs'] as const) {
    const ids = [...fitted[key] ?? []]
    // 1 件減らすと、ID と、区切りの 1 文字の分だけ小さくなる。
    while (excess > 0 && ids.length) excess -= bytesOf(ids.pop()) + 1
    fitted[key] = ids.length ? ids : undefined
  }
  if (excess > 0) throw new Error(`Metadata exceeds 10KiB: ${metadata.path}`)
  return fitted
}

/** 収集元のディレクトリに、ファイルが 1 つ以上あるか。 */
export const hasSources = (root: string) =>
  Boolean(statSync(root, { throwIfNoEntry: false })?.isDirectory() && readdirSync(root).length)

/** `root` が Git リポジトリなら、出典として HEAD の SHA を返す。本文は、いつもディレクトリにあるファイルから読む。 */
function headCommit(root: string) {
  if (!existsSync(join(root, '.git'))) return undefined
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return undefined
  }
}

/**
 * `root` の下から `include` に合うファイルを集め、`classify` が決めた種類の断片にする（SPEC §14）。
 * `functions` を設定したときは、関数ごとの行も断片にする。
 * 断片の ID は、ファイルではパスと本文、関数では関数の ID から決まる。関数の断片の ID は、本文が変わっても変わらない。
 */
export async function splitFiles(config: Config) {
  const { root, include, exclude, classify, indexes, functions } = config
  const repository = basename(root), commit = headCommit(root), base = realpathSync(root), chunks = new Map<string, Hit>()
  const kindOf = (path: string) => {
    const kind = classify(path)
    if (kind && !indexes.some(index => index.name === kind)) throw new Error(`classify returned unknown index "${kind}": ${path}`)
    return kind
  }
  const add = (key: unknown[], metadata: Chunk) => {
    const id = createHash('sha256').update(JSON.stringify([repository, ...key])).digest('hex')
    chunks.set(id, { id, metadata: fit(metadata) })
  }

  const rows = functionRows(config), generated = functions !== undefined && 'targets' in functions
  const extracted = Map.groupBy(generated ? rows.filter(row => row.kind === 'function') : [], row => row.path)
  const files = findFiles(base, include, exclude)
  if (!files.length && !rows.length) throw new Error(`No files match include in ${root}`)
  for (const path of files) {
    const kind = kindOf(path)
    if (!kind) continue
    for (const section of sections(path, readFileSync(join(base, path), 'utf8'), new Set(extracted.get(path)?.map(row => row.start)))) {
      for (const text of await splitter.splitText(section)) add([path, text], { repository, commit, kind, path, text })
    }
  }

  const indexed = rows.flatMap(row => {
    const index = kindOf(row.path)
    return index ? [{ ...row, index }] : []
  })
  // 作成済みの JSONL からは、どのコミットのコードかが分からないので、commit を入れない。
  const origin = { repository, commit: generated ? commit : undefined }
  for (const row of mergeRows(indexed)) for (const chunk of await splitRow(row, splitter)) add([row.id, chunk.part], { ...origin, ...chunk })
  if (!chunks.size) throw new Error(`No text to register in ${root}`)
  return [...chunks.values()]
}
