import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { CONFIG } from '../src/config.ts'
import { AuthError, embedWith, signedInToken, wrangler, wranglerJson } from './cloudflare.ts'
import { loadConfig, wranglerConfig } from './config.ts'
import { readEnvFile, writeEnvValue } from './env-file.ts'
import { buildIndexes } from './index.ts'
import { ask, askHidden, confirm, interactive } from './prompt.ts'
import { hasSources } from './split.ts'
import { forgetUpload, uploadIndexes } from './upload.ts'

/*
 * ./setup.sh の本体。サインイン、資料の登録、API キーの入力、デプロイ、応答の確認までを続けて行う (SPEC §10)。
 * 値の取得が必要な所では、取得のしかたを表示し、入力を受け取ってから続きへ進む。
 * 再実行しても、作成済みの Index、入力済みの API キー、計算済みのベクトルはそのまま使う。
 */

const deploying = !process.argv.includes('--no-deploy')
const TITLES = ['Cloudflare にサインインする', '収集元のディレクトリを確かめる', '設定ファイルと Index を作る', 'API キーを用意する', '資料を Embedding する', 'ベクトルを Vectorize に送る', ...(deploying ? ['Worker をデプロイする', '質問を送って確かめる'] : [])]

const say = (text = '') => console.log(text)
const note = (...lines: string[]) => lines.forEach(line => console.log(`  ${line}`))
let step = 0
const heading = () => say(`\n[${++step}/${TITLES.length}] ${TITLES[step - 1]}`)

/** 利用者の操作が済むまで続けられないことを表すエラー。lines に、次に行う操作を入れる。 */
class Stop extends Error {
  lines: string[]
  constructor(message: string, ...lines: string[]) {
    super(message)
    this.lines = lines
  }
}

/** 値の取得や操作のしかたを、いつも同じ並びで表示する。 */
function guide(title: string, purpose: string[], page: string, steps: string[]) {
  say(`\n  ---- ${title} ----`)
  note(...purpose, `開くページ: ${page}`, ...steps.map((text, i) => `  ${i + 1}. ${text}`))
  say()
}

/** run が成功するまで、失敗のたびに、利用者が原因を直すのを待ってやり直す。端末でなければ止まる。 */
async function untilDone(run: () => boolean | Promise<boolean>, message: string, ...hints: string[]) {
  while (!(await run())) {
    if (!interactive) throw new Stop(message, ...hints)
    note(message, ...hints)
    if (!(await confirm('原因を直したら、もう一度試しますか'))) throw new Stop(message, '原因を直してから、./setup.sh をもう一度実行してください。続きから進みます。')
  }
}

const config = await loadConfig()
const envFile = join(config.dir, '.env'), devVarsFile = join(config.dir, '.dev.vars')

/** Cloudflare にサインインし、使うアカウントの ID を返す。 */
async function signIn(): Promise<string> {
  type Account = { id: string; name: string }
  let who: { loggedIn?: boolean; accounts?: Account[] } | undefined
  const signedIn = () => (who = wranglerJson(['whoami', '--json']))?.loggedIn === true
  if (!signedIn()) {
    if (!interactive) throw new Stop('Cloudflare にサインインしていません。', '端末で ./setup.sh を実行するか、環境変数 CLOUDFLARE_API_TOKEN に API トークンを入れてください。')
    note('ブラウザーが開きます。Cloudflare にログインし、Wrangler からのアクセスを許可してください。', 'アカウントがまだ無いときは、https://dash.cloudflare.com/sign-up で作れます。')
    await untilDone(() => wrangler(['login']) && signedIn(), 'サインインを確かめられませんでした。',
      'ブラウザーを開けない環境では、環境変数 CLOUDFLARE_API_TOKEN に API トークンを入れてから実行してください。')
  }
  const accounts = who?.accounts ?? []
  const chosen = process.env.CLOUDFLARE_ACCOUNT_ID || readEnvFile(envFile).WORKERS_AI_ACCOUNT_ID
  let account = accounts.find(({ id }) => id === chosen) ?? (accounts.length === 1 ? accounts[0] : undefined)
  if (!account && !accounts.length && chosen) account = { id: chosen, name: '名前は確かめられませんでした' }
  if (!account && !interactive) throw new Stop('使うアカウントを決められませんでした。', '環境変数 CLOUDFLARE_ACCOUNT_ID に、アカウントの ID を入れてください。')
  if (!account && !accounts.length) {
    guide('アカウントの ID を調べる', ['使えるアカウントの一覧を取得できなかったので、ID を入力します。'], 'https://dash.cloudflare.com/?to=/:account/workers-and-pages',
      ['Account Details にある Account ID の横のボタンで、ID をコピーします。'])
    let id = ''
    while (!/^[0-9a-f]{32}$/.test(id)) id = await ask('アカウントの ID（32 文字）')
    account = { id, name: '入力した ID' }
  }
  while (!account) {
    accounts.forEach(({ id, name }, i) => note(`${i + 1}. ${name}（${id}）`))
    account = accounts[Number(await ask('使うアカウントの番号')) - 1]
  }
  note(`アカウント: ${account.name}（${account.id}）`)
  // このあとに起動する Wrangler にも、同じアカウントを使わせる。
  process.env.CLOUDFLARE_ACCOUNT_ID = account.id
  writeEnvValue(envFile, 'WORKERS_AI_ACCOUNT_ID', account.id)
  return account.id
}

/** 利用者が rag.config.ts の root で指定した収集元のディレクトリに、ファイルがあることを確かめる。無ければ、指定のしかたを案内する。 */
async function checkSources() {
  if (hasSources(config.root)) return note(`収集元: ${config.root}`)
  const steps = ['rag.config.ts の root に、資料を置いたディレクトリを書きます。絶対パスか、rag.config.ts があるディレクトリからの相対パスで指定します。',
    '集めるファイルを変えるときは include と exclude を、保存先の Index を変えるときは classify を書き換えます。',
    '項目の説明は、README.md の「設定ファイル rag.config.ts の項目」にあります。']
  if (!interactive) throw new Stop(`収集元のディレクトリにファイルがありません: ${config.root}`, ...steps)
  say('\n  ---- 登録する資料のディレクトリを指定する ----')
  note(`今の指定（${config.root}）には、ファイルがありません。`, ...steps.map((text, i) => `  ${i + 1}. ${text}`))
  await ask('保存したら Enter キーを押してください（やめるときは Ctrl+C）')
  // 設定は起動したときに読み込んでいる。書き換えられた設定を読むために、はじめから実行し直す。済んだ手順はすぐに終わる。
  process.exit(spawnSync(process.execPath, [import.meta.filename, ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1)
}

/** wrangler.jsonc を書き、まだ無い Vectorize Index を作る。 */
async function createIndexes(account: string) {
  writeFileSync(join(config.dir, 'wrangler.jsonc'), JSON.stringify(wranglerConfig(config, account), null, 2) + '\n')
  note('wrangler.jsonc を書きました。')
  for (const { vectorize } of config.indexes) {
    if (wrangler(['vectorize', 'get', vectorize], 'ignore')) {
      note(`Index ${vectorize} は作成済みです。`)
      continue
    }
    await untilDone(() => wrangler(['vectorize', 'create', vectorize, `--dimensions=${CONFIG.dimensions}`, '--metric=cosine']), `Index ${vectorize} を作れませんでした。`,
      '上のエラーを確かめてください。')
    forgetUpload(config, account, vectorize)
  }
}

/** キーを試しに使い、受け付けられなかったときだけ false を返す。通信の失敗では、キーの誤りとは決めつけない。 */
async function accepted(url: string, headers: Record<string, string>) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) }).catch(() => undefined)
  return res?.status !== 401 && res?.status !== 403
}

/** 回答の処理が使う API キーをそろえ、.dev.vars に書く。 */
async function prepareKeys() {
  const keys = [{
    name: 'AI_GATEWAY_API_KEY',
    show: () => guide('Vercel AI Gateway の API キー', ['検索先の Index の選択と、資料で答えられるかの判定に使う AI モデル（Jev）を呼び出します。'], 'https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys', [
      'Vercel にログインします。アカウントが無いときは、ここで作ります。',
      'AI Gateway の API Keys のページで、キーを作って名前を付けます。',
      '表示されたキーをコピーします。あとからは表示できません。',
    ]),
    accepted: (key: string) => accepted('https://ai-gateway.vercel.sh/v1/credits', { Authorization: `Bearer ${key}` }),
  }, ...(config.llm.mode === 'cloudflare' ? [] : [{
    name: 'ANTHROPIC_API_KEY',
    show: () => guide('Anthropic の API キー', [`回答の文を生成する Claude（${config.llm.claude}）を呼び出します。`, '使わないときは、rag.config.ts の llm.mode を cloudflare にすると、このキーは要らなくなります。'], 'https://platform.claude.com/keys/api-keys', [
      'Claude Console にログインします。アカウントが無いときは、ここで作ります。',
      'Create key を選び、名前を付けてキーを作ります。',
      '表示されたキーをコピーします。キーの全体は 1 回だけ表示されます。',
    ]),
    accepted: (key: string) => accepted('https://api.anthropic.com/v1/models', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  }])]
  for (const { name, show, accepted } of keys) {
    let key = process.env[name] || readEnvFile(devVarsFile)[name] || '', guided = false
    while (!key || !(await accepted(key))) {
      if (key) note(`${name} は受け付けられませんでした。`)
      if (!interactive) throw new Stop(`${name} がないか、使えません。`, `端末で ./setup.sh を実行するか、環境変数 ${name} に API キーを入れてください。`)
      if (!guided) show()
      guided = true
      key = await askHidden(name)
    }
    writeEnvValue(devVarsFile, name, key)
    note(`${name} を .dev.vars に保存しました。`)
  }
  if (!readEnvFile(devVarsFile).RAG_API_KEY) {
    writeEnvValue(devVarsFile, 'RAG_API_KEY', randomBytes(32).toString('base64url'))
    note('クライアントが送る RAG_API_KEY を生成し、.dev.vars に保存しました。')
  }
}

/** 資料を Embedding する。本文が変わっていないチャンクは、前回のベクトルを使う。 */
async function embedSources(account: string) {
  const started = Date.now()
  let shown = -1
  const progress = (index: string, done: number, total: number) => {
    const percent = Math.floor(done / total * 100)
    if (Math.floor(percent / 10) !== Math.floor(shown / 10) || done === total) note(`${index}: ${total} 件のうち ${done} 件`)
    shown = percent
  }
  note('料金は、使った量に応じて Workers AI の利用分としてかかります: https://developers.cloudflare.com/workers-ai/platform/pricing/')
  // .env の API トークン、Wrangler のサインインの認証情報の順に試す。どちらも使えなければ、トークンの入力を求める。
  const tokens = [process.env.WORKERS_AI_API_TOKEN || readEnvFile(envFile).WORKERS_AI_API_TOKEN, signedInToken()]
  for (let guided = false; ;) {
    const token = tokens.shift()
    if (token) {
      try {
        await buildIndexes(config, { embed: embedWith(account, token), concurrency: 4, reuse: true, progress })
        if (guided) writeEnvValue(envFile, 'WORKERS_AI_API_TOKEN', token)
        return note(`${Math.ceil((Date.now() - started) / 1000)} 秒かかりました。`)
      } catch (error) {
        if (!(error instanceof AuthError)) throw new Stop(`Embedding が失敗しました: ${(error as Error).message}`, '原因を直してから、./setup.sh をもう一度実行してください。計算が済んだチャンクは、計算し直しません。')
      }
    }
    if (tokens.length) continue
    if (!interactive) throw new Stop('Workers AI を呼び出す権限がありません。', '環境変数 WORKERS_AI_API_TOKEN に、Workers AI の API トークンを入れてください。')
    if (!guided) {
      guide('Workers AI の API トークン', ['サインインの認証情報では Workers AI を呼び出せなかったので、API トークンを使います。'], 'https://dash.cloudflare.com/?to=/:account/ai/workers-ai', [
        'Use REST API を選びます。',
        'Create a Workers AI API Token を選び、内容を変えずに Create API Token を選びます。',
        'Copy API Token で、トークンをコピーします。',
      ])
    } else note('トークンは受け付けられませんでした。')
    guided = true
    tokens.push(await askHidden('Workers AI の API トークン'))
  }
}

/** シークレットと一緒に Worker をデプロイし、公開された URL を返す。 */
async function deploy() {
  const dir = mkdtempSync(join(tmpdir(), 'rag-setup-')), secrets = join(dir, 'secrets.json'), output = join(dir, 'output.ndjson')
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  process.once('exit', cleanup)
  try {
    const { AI_GATEWAY_API_KEY, ANTHROPIC_API_KEY, RAG_API_KEY } = readEnvFile(devVarsFile)
    const values = Object.entries({ AI_GATEWAY_API_KEY, ANTHROPIC_API_KEY, RAG_API_KEY }).filter(([, value]) => value)
    // JSON で渡す。`変数名=値` の形では、値の中の $ が環境変数として展開される。
    writeFileSync(secrets, JSON.stringify(Object.fromEntries(values)), { mode: 0o600 })
    await untilDone(() => wrangler(['deploy', '--secrets-file', secrets], 'inherit', { WRANGLER_OUTPUT_FILE_PATH: output }), 'デプロイが失敗しました。',
      'workers.dev のサブドメインが無いというエラーのときは、https://dash.cloudflare.com/?to=/:account/workers-and-pages を開いて登録してください。')
    const targets = readFileSync(output, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).findLast(entry => entry.type === 'deploy')?.targets
    return targets?.map(String).find((target: string) => target.startsWith('https://'))?.replace(/\/$/, '') as string | undefined
  } finally {
    cleanup()
    process.off('exit', cleanup)
  }
}

const QUESTION = '導入のしかたを教えてください'
const WAIT_SECONDS = Number(process.env.RAG_SETUP_WAIT_SECONDS ?? 180)

/** 公開した API に質問を 1 件送る。公開した直後は届かないことがあるので、つながるまでやり直す。 */
async function askDeployed(url: string) {
  const key = readEnvFile(devVarsFile).RAG_API_KEY, deadline = Date.now() + WAIT_SECONDS * 1000
  for (let failures = 0; ;) {
    const res = await fetch(`${url}/rag`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': 'base-rag-api-setup' },
      body: JSON.stringify({ query: QUESTION }),
    }).catch(() => undefined)
    if (res?.ok) {
      const { answer, sources } = await res.json() as { answer: string; sources: { path: string }[] }
      note(`質問: ${QUESTION}`, `回答: ${answer.replace(/\s+/g, ' ').slice(0, 200)}`, `使った資料: ${sources.map(({ path }) => path).join('、') || 'なし'}`)
      if (!sources.length) note('登録した直後は、資料がまだ検索の結果に出ないことがあります。数分待ってから、もう一度質問してください。')
      return true
    }
    // 500 は Worker の中の失敗で、待っても直りにくい。質問のたびに料金がかかるので、続けて送るのは 3 回までにする。
    if (res?.status === 500) failures++
    if (failures >= 3 || Date.now() > deadline) {
      note(res ? `API が ${res.status} を返しました。` : `${url} に接続できませんでした。`)
      return false
    }
    await sleep(Math.min(10_000, WAIT_SECONDS * 1000))
  }
}

async function main() {
  heading()
  const account = await signIn()
  heading()
  await checkSources()
  heading()
  await createIndexes(account)
  heading()
  await prepareKeys()
  heading()
  await embedSources(account)
  heading()
  await untilDone(() => uploadIndexes(config, account), 'ベクトルを送れませんでした。', '上のエラーを確かめてください。')
  let url: string | undefined
  if (deploying) {
    heading()
    url = await deploy()
    heading()
    if (url) {
      await untilDone(() => askDeployed(url!), '質問に回答できませんでした。',
        'Vercel AI Gateway の残高（AI Gateway Credits）と、Anthropic の残高が足りているかを確かめてください。',
        '失敗の理由は、別の端末で pnpm exec wrangler tail を実行すると表示されます。')
    } else note('公開された URL を読み取れなかったので、質問を送りませんでした。URL は、上の Wrangler の表示で確かめてください。')
  }

  say(`\nセットアップが済みました。${deploying ? '' : 'Worker はデプロイしていません（--no-deploy）。'}`)
  if (deploying) note(`API の URL: ${url ?? '<Worker の URL>'}/rag`)
  else note('手元で動かすコマンド: pnpm exec wrangler dev')
  note('API キー: .dev.vars の RAG_API_KEY', '', '質問を送るコマンド（リポジトリの直下で実行します）:')
  say(`curl -X POST ${deploying ? url ?? '<Worker の URL>' : 'http://localhost:8787'}/rag \\
  -H "Authorization: Bearer $(sed -n 's/^RAG_API_KEY=//p' .dev.vars)" \\
  -H "Content-Type: application/json" \\
  -d '{"query":"${QUESTION}"}'`)
}

try {
  await main()
} catch (error) {
  if (!(error instanceof Stop)) throw error
  console.error(`\nエラー: ${error.message}`)
  for (const line of error.lines) console.error(`  ${line}`)
  process.exit(1)
}
