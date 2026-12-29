import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, globSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters'
import type { Hit } from '../src/config.ts'
import type { Config } from './config.ts'
import { splitCode } from './split-code.ts'
import { splitDocs } from './split-docs.ts'

// 初期チャンク設定 (SPEC §8)。文字数ベースで、Embedding モデルのトークン数ではない。
const splitter = new RecursiveCharacterTextSplitter({ chunkSize: 1800, chunkOverlap: 200 })

/** 拡張子に合った AST で分割する。Markdown と JS/TS 以外の拡張子は、後段の文字数による分割だけになる。 */
function sections(path: string, text: string) {
  if (/\.mdx?$/i.test(path)) return splitDocs(path, text)
  if (/\.([cm]?[jt]s|[jt]sx)$/i.test(path)) return splitCode(path, text)
  return [text]
}

/** 収集元のディレクトリに、ファイルが 1 つ以上あるか。 */
export const hasSources = (root: string) =>
  Boolean(statSync(root, { throwIfNoEntry: false })?.isDirectory() && readdirSync(root).length)

/** root が Git リポジトリなら、出典として HEAD の SHA を返す。本文は常にディレクトリ上のファイルから読む。 */
function headCommit(root: string) {
  if (!existsSync(join(root, '.git'))) return undefined
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return undefined
  }
}

/** root 配下から include に一致するファイルを集め、classify が決めた Index 用のチャンクにする (SPEC §14)。 */
export async function splitFiles({ root, include, exclude, classify, indexes }: Config) {
  const repository = basename(root), commit = headCommit(root), chunks = new Map<string, Hit>()
  // シンボリックリンクをたどった先は集めない。root の外にあるファイルを登録しないため。
  const base = realpathSync(root), abs = (file: string) => join(base, file)
  const files = globSync(include, { cwd: base, exclude })
    .filter(file => lstatSync(abs(file)).isFile() && realpathSync(abs(file)) === abs(file)).sort()
  if (!files.length) throw new Error(`No files match include in ${root}`)
  for (const file of files) {
    const path = file.split(sep).join('/'), kind = classify(path)
    if (!kind) continue
    if (!indexes.some(index => index.name === kind)) throw new Error(`classify returned unknown index "${kind}": ${path}`)
    for (const section of sections(path, readFileSync(abs(file), 'utf8'))) {
      for (const text of await splitter.splitText(section)) {
        const metadata = { repository, commit, kind, path, text }
        if (Buffer.byteLength(JSON.stringify(metadata)) > 10240) throw new Error(`Metadata exceeds 10KiB: ${path}`)
        const id = createHash('sha256').update(JSON.stringify([repository, path, text])).digest('hex')
        chunks.set(id, { id, metadata })
      }
    }
  }
  return [...chunks.values()]
}
