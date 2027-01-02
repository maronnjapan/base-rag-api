/**
 * TypeScript のソースから関数ごとの行を取り出し、JSONL に書き出す。リポジトリの直下で、`pnpm functions` として実行する。
 * 対象のディレクトリとファイルは、`rag.config.ts` の `functions` で選ぶ。
 *
 *   pnpm functions            `data/functions.jsonl` に書き出す
 *   pnpm functions <出力先>   指定したファイルに書き出す
 *
 * Cloudflare には接続しない。登録の前に、取り出す関数と説明を確かめるときに使う。
 * 登録するときは、`build-vectors.ts` が同じ行を取り出すので、先に実行する必要はない。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { extractFunctions } from './functions/index.ts'
import { loadConfig } from './load-config.ts'

function fail(message: string): never {
  console.error(`エラー: ${message}`)
  process.exit(1)
}

const { dir, root, exclude, functions } = loadConfig()
const output = process.argv[2] ? resolve(process.argv[2]) : join(dir, 'data/functions.jsonl')
if (!functions || !('targets' in functions)) fail('rag.config.ts の functions に、関数を取り出す対象（targets）を書いてください。書き方は README.md の「関数ごとに登録する」にあります。')
try {
  const rows = extractFunctions(root, exclude, functions)
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, rows.map(row => `${JSON.stringify(row)}\n`).join(''))
  for (const [target, { length }] of Map.groupBy(rows, row => row.root)) console.log(`  ${target}: ${length} 行`)
  console.log(`${rows.length} 行を書き出しました: ${output}`)
} catch (error) {
  fail(`関数を取り出せませんでした。rag.config.ts の root と functions を確かめてください。\n  ${error instanceof Error ? error.message : error}`)
}
