// 本番の構成で使う名前とホスト名を、JSON で出力します。
//
// Worker の設定（cloudflare.config.ts）が読むモジュールと同じものを読みます。
// そのため、このスクリプトが作るリソースの名前と、Worker が使う名前は食い違いません。
// 依存パッケージを入れる前にも実行されるので、npm のパッケージを使うモジュールは読み込みません。
//
// 使い方: node stack-info.mjs [--names]
// 環境変数 RAG_* は、cloudflare.config.ts と同じように読まれます。
// rag.config.ts の設定では API が動かないと分かったときは、直し方を表示して、終了コード 1 で終わります。
// --names を付けると、API が動くかどうかを確かめずに、名前だけを求めます。
// 構築したあとに rag.config.ts を書き換えていても、destroy.sh が消す作業を進められるようにするためです。
import { maximumCost, hasPrice } from '../../../workers/api/src/prices.ts'
import { CONFIG, providersOf } from '../../../workers/api/src/rag/config.ts'
import { INDEX_SCOPES, QUOTA, SCOPE_QUERY } from '../../../workers/shared/contracts.ts'
import { stackOf } from '../../../workers/shared/stack.ts'

const namesOnly = process.argv.includes('--names')

function stop(...lines) {
  for (const line of lines) console.error(line)
  process.exit(1)
}

/** rag.config.ts を読みます。書き間違いがあるときは、場所が分かるようにエラーの先頭を表示します。 */
async function loadRagConfig() {
  try {
    const { loadConfig } = await import('../../../workers/api/scripts/load-config.ts')
    return loadConfig()
  } catch (error) {
    if (namesOnly) {
      console.error('rag.config.ts を読めませんでした。Vectorize のインデックスの名前は、作業の記録にあるものだけを使います。')
      return { indexes: [] }
    }
    return stop('rag.config.ts を読めませんでした。', ...String(error?.stack ?? error).split('\n').slice(0, 8))
  }
}

/** 回答の生成に使うことのあるモデルを、提供元ごとに返します。 */
function answerModelsOf({ mode, ...models }) {
  let providers
  try {
    providers = providersOf(mode)
  } catch {
    return stop(`rag.config.ts の llm.mode の値を使えません: ${mode}`, 'auto、cloudflare、claude のどれかを書いてください。')
  }
  const used = Object.fromEntries(providers.map(provider => [provider, models[provider]]))
  for (const [provider, model] of Object.entries(used)) {
    if (hasPrice(model)) continue
    stop(
      `rag.config.ts の llm.${provider} に書いたモデルの単価が分かりません: ${model}`,
      'API は、単価の分からないモデルを使う設定では質問を受け付けません。workers/api/src/prices.ts の MODEL_PRICES に、単価を足してください。',
    )
  }
  return used
}

/** 資料の種類ごとに、検索を許可するスコープがあることを確かめます。ないと、登録した資料を誰も検索できません。 */
function assertSearchable(indexes) {
  if (indexes.length === 0) stop('rag.config.ts の indexes に、資料の種類がありません。')
  const missing = indexes.map(index => index.name).filter(name => !Object.hasOwn(INDEX_SCOPES, name))
  if (missing.length === 0) return
  stop(
    `rag.config.ts の indexes にある種類に、検索を許可するスコープがありません: ${missing.join('、')}`,
    `使える種類: ${Object.keys(INDEX_SCOPES).join('、')}`,
    '種類を足す手順は、README.md の「設定ファイル rag.config.ts の項目」にあります。',
  )
}

/** 質問 1 件にかかる最大の金額が、台帳が予約する金額に収まることを確かめます。 */
function assertAffordable(models, indexes) {
  const maximum = maximumCost(Object.values(models), indexes)
  if (maximum <= QUOTA.reservationMicroUsd) return
  stop(
    `rag.config.ts の設定では、質問 1 件にかかる最大の金額（${maximum} マイクロ USD）が、台帳が予約する金額（${QUOTA.reservationMicroUsd} マイクロ USD）を超えます。`,
    'API は、この設定では質問を受け付けません。llm のモデルを変えるか、workers/shared/contracts.ts の reservationMicroUsd を上げてください。',
  )
}

const config = await loadRagConfig()
let answerModels = {}
if (!namesOnly) {
  assertSearchable(config.indexes)
  answerModels = answerModelsOf(config.llm)
  assertAffordable(answerModels, config.indexes)
}

const stack = stackOf(process.env)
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
  indexes: config.indexes.map(index => ({
    name: index.name,
    // API Worker の設定（workers/api/cloudflare.config.ts）と同じ決め方です。世代を指定したときは、名前の末尾に世代が付きます。
    vectorize: stack.indexGeneration ? `${index.vectorize}-${stack.indexGeneration}` : index.vectorize,
    file: index.file,
  })),
  dimensions: CONFIG.dimensions,
  // 質問をする権限と、登録したすべての種類を検索する権限です。構築の最後に、質問を 1 件送って確かめるときに求めます。
  queryScope: [SCOPE_QUERY, ...config.indexes.map(index => INDEX_SCOPES[index.name])].join(' '),
  // 回答の生成に使うことのある Claude のモデルです。空のときは Claude を使わないので、Anthropic の API キーは要りません。
  claudeModel: answerModels.claude ?? '',
}))
