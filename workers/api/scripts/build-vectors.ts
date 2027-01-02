/**
 * API が検索する資料のデータ（種類ごとの NDJSON）を作る。リポジトリ直下の `setup.sh` が実行する。
 *
 *   node build-vectors.ts sources   収集元のディレクトリに、ファイルがあることを確かめる
 *   node build-vectors.ts build     ファイルを分割し、Workers AI で埋め込みを計算して、`data/` に書き出す
 *
 * 本文が前回と同じ断片は、前回のベクトルをそのまま使う。途中で止まったときは、計算の済んだ分から続ける。
 * API Worker には資料を登録するエンドポイントがない。登録は、このスクリプトと `cf vectorize` で、人の権限を使って行う。
 *
 * 環境変数
 *   BUILD_CF_BIN、BUILD_CF_CWD   Workers AI を呼び出す cf コマンドと、実行するフォルダー
 *   WORKERS_AI_API_TOKEN         あれば、cf の代わりに REST API を、このトークンで呼び出す
 *   CLOUDFLARE_ACCOUNT_ID        REST API で使うアカウントの ID
 *
 * 終了コード 4 は、Workers AI を呼び出せなかったことを表す。
 */
import { buildIndexes } from './build-indexes.ts'
import { AccessError, embedWithCf, embedWithToken } from './embed.ts'
import { loadConfig } from './load-config.ts'
import { hasSources, splitFiles } from './split.ts'

const { env } = process
const command = process.argv[2]
if (command !== 'sources' && command !== 'build') {
  console.error('使い方: node build-vectors.ts <sources|build>')
  process.exit(1)
}

const config = loadConfig()

if (command === 'sources') {
  const found = hasSources(config.root)
  console.log(found ? `  収集元: ${config.root}` : `  収集元のディレクトリにファイルがありません: ${config.root}`)
  process.exit(found ? 0 : 1)
}

function fail(message: string, error: unknown): never {
  console.error(`エラー: ${message}`)
  console.error(`  ${String(error instanceof Error ? error.message : error).split('\n').join('\n  ')}`)
  process.exit(error instanceof AccessError ? 4 : 1)
}

const chunks = await splitFiles(config).catch(error => fail('資料を分割できませんでした。rag.config.ts の root、include、exclude、classify、functions を確かめてください。', error))
console.log(`  資料を ${chunks.length} 件に分割しました。`)
if (config.functions) console.log(`  このうち ${chunks.filter(({ metadata }) => metadata.symbol).length} 件は、関数ごとに分けた断片です。`)

const embed = env.WORKERS_AI_API_TOKEN
  ? embedWithToken(env.CLOUDFLARE_ACCOUNT_ID ?? '', env.WORKERS_AI_API_TOKEN)
  : embedWithCf(env.BUILD_CF_BIN ?? 'cf', env.BUILD_CF_CWD)
let reported = ''
await buildIndexes(config, chunks, embed, {
  concurrency: 4,
  reuse: true,
  progress(index, done, total) {
    // 1 割進むごとに 1 行だけ表示する。
    const key = `${index}:${Math.floor((done / total) * 10)}`
    if (key !== reported) console.log(`  ${index}: ${total} 件のうち ${done} 件`)
    reported = key
  },
}).catch(error => fail('埋め込みを計算できませんでした。計算の済んだ分は残してあります。', error))
