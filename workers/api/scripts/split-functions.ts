import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import type { RecursiveCharacterTextSplitter } from '@langchain/textsplitters'
import type { Chunk } from '../src/rag/config.ts'
import type { Config } from './config.ts'
import { extractFunctions, type FunctionRow } from './functions/index.ts'

/** 登録する関数の行。`path` は出典のパスである。 */
export type SourceRow = FunctionRow & { path: string }

const isIds = (value: unknown) => Array.isArray(value) && value.every(id => typeof id === 'string')
const isRow = (row: FunctionRow) =>
  [row.id, row.kind, row.file, row.code, row.text].every(value => typeof value === 'string')
  && Number.isInteger(row.start) && Number.isInteger(row.end)
  && isIds(row.links?.calls) && isIds(row.links.implementations) && isIds(row.links.calledBy)

/** 作成済みの JSONL を読む。1 行は、`extractFunctions()` が返す行と同じ形である。 */
function readRows(file: string): FunctionRow[] {
  return readFileSync(file, 'utf8').split('\n').flatMap((line, i) => {
    if (!line.trim()) return []
    let row
    try {
      row = JSON.parse(line)
    } catch {
      // JSON として読めない行は、下の確認で見つける。
    }
    if (!row || !isRow(row)) throw new Error(`Line ${i + 1} is not a function row: ${file}`)
    return [row]
  })
}

/** `functions` の設定に従って、関数ごとの行を用意する。作成済みの JSONL の行では、`file` が出典のパスになる。 */
export function functionRows({ root, exclude, functions }: Config): SourceRow[] {
  if (!functions) return []
  if ('file' in functions) return readRows(resolve(root, functions.file)).map(row => ({ ...row, path: row.file }))
  return extractFunctions(root, exclude, functions).map(row => ({ ...row, path: posix.join(functions.targets[row.root].directory, row.file) }))
}

/** 検索先のインデックスを決めた行と、本文が同じ行をまとめたもの。 */
type IndexedRow = SourceRow & { index: string }
type MergedRow = IndexedRow & { sameAs: string[] }

/**
 * 同じインデックスに入る行のうち、本文が同じものを 1 つにまとめる。同じ関数が複数のアプリにあっても、検索の結果に同じ本文が並ばないようにするためである。
 * ID の順で最初の行を残し、ほかの行の ID を `sameAs` に入れる。つながりのある行の ID は、残した行の ID に置き換え、登録しない行の ID は除く。
 */
export function mergeRows(rows: IndexedRow[]): MergedRow[] {
  const groups = [...Map.groupBy([...rows].sort((a, b) => a.id < b.id ? -1 : 1), ({ index, text }) => JSON.stringify([index, text])).values()]
  const kept = new Map(groups.flatMap(group => group.map(row => [row.id, group[0].id])))
  return groups.map(group => {
    const [first, ...same] = group
    const linked = (key: keyof FunctionRow['links']) =>
      [...new Set(group.flatMap(row => row.links[key]).flatMap(id => kept.get(id) ?? []))].filter(id => id !== first.id)
    return { ...first, sameAs: same.map(row => row.id), links: { calls: linked('calls'), implementations: linked('implementations'), calledBy: linked('calledBy') } }
  })
}

/** 1 行を 1 つの断片にする。`splitter` の大きさを超える行だけを分け、断片ごとに行番号を求める。 */
export async function splitRow({ id, kind, index, path, text, code, start, sameAs, links }: MergedRow, splitter: RecursiveCharacterTextSplitter): Promise<Omit<Chunk, 'repository' | 'commit'>[]> {
  const documents = await splitter.createDocuments([text])
  // 本文の初めにある、名前と説明の行数。この部分には、ソースの行番号がない。
  const words = text.split('\n').length - code.split('\n').length
  const lineOf = (line: number) => start + Math.max(0, line - 1 - words)
  const listOf = (ids: string[]) => ids.length ? ids : undefined
  return documents.map(({ pageContent, metadata: { loc } }, part) => ({
    kind: index, path, text: pageContent,
    symbol: id, symbolKind: kind, start: lineOf(loc.lines.from), end: lineOf(loc.lines.to), part, parts: documents.length,
    sameAs: listOf(sameAs), calls: listOf(links.calls), implementations: listOf(links.implementations), calledBy: listOf(links.calledBy),
  }))
}
