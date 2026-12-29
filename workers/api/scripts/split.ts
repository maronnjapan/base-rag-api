import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, globSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters'
import type { Hit } from '../src/rag/config.ts'
import type { Config } from './config.ts'
import { splitCode } from './split-code.ts'
import { splitDocs } from './split-docs.ts'

// 断片の大きさ（SPEC §8）。文字数で数える。Embedding のモデルのトークン数ではない。
const splitter = new RecursiveCharacterTextSplitter({ chunkSize: 1800, chunkOverlap: 200 })

/** 拡張子に合った構文木で分割する。Markdown と JavaScript、TypeScript のほかは、このあとの文字数による分割だけになる。 */
function sections(path: string, text: string) {
  if (/\.mdx?$/i.test(path)) return splitDocs(path, text)
  if (/\.([cm]?[jt]s|[jt]sx)$/i.test(path)) return splitCode(path, text)
  return [text]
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

/** `root` の下から `include` に合うファイルを集め、`classify` が決めた種類の断片にする（SPEC §14）。 */
export async function splitFiles({ root, include, exclude, classify, indexes }: Config) {
  const repository = basename(root), commit = headCommit(root), chunks = new Map<string, Hit>()
  // シンボリックリンクの先にあるファイルは集めない。root の外にあるファイルを登録しないためである。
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
  if (!chunks.size) throw new Error(`No text to register in ${root}`)
  return [...chunks.values()]
}
