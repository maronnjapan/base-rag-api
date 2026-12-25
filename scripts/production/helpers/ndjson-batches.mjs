// NDJSON（1 行に 1 件のベクトル）を、Vectorize に 1 回で送れる大きさのファイルに分けます。
//
// cf vectorize vectors upsert は、渡したファイルをそのまま 1 回のリクエストで送ります。
// 大きいファイルをそのまま渡すと受け付けられないので、行数とバイト数の上限で分けてから送ります。
//
// 使い方: node ndjson-batches.mjs <入力> <出力先のフォルダー> [行数の上限] [バイト数の上限]
// 書き出したファイルのパスを、1 行に 1 つ出力します。
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [input, outputDir, maxLinesText = '1000', maxBytesText = String(50 * 1024 * 1024)] = process.argv.slice(2)
if (!input || !outputDir) {
  console.error('使い方: node ndjson-batches.mjs <入力> <出力先のフォルダー> [行数の上限] [バイト数の上限]')
  process.exit(1)
}
const maxLines = Number(maxLinesText)
const maxBytes = Number(maxBytesText)

mkdirSync(outputDir, { recursive: true, mode: 0o700 })
let lines = []
let bytes = 0
let count = 0

function flush() {
  if (lines.length === 0) return
  count += 1
  const file = join(outputDir, `batch-${String(count).padStart(5, '0')}.ndjson`)
  writeFileSync(file, lines.join('\n') + '\n')
  console.log(file)
  lines = []
  bytes = 0
}

for await (const line of createInterface({ input: createReadStream(input), crlfDelay: Infinity })) {
  if (line.trim() === '') continue
  const size = Buffer.byteLength(line) + 1
  if (lines.length >= maxLines || (lines.length > 0 && bytes + size > maxBytes)) flush()
  lines.push(line)
  bytes += size
}
flush()
