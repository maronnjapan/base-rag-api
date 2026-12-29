// API が検索する資料のデータ（インデックスごとの NDJSON）を作ります。
//
//   node build-vectors.mjs sources <リポジトリの直下>  収集元のファイルがなければ、Git リポジトリから取得します
//   node build-vectors.mjs build <リポジトリの直下>    ファイルを分割し、Workers AI で埋め込みを計算して書き出します
//
// 分割と書き出しは、開発用の構成と同じ処理（app/scripts/）を使います。
// 本文が前回と同じ部分は、前回のベクトルをそのまま使います。途中で止まったときは、計算の済んだ分から続けます。
//
// 環境変数
//   BUILD_CF_BIN、BUILD_CF_CWD   Workers AI を呼び出す cf コマンドと、実行するフォルダー
//   WORKERS_AI_API_TOKEN         あれば、cf の代わりに REST API を、このトークンで呼び出します
//   CLOUDFLARE_ACCOUNT_ID        REST API で使うアカウントの ID
//   RAG_SOURCE_REPOSITORY        rag.config.ts の repository の代わりに使う、取得元の URL
//   RAG_PRODUCTION_SOURCE_DIR、RAG_PRODUCTION_DATA_DIR  収集元と書き出す先の場所（テスト用）
//
// 終了コード 4 は、Workers AI を呼び出せなかったことを表します。
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [command, root] = process.argv.slice(2)
const env = process.env
if (!['sources', 'build'].includes(command) || !root) {
  console.error('使い方: node build-vectors.mjs <sources|build> <リポジトリの直下>')
  process.exit(1)
}

const load = path => import(pathToFileURL(join(root, path)).href)
const [{ resolveConfig }, { default: ragConfig }, { hasSources, cloneSources }] = await Promise.all([load('app/scripts/config.ts'), load('rag.config.ts'), load('app/scripts/sources.ts')])
const resolved = resolveConfig(ragConfig, root)
const config = {
  ...resolved,
  root: env.RAG_PRODUCTION_SOURCE_DIR || resolved.root,
  indexes: resolved.indexes.map(index => (env.RAG_PRODUCTION_DATA_DIR ? { ...index, file: join(env.RAG_PRODUCTION_DATA_DIR, `${index.name}.ndjson`) } : index)),
}

if (command === 'sources') {
  if (hasSources(config.root)) {
    console.log(`  収集元: ${config.root}`)
    process.exit(0)
  }
  const repository = env.RAG_SOURCE_REPOSITORY || config.repository
  if (!repository) {
    console.log(`  収集元のファイルがありません: ${config.root}`)
    process.exit(1)
  }
  console.log(`  ${repository} を ${config.root} に取得します。`)
  if (cloneSources(repository, config.root)) process.exit(0)
  console.log(`  取得できませんでした。URL と、リポジトリを読む権限を確かめてください: ${repository}`)
  process.exit(1)
}

const [{ buildIndexes }, { splitFiles }, { embedWith, withRetry, AuthError, TemporaryError }, { CONFIG }] = await Promise.all([
  load('app/scripts/index.ts'),
  load('app/scripts/split.ts'),
  load('app/scripts/cloudflare.ts'),
  load('app/src/config.ts'),
])

/** cf ai run が失敗したことを表すエラーです。 */
class CfError extends Error {}

/** cf に渡す本文の大きさの上限です。Linux は、1 つの引数に 128 KiB までしか受け付けません。 */
const MAX_BODY_BYTES = 100_000

/** cf ai run で、文字列の配列をベクトルの配列に変えます。本文は、引数の --body でしか渡せません。 */
function runCf(text) {
  return withRetry(() => new Promise((resolve, reject) => {
    execFile(env.BUILD_CF_BIN, ['ai', 'run', CONFIG.embedding, '--body', JSON.stringify({ text })], { cwd: env.BUILD_CF_CWD, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      const message = stderr.trim().split('\n').slice(-20).join('\n')
      if (error) return reject(/\b(429|50[0-9]|52[0-9])\b|rate limit|too many requests|timed? ?out|ECONN|EAI_AGAIN|fetch failed/i.test(message) ? new TemporaryError(message) : new CfError(message || error.message))
      try {
        const response = JSON.parse(stdout)
        const data = response.data ?? response.result?.data
        if (data?.length !== text.length) throw new Error('件数が合いません')
        resolve(data)
      } catch {
        reject(new CfError('cf ai run の出力から、ベクトルを読めませんでした。'))
      }
    }).stdin?.end()
  }))
}

/** 1 回の本文が上限を超えないように分けて、順に呼び出します。 */
async function embedWithCf(texts) {
  const vectors = []
  let batch = []
  let bytes = 0
  for (const text of texts) {
    const size = Buffer.byteLength(JSON.stringify(text)) + 1
    if (batch.length > 0 && bytes + size > MAX_BODY_BYTES) {
      vectors.push(...await runCf(batch))
      batch = []
      bytes = 0
    }
    batch.push(text)
    bytes += size
  }
  return [...vectors, ...await runCf(batch)]
}

const chunks = await splitFiles(config)
if (chunks.length === 0) {
  console.error(`エラー: 検索の対象になるファイルがありません: ${config.root}`)
  console.error('  rag.config.ts の include と exclude を確かめてください。')
  process.exit(1)
}
console.log(`  資料を ${chunks.length} 件に分割しました。`)

const token = env.WORKERS_AI_API_TOKEN
let reported = ''
try {
  await buildIndexes(config, {
    embed: token ? embedWith(env.CLOUDFLARE_ACCOUNT_ID, token) : embedWithCf,
    concurrency: 4,
    reuse: true,
    progress(index, done, total) {
      // 1 割進むごとに 1 行だけ表示します。
      const key = `${index}:${Math.floor((done / total) * 10)}`
      if (key !== reported) console.log(`  ${index}: ${total} 件のうち ${done} 件`)
      reported = key
    },
  })
} catch (error) {
  console.error('エラー: 埋め込みを計算できませんでした。計算の済んだ分は残してあります。')
  console.error(`  ${error.message.split('\n').join('\n  ')}`)
  process.exit(error instanceof CfError || error instanceof AuthError ? 4 : 1)
}
