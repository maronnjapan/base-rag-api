// 本番の構成で使う名前とホスト名を、JSON で出力します。
//
// Worker の設定（cloudflare.config.ts）が読むモジュールと同じものを読みます。
// そのため、このスクリプトが作るリソースの名前と、Worker が使う名前は食い違いません。
//
// 使い方: node stack-info.mjs <リポジトリの直下>
// 環境変数 RAG_* は、cloudflare.config.ts と同じように読まれます。
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.argv[2]
if (!root) {
  console.error('使い方: node stack-info.mjs <リポジトリの直下>')
  process.exit(1)
}

const load = path => import(pathToFileURL(join(root, path)).href)
const [{ stackOf }, { resolveConfig }, { default: ragConfig }, { CONFIG }] = await Promise.all([
  load('workers/shared/stack.ts'),
  load('app/scripts/config.ts'),
  load('rag.config.ts'),
  load('app/src/config.ts'),
])

const stack = stackOf(process.env)
// 登録する NDJSON は、資料を読み込むコマンド（pnpm run index）が data/ に書き出します。
// テストのために、場所を環境変数 RAG_PRODUCTION_DATA_DIR で変えられます。
const dataDir = process.env.RAG_PRODUCTION_DATA_DIR || join(root, 'data')
const indexes = resolveConfig(ragConfig, root).indexes.map(index => ({
  name: index.name,
  // API Worker の設定と同じ決め方です。世代を指定したときは、名前の末尾に世代が付きます。
  vectorize: stack.indexGeneration ? `${index.vectorize}-${stack.indexGeneration}` : index.vectorize,
  file: join(dataDir, `${index.name}.ndjson`),
}))

console.log(JSON.stringify({
  prefix: stack.prefix,
  zone: stack.zone ?? '',
  mtls: stack.authMtlsHost !== undefined,
  authHost: stack.authHost ?? '',
  authMtlsHost: stack.authMtlsHost ?? '',
  apiHost: stack.apiHost ?? '',
  apiMtlsHost: stack.apiMtlsHost ?? '',
  issuer: stack.issuer,
  apiAudience: stack.apiAudience,
  names: stack.names,
  indexGeneration: stack.indexGeneration,
  alertEmailTo: stack.alertEmailTo ?? '',
  alertEmailFrom: stack.alertEmailFrom ?? '',
  corsOrigins: stack.corsOrigins,
  // Monitor Worker の設定（workers/monitor/cloudflare.config.ts）と同じ決め方です。
  monitorClientId: process.env.RAG_MONITOR_CLIENT_ID || `${stack.prefix}-monitor`,
  indexes,
  dimensions: CONFIG.dimensions,
}))
