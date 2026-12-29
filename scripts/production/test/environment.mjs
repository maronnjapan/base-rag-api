// setup.sh、destroy.sh と、scripts/production/ のスクリプトを実行するテストが共用する部品です。
//
// Cloudflare には接続しません。cf の代わりに fake-cf.mjs、curl の代わりに fake-curl.mjs を使います。
// 設定ファイル、シークレットの保管ファイル、作業の記録は、テストごとの一時フォルダーに作ります。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { packageDirs } from '../helpers/local-files.mjs'

export const root = fileURLToPath(new URL('../../../', import.meta.url))
const testDir = fileURLToPath(new URL('./', import.meta.url))
const realCf = join(root, 'workers/auth/node_modules/.bin/cf')

/** リポジトリの直下に置いているスクリプトです。ほかのスクリプトは scripts/production/ にあります。 */
const ROOT_SCRIPTS = ['setup.sh', 'destroy.sh']

/** スクリプトの場所です。repository には、リポジトリの写しを使うテストが、写しのフォルダーを渡します。 */
export const pathOf = (script, repository = root) => (ROOT_SCRIPTS.includes(script) ? join(repository, script) : join(repository, 'scripts/production', script))

export const PASSWORD = 'correct horse battery staple'
/** API Worker が呼び出す、ほかの会社の API のキーです。 */
export const API_KEYS = { RAG_SECRET_TYPESAFE_API_KEY: 'typesafe-test-key', RAG_SECRET_ANTHROPIC_API_KEY: 'anthropic-test-key' }
export const ZONE = { id: 'zone-1', name: 'example.test', status: 'active', plan: { name: 'Free Website' }, name_servers: ['ada.ns.example', 'bob.ns.example'], account: { id: 'account-1' } }

/** テストごとの環境を作ります。state は偽の cf の最初の状態、settings は production.env に書く行、repository は使うリポジトリの場所です。 */
export function environment({ state = {}, settings = ["RAG_ZONE='example.test'"], data = true, repository = root } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-production-flow-'))
  const files = {
    dir,
    repository,
    envFile: join(dir, 'production.env'),
    stateDir: join(dir, '.production'),
    cfState: join(dir, 'cf-state.json'),
    cfLog: join(dir, 'cf-log.ndjson'),
    dataDir: join(dir, 'data'),
  }
  mkdirSync(files.dataDir)
  writeFileSync(files.cfState, JSON.stringify({ zones: [ZONE], ...state }))
  if (settings) writeFileSync(files.envFile, `${settings.join('\n')}\n`)
  if (data) {
    for (const name of ['docs', 'source', 'tests']) {
      const lines = [0, 1, 2].map(index => JSON.stringify({ id: `${name}-${index}`, values: Array.from({ length: 1024 }, (_, position) => ((index + position) % 7) / 10), metadata: { path: `${name}/${index}.md` } }))
      writeFileSync(join(files.dataDir, `${name}.ndjson`), `${lines.join('\n')}\n`)
    }
  }
  // 実行する人の環境変数が、テストの結果を変えないようにします。
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(RAG_|CLOUDFLARE_|CF_|FAKE_)/.test(name)))
  files.env = {
    ...inherited,
    RAG_PRODUCTION_ENV_FILE: files.envFile,
    RAG_PRODUCTION_STATE_DIR: files.stateDir,
    RAG_PRODUCTION_DATA_DIR: files.dataDir,
    CF_BIN: join(testDir, 'fake-cf.mjs'),
    CURL_BIN: join(testDir, 'fake-curl.mjs'),
    FAKE_CF_STATE: files.cfState,
    FAKE_CF_LOG: files.cfLog,
    FAKE_CF_REAL: realCf,
    FAKE_CURL_LOG: join(dir, 'curl-log.ndjson'),
    // 反映を待つ時間を 0 にします。待つ動きは、時間を指定したテストで確かめます。
    RAG_VERIFY_WAIT_SECONDS: '0',
    RAG_DESTROY_RETRY_SECONDS: '0',
    RAG_DESTROY_JOB_POLL_SECONDS: '0',
    RAG_CLEAR_INTERVAL_SECONDS: '0',
    USER: 'tester',
  }
  return files
}

/**
 * リポジトリの写しを一時フォルダーに作り、その場所を返します。
 *
 * destroy.sh は、ビルドの結果や依存パッケージのように、リポジトリの中のファイルも消します。
 * テストで元のリポジトリのファイルを消さないように、写しの中で実行します。
 * node_modules は、元のフォルダーへのリンクにします。スクリプトが消しても、消えるのはリンクだけです。
 */
export function copyRepository() {
  const copy = mkdtempSync(join(tmpdir(), 'rag-production-repository-'))
  const list = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  assert.equal(list.status, 0, list.stderr)
  for (const file of list.stdout.split('\0').filter(Boolean)) {
    if (!existsSync(join(root, file))) continue
    mkdirSync(dirname(join(copy, file)), { recursive: true })
    cpSync(join(root, file), join(copy, file), { recursive: true, verbatimSymlinks: true })
  }
  for (const dir of packageDirs(root)) {
    const modules = join(dir, 'node_modules')
    if (existsSync(modules)) symlinkSync(modules, join(copy, relative(root, modules)))
  }
  return copy
}

/** スクリプトを、端末でない状態で実行します。 */
export function run(files, script, args, extraEnv = {}) {
  const result = spawnSync('bash', [pathOf(script, files.repository), ...args], { env: { ...files.env, ...extraEnv }, encoding: 'utf8', input: '', maxBuffer: 64 * 1024 * 1024 })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}\n${result.stderr}` }
}

/** スクリプトを、端末でない状態で実行します。ほかのテストと同時に実行できるように、終わるのを待つあいだも止まりません。 */
export function start(files, script, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [pathOf(script, files.repository), ...args], { env: { ...files.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] })
    const result = { stdout: '', stderr: '' }
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', chunk => (result[name] += chunk))
    child.on('error', reject)
    child.on('close', status => resolve({ status, ...result, output: `${result.stdout}\n${result.stderr}` }))
  })
}

export const cfState = files => JSON.parse(readFileSync(files.cfState, 'utf8'))
export const readLog = files => (existsSync(files.cfLog) ? readFileSync(files.cfLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
export const clearLog = files => writeFileSync(files.cfLog, '')
export const commandsOf = files => readLog(files).map(entry => entry.argv.join(' '))

/** Cloudflare の設定を変えないコマンドです。 */
const READ_ONLY =
  /^(--version|auth whoami|build|accounts |zones list|dns records list|d1 list|d1 migrations list|d1 query|queues list|ai run|r2 buckets list|r2 buckets (locks|lifecycle) get|vectorize list|vectorize vectors list|ai-gateway gateways list|turnstile widgets (list|get)|email-routing addresses list|email-sending subdomains (list|dns status)|alerting policies list|rulesets (entrypoint get|list)|workers (list|get)|workers (deployments|versions|secrets) list|queues consumers list|r2 buckets jobs get|ssl client-certificates (get|list)|ssl certificate-packs list|ssl certificate-authorities hostname-associations get|billing spend-policies list)/

/** 記録の中で、設定を変えたコマンドだけを返します。d1 query は、SELECT でないものを数えます。 */
export function changingCommands(files) {
  return readLog(files)
    .filter(entry => {
      const command = entry.argv.join(' ')
      if (command.startsWith('d1 query')) return !/^\s*SELECT/i.test(JSON.parse(entry.argv[entry.argv.indexOf('--body') + 1]).sql)
      return !READ_ONLY.test(command)
    })
    .map(entry => entry.argv.join(' '))
}

/** シークレットの値が、文字列の中に出ていないことを確かめます。 */
export function assertNoSecrets(files, texts) {
  const secrets = JSON.parse(readFileSync(join(files.stateDir, 'secrets.json'), 'utf8'))
  const needles = { PASSWORD, ...secrets }
  for (const key of JSON.parse(secrets.OIDC_SIGNING_JWKS).keys) needles[`署名鍵 ${key.kid} の d`] = key.d
  delete needles.OIDC_SIGNING_JWKS
  for (const [name, value] of Object.entries(needles)) {
    if (value === 'disabled') continue
    for (const [where, text] of Object.entries(texts)) assert.ok(!text.includes(value), `${name} の値が ${where} に出ています`)
  }
}

export const publicKids = files => JSON.parse(/^RAG_AUTH_JWKS='(.*)'$/m.exec(readFileSync(files.envFile, 'utf8'))[1]).keys.map(key => key.kid)
