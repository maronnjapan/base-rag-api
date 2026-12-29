// Vectorize のインデックスにあるベクトルの ID を扱います。
//
// setup.sh は、はじめからあったインデックスに足すベクトルの ID を、.production/ のファイルに残します。
// destroy.sh は、その ID のベクトルだけを消し、インデックスとほかのベクトルを残します。
//
//   node vectors.mjs add <NDJSON> <今ある ID> <記録のファイル>
//     これから登録するベクトルのうち、インデックスにまだない ID を、記録に加えます。記録にある ID の件数を出力します。
//   node vectors.mjs batches recorded <記録のファイル> <1 回に消す件数>
//   node vectors.mjs batches listed <今ある ID> <1 回に消す件数>
//     ファイルにある ID を件数ごとに分け、cf vectorize vectors bulk-delete の --body に渡す JSON を、NUL 区切りで出力します。
//
// 「今ある ID」は、インデックスから読んだ ID の一覧です。1 行に 1 つの ID を、JSON の文字列で書きます（steps/20-resources.sh の list_vector_ids）。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { replaceFile } from './settings.mjs'

/** 足したベクトルの ID を残すファイルです。 */
export const addedVectorsFile = (stateDir, index) => join(stateDir, `added-vectors-${index}.json`)

/** 記録にある ID を返します。記録のファイルがなければ undefined を返します。 */
export function readAddedVectors(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
}

const linesOf = file => readFileSync(file, 'utf8').split('\n').filter(Boolean)

/** インデックスから読んだ ID の一覧です。 */
const readListedVectors = file => linesOf(file).map(line => JSON.parse(line))

/** 記録にある ID と、インデックスにまだない ID を合わせます。 */
export function addedVectors(recorded, uploading, existing) {
  const known = new Set(existing)
  return [...new Set([...recorded, ...uploading.filter(id => !known.has(id))])]
}

/** ID を、1 回のコマンドで消す件数ごとに分けます。 */
export function deleteBatches(ids, size) {
  return Array.from({ length: Math.ceil(ids.length / size) }, (_, index) => ids.slice(index * size, (index + 1) * size))
}

function main() {
  const [command, ...files] = process.argv.slice(2)
  if (command === 'add' && files.length === 3) {
    const [vectors, listed, record] = files
    const ids = addedVectors(
      readAddedVectors(record) ?? [],
      linesOf(vectors).map(line => JSON.parse(line).id),
      readListedVectors(listed),
    )
    replaceFile(record, JSON.stringify(ids))
    process.stdout.write(String(ids.length))
  } else if (command === 'batches' && ['recorded', 'listed'].includes(files[0]) && files.length === 3 && Number(files[2]) > 0) {
    const [source, file, size] = files
    const ids = source === 'recorded' ? (readAddedVectors(file) ?? []) : readListedVectors(file)
    process.stdout.write(deleteBatches(ids, Number(size)).map(batch => `${JSON.stringify({ ids: batch })}\0`).join(''))
  } else {
    throw new Error('使い方は、このファイルの先頭のコメントにあります。')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
