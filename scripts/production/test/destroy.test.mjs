// リポジトリの直下の destroy.sh を、最初から最後まで実行するテストです。
//
// はじめに setup.sh を 1 回だけ実行し、できた環境をテストごとに写して使います。
// destroy.sh は、ビルドの出力や依存パッケージのように、リポジトリの中のファイルも消します。
// 元のリポジトリを変えないように、リポジトリの写しの中で実行します（environment.mjs の copyRepository）。
//
// Cloudflare には接続しません。cf の代わりに fake-cf.mjs を使います。
import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, test } from 'node:test'
import { packageDirs } from '../helpers/local-files.mjs'
import { API_KEYS, PASSWORD, ZONE, assertNoSecrets, cfState, changingCommands, clearLog, commandsOf, copyRepository, environment, pathOf, readLog, start } from './environment.mjs'
import { hasTerminal, runInTerminal } from './terminal.mjs'

const WORKERS = ['auth', 'api', 'state', 'audit', 'monitor']

/** setup.sh を使う前から、利用者が使っていたものです。destroy.sh は、どれにも触れません。 */
const OTHERS = {
  zones: [ZONE],
  workers: { 'other-app': { versions: [{ id: 'version-other', message: '' }], secrets: [] } },
  d1: [{ uuid: '00000000-0000-4000-8000-000000000001', name: 'other-db', applied: [] }],
  queues: [{ queue_id: 'queue-other', queue_name: 'other-queue' }],
  buckets: { 'other-bucket': { locks: [], lifecycle: [], objects: 3 } },
  vectorize: [{ name: 'other-index', config: { dimensions: 1024, metric: 'cosine' }, vectors: 1 }],
  gateways: [{ id: 'other-gateway', cache_ttl: 60 }],
  widgets: [{ sitekey: '0x4other', name: 'other-login', mode: 'managed', domains: ['www.example.test'], secret: '0x4other-secret' }],
  // 同じフェーズに、利用者のルールがあります。ルールセットは、利用者のものなので残します。
  rulesets: [{ id: 'ruleset-other', zone: 'zone-1', name: 'default', kind: 'zone', phase: 'http_request_firewall_custom', rules: [{ id: 'rule-other', ref: 'other', description: '利用者のルール', expression: '(ip.src eq 192.0.2.1)', action: 'block', enabled: true }] }],
  certificates: [{ id: 'cert-other', status: 'active', certificate: 'ほかの用途の証明書', expires_on: '2099-01-01T00:00:00Z' }],
  mtlsHostnames: ['other-mtls.example.test'],
  spendPolicies: [{ id: 'policy-other', version: 3, name: 'ほかの通知', product_id: 'workers', enabled: true, threshold_cents: 100, action: 'alert' }],
  alertPolicies: [{ id: 'alert-other', name: 'ほかの Budget alert', alert_type: 'billing_budget_alert', enabled: true }],
  emailAddresses: [{ id: 'address-other', email: 'someone@example.org', verified: '2026-01-01T00:00:00Z' }],
  sendingDomains: [{ tag: 'sending-other', name: 'news.example.test', enabled: true, dkim_selector: 'cf-bounce', return_path_domain: 'cf-bounce.news.example.test', dnsErrors: [] }],
  dnsRecords: [
    { id: 'dns-www', zone: 'zone-1', type: 'A', name: 'www.example.test', content: '192.0.2.10', proxied: true },
    { id: 'dns-news', zone: 'zone-1', type: 'TXT', name: '_dmarc.news.example.test', content: 'v=DMARC1; p=none;' },
    // Worker のホスト名と同じ名前に、利用者が別の用途で置いたレコードです。
    { id: 'dns-auth', zone: 'zone-1', type: 'TXT', name: 'auth.example.test', content: 'verification=1' },
  ],
  certificatePacks: [{ id: 'pack-universal', zone: 'zone-1', type: 'universal', hosts: ['example.test', '*.example.test'], status: 'active', certificates: [] }],
}

/** setup.sh が使う名前で、はじめからあったものです。setup.sh は、作らずに使い、内容を変えます。 */
const SAME_NAMES = {
  ...OTHERS,
  workers: { ...OTHERS.workers, 'rag-monitor': { versions: [{ id: 'version-before', message: '利用者のデプロイ' }], secrets: ['OLD_SECRET'] } },
  d1: [...OTHERS.d1, { uuid: '00000000-0000-4000-8000-000000000002', name: 'rag-audit', applied: [] }],
  queues: [...OTHERS.queues, { queue_id: 'queue-control', queue_name: 'rag-control' }],
  buckets: { ...OTHERS.buckets, 'rag-audit': { locks: [], lifecycle: [{ id: 'temporary', enabled: true, conditions: { prefix: 'tmp/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 86400 } } }], objects: 5 } },
  vectorize: [...OTHERS.vectorize, { name: 'oss-docs', config: { dimensions: 1024, metric: 'cosine' }, vectors: 3, ids: ['before-1', 'docs-0', 'before-2'] }, { name: 'oss-tests', config: { dimensions: 1024, metric: 'cosine' }, vectors: 0, ids: [] }],
  // ID の一覧を、1 回に 2 件ずつ返します。
  vectorPageSize: 2,
  gateways: [...OTHERS.gateways, { id: 'rag-gateway', cache_invalidate_on_update: false, cache_ttl: 300, collect_logs: true, rate_limiting_interval: 60, rate_limiting_limit: 100, rate_limiting_technique: 'sliding', authentication: true }],
  widgets: [...OTHERS.widgets, { sitekey: '0x4login', name: 'rag-login', mode: 'managed', domains: ['old.example.test'], secret: '0x4login-secret' }],
  mtlsHostnames: [...OTHERS.mtlsHostnames, 'rag-api-mtls.example.test'],
  spendPolicies: [...OTHERS.spendPolicies, { id: 'policy-workers', version: 2, name: 'rag: Workers の利用額の通知', product_id: 'workers', enabled: false, threshold_cents: 900, action: 'alert', notification_email: 'before@example.test' }],
  emailAddresses: [...OTHERS.emailAddresses, { id: 'address-oncall', email: 'oncall@example.org', verified: '2026-01-01T00:00:00Z' }],
}

const SETUP_ENV = {
  RAG_ZONE: 'example.test',
  RAG_FIRST_USER_ID: 'admin',
  RAG_FIRST_USER_EMAIL: 'admin@example.test',
  RAG_FIRST_USER_PASSWORD: PASSWORD,
  RAG_APP_REDIRECT_URIS: 'https://app.example.test/callback',
  RAG_SPEND_ALERT_EMAIL: 'billing@example.test',
  RAG_ALERT_EMAIL_TO: 'oncall@example.org',
  RAG_ALERT_EMAIL_FROM: 'alert@example.test',
  ...API_KEYS,
}

/** 済ませた手作業を伝えるオプションです。どちらの案内も、setup.sh を使った環境では必ず出ます。 */
const GUIDES_DONE = ['--done', 'api-keys', '--done', 'copies']

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))
const stateFileOf = files => join(files.stateDir, 'state.json')
const recordOf = files => readJson(stateFileOf(files))
const tablesOf = (files, name) => {
  const db = new DatabaseSync(join(files.dir, `d1-${cfState(files).d1.find(database => database.name === name).uuid}.sqlite`))
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name)
  db.close()
  return tables
}
const cloudOf = state => state.made['account-1'].entries
const buildOutputs = files => WORKERS.filter(worker => existsSync(join(files.repository, 'workers', worker, '.cloudflare')))

describe('--list と --help', () => {
  test('設定がなくても表示でき、Cloudflare には問い合わせない', async () => {
    const files = environment({ settings: null })
    const list = await start(files, 'destroy.sh', ['--list'])
    assert.equal(list.status, 0, list.output)
    for (const id of ['plan', 'workers', 'hostnames', 'mtls', 'waf', 'queues', 'r2', 'd1', 'vectorize', 'ai-gateway', 'turnstile', 'email', 'spend', 'zone', 'verify', 'guides', 'signout', 'local', 'tools', 'summary']) {
      assert.match(list.stdout, new RegExp(`\\b${id}\\b`))
    }
    const help = await start(files, 'destroy.sh', ['--help'])
    assert.equal(help.status, 0, help.output)
    assert.match(help.stdout, /使い方: \.\/destroy\.sh/)
    assert.match(help.stdout, /--include-unrecorded/)
    assert.deepEqual(readLog(files), [])
  })
})

describe('setup.sh で構築した環境', { concurrency: 3 }, () => {
  const made = []
  let built, builtOnSameNames

  /** setup.sh を実行し終えた環境の写しを作ります。edit には、偽の cf の状態と作業の記録を変える関数を渡します。 */
  function scenario(edit = () => {}, from = built) {
    const repository = copyRepository()
    const files = environment({ repository, settings: null, data: false })
    made.push(repository, files.dir)
    cpSync(from.dir, files.dir, { recursive: true })
    for (const worker of WORKERS) cpSync(join(from.repository, 'workers', worker, '.cloudflare'), join(repository, 'workers', worker, '.cloudflare'), { recursive: true })
    clearLog(files)
    const cf = cfState(files)
    const state = recordOf(files)
    edit({ cf, state, files })
    writeFileSync(files.cfState, JSON.stringify(cf))
    writeFileSync(stateFileOf(files), JSON.stringify(state))
    return files
  }

  const change = (files, edit) => {
    const cf = cfState(files)
    edit(cf)
    writeFileSync(files.cfState, JSON.stringify(cf))
  }

  /** Cloudflare の状態が、setup.sh を使う前に戻ったことを確かめます。失効した証明書だけは、一覧から消せません。 */
  function assertCloudRestored(files, initial = OTHERS) {
    const { certificates, bucketJobs: _jobs, accounts: _accounts, ...now } = cfState(files)
    for (const [key, value] of Object.entries(now)) {
      if (value === null || typeof value !== 'object') continue
      assert.deepEqual(value, initial[key] ?? (Array.isArray(value) ? [] : {}), key)
    }
    assert.deepEqual(certificates.filter(certificate => certificate.status !== 'revoked'), initial.certificates ?? [])
  }

  async function build(state, prepare = () => {}) {
    const repository = copyRepository()
    const files = environment({ repository, state, settings: null })
    made.push(repository, files.dir)
    prepare(files)
    const result = await start(files, 'setup.sh', ['--yes'], SETUP_ENV)
    assert.equal(result.status, 0, result.output)
    return files
  }

  before(async () => {
    const withUserTable = files => {
      const db = new DatabaseSync(join(files.dir, 'd1-00000000-0000-4000-8000-000000000002.sqlite'))
      db.exec('CREATE TABLE user_table (id TEXT)')
      db.close()
    }
    ;[built, builtOnSameNames] = await Promise.all([build(OTHERS), build(SAME_NAMES, withUserTable)])
  })
  after(() => {
    for (const path of made) rmSync(path, { recursive: true, force: true })
  })

  test('--dry-run は、サインインしていてもいなくても、消すものを表示するだけで、何も変えない', async () => {
    for (const signedIn of [true, false]) {
      const files = scenario(({ cf }) => { cf.signedIn = signedIn })
      const before = { cf: readFileSync(files.cfState, 'utf8'), state: readFileSync(stateFileOf(files), 'utf8'), env: readFileSync(files.envFile, 'utf8') }
      const result = await start(files, 'destroy.sh', ['--dry-run'])
      assert.equal(result.status, 0, result.output)
      assert.match(result.stdout, /予定: Worker rag-state を消す/)
      assert.match(result.stdout, /--dry-run なので実行しません: cf d1 delete /)
      assert.match(result.stdout, /監査記録（R2 バケット rag-audit、D1 データベース rag-audit）/)
      assert.match(result.stdout, /予定: 設定ファイル/)
      assert.deepEqual(changingCommands(files), [])
      assert.equal(readFileSync(files.cfState, 'utf8'), before.cf)
      assert.equal(readFileSync(stateFileOf(files), 'utf8'), before.state)
      assert.equal(readFileSync(files.envFile, 'utf8'), before.env)
      assert.deepEqual(buildOutputs(files), WORKERS)
      assertNoSecrets(files, { 画面の表示: result.output })
    }
  })

  test('setup.sh が作ったものをすべて消し、はじめからあったものには触れない', async () => {
    const files = scenario(({ cf, state, files }) => {
      // サインインとコマンドも、setup.sh が用意したことにします。
      Object.assign(state.made.local.entries, {
        'signin:cf': { kind: 'signin', name: 'cf', origin: 'created' },
        'deps:node_modules': { kind: 'deps', name: 'node_modules', origin: 'created' },
        'tool:gum': { kind: 'tool', name: 'gum', origin: 'created' },
        'data:docs': { kind: 'data', name: relative(files.repository, join(files.dataDir, 'docs.ndjson')), origin: 'created' },
      })
      cf.buckets['rag-audit'].objects = 1200
      // ホスト名を変えたあとに残った、前のホスト名の証明書です。
      cloudOf(state)['cert-pack:example.test/old.example.test certificate-old'] = { kind: 'cert-pack', name: 'example.test/old.example.test certificate-old', zone: 'example.test', origin: 'created', id: 'certificate-old' }
      cf.certificatePacks.push({ id: 'pack-old', zone: 'zone-1', type: 'advanced', hosts: ['old.example.test'], status: 'active', certificates: [{ id: 'certificate-old' }] })
      // 利用者が .production/ に置いたファイルは残します。
      writeFileSync(join(files.stateDir, 'メモ.txt'), '利用者のファイル')
      mkdirSync(join(files.dir, 'bin'))
      writeFileSync(join(files.dir, 'bin/brew'), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >>"$BREW_LOG"\n')
      chmodSync(join(files.dir, 'bin/brew'), 0o755)
    })
    const brewLog = join(files.dir, 'brew.log')
    const env = { PATH: `${join(files.dir, 'bin')}:${files.env.PATH}`, BREW_LOG: brewLog }
    const secrets = { files: { stateDir: join(files.dir, 'kept-secrets') } }
    cpSync(files.stateDir, secrets.files.stateDir, { recursive: true })

    // 1 回目は、手作業が残るので、記録とシークレットを残して終わります。
    const first = await start(files, 'destroy.sh', ['--yes'], env)
    assert.equal(first.status, 3, first.output)
    assertCloudRestored(files)
    assert.match(first.output, /手作業が必要です: TypeSafe AI と Anthropic の API キーを消す/)
    assert.match(first.output, /手作業が必要です: シークレットと証明書の控えを消す/)
    assert.match(first.output, /npx -y cf@[\d.]+ d1 undelete [0-9a-f-]{36}（D1 データベース rag-auth）/)
    assert.ok(existsSync(join(files.stateDir, 'secrets.json')))
    assert.ok(existsSync(files.envFile))
    assert.equal(cfState(files).signedIn, true)
    assert.ok(!existsSync(brewLog))
    // ほかの Worker に使われている Worker を、使う側より先に消しません。
    const deleted = commandsOf(files).filter(command => command.startsWith('workers delete'))
    assert.deepEqual(deleted, ['monitor', 'api', 'auth', 'audit', 'state'].map(worker => `workers delete rag-${worker} --force`))

    // 2 回目は、手作業を済ませたことを伝えます。消し終えたものは、もう一度消しません。
    clearLog(files)
    const second = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE], env)
    assert.equal(second.status, 0, second.output)
    assert.deepEqual(changingCommands(files), ['auth logout'])
    assert.match(second.stdout, /setup\.sh が作ったものと変えた設定は、すべて元に戻りました/)
    assert.ok(!existsSync(files.envFile))
    assert.deepEqual(readdirSync(files.stateDir), ['メモ.txt'])
    assert.deepEqual(buildOutputs(files), [])
    assert.deepEqual(packageDirs(files.repository).filter(dir => existsSync(join(dir, 'node_modules'))), [])
    assert.deepEqual(readdirSync(files.dataDir).toSorted(), ['source.ndjson', 'tests.ndjson'])
    assert.equal(readFileSync(brewLog, 'utf8'), 'uninstall gum\n')

    assertNoSecrets(secrets.files, { '1 回目の表示': first.output, '2 回目の表示': second.output, 'cf の引数': readFileSync(files.cfLog, 'utf8') })
  })

  test('同じ名前のものがはじめからあったときは、残したまま、setup.sh を使う前の状態に戻す', async () => {
    const files = scenario(undefined, builtOnSameNames)
    assert.equal(cfState(files).workers['rag-monitor'].versions.length, 2)
    // setup.sh は、足したベクトルの ID だけを残しています。はじめからあった docs-0 は入りません。
    assert.deepEqual(cfState(files).vectorize.find(index => index.name === 'oss-docs').ids, ['before-1', 'docs-0', 'before-2', 'docs-1', 'docs-2'])
    assert.deepEqual(readJson(join(files.stateDir, 'added-vectors-oss-docs.json')), ['docs-1', 'docs-2'])

    // 残した rag-monitor が呼び出しているので、rag-state だけは、rag-monitor を前のバージョンに戻すまで消せません。
    const result = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE])
    assert.equal(result.status, 1, result.output)
    assert.match(result.stdout, /消せなかったもの\n {2}- 消せませんでした: Worker rag-state\n/)
    assert.match(result.stdout, /元に戻しました: Vectorize のインデックス oss-docs（setup\.sh が足したベクトル 2 件を消し、インデックスは残します）/)
    assert.match(result.output, /手作業が必要です: はじめからあったものを、setup\.sh を使う前の状態に戻す/)
    assert.ok(result.output.includes(`cf workers deployments create --worker rag-monitor --strategy percentage --versions '[{"version_id":"version-before","percentage":100}]' --bypass-deployment-checks`))
    assert.deepEqual(tablesOf(files, 'rag-audit'), ['user_table'])

    // 案内した操作を利用者が済ませると、残りを消して終わります。戻したものには、もう触れません。
    change(files, state => {
      state.workers['rag-monitor'] = SAME_NAMES.workers['rag-monitor']
      // 通知のバージョンは、更新するたびに上がります。
      for (const policy of state.spendPolicies) policy.version = SAME_NAMES.spendPolicies.find(({ id }) => id === policy.id).version
    })
    clearLog(files)
    const again = await start(files, 'destroy.sh', ['--yes', '--done', 'restore', ...GUIDES_DONE])
    assert.equal(again.status, 0, again.output)
    assert.deepEqual(changingCommands(files), ['workers delete rag-state --force'])
    assertCloudRestored(files, SAME_NAMES)
    assert.ok(!existsSync(files.stateDir))
  })

  test('ベクトルが 100 件を超えていても、インデックスと、setup.sh が足したベクトルを消せる', async () => {
    const vectors = (prefix, length) => Array.from({ length }, (_, number) => `${prefix}-${number}`)
    const added = vectors('added', 250)
    const files = scenario(({ cf, state }) => {
      const [docs, source] = ['oss-docs', 'oss-source'].map(name => cf.vectorize.find(index => index.name === name))
      docs.ids = ['before-1', ...added, 'before-2']
      source.ids = vectors('source', 201)
      // 100 件を超えるベクトルが入ったインデックスを消せず、消したベクトルがなくなるまでに時間がかかる場合です。
      Object.assign(cf, { vectorPageSize: 80, indexDeleteLimit: 100, vectorDeletesAfter: 2 })
      // setup.sh が、登録済みの資料の削除を途中で止めた記録です。残すと、次の setup.sh が、残した oss-docs の中身をすべて消します。
      for (const name of ['oss-docs', 'oss-source']) state[`vectorize.${name}.clearing`] = '1'
    }, builtOnSameNames)
    writeFileSync(join(files.stateDir, 'added-vectors-oss-docs.json'), JSON.stringify(added))
    clearLog(files)

    const result = await start(files, 'destroy.sh', ['--yes', '--step', 'vectorize'])
    assert.equal(result.status, 0, result.output)
    assert.match(result.stdout, /インデックス oss-source は、ベクトルが入ったままでは消せませんでした。先にベクトルを消します。/)
    const names = cfState(files).vectorize.map(index => index.name)
    assert.deepEqual(names, ['other-index', 'oss-docs', 'oss-tests'])
    assert.deepEqual(Object.keys(recordOf(files)).filter(key => key.startsWith('vectorize.')), [])

    const deletedVectors = name =>
      readLog(files)
        .filter(({ argv }) => argv.slice(0, 5).join(' ') === `vectorize vectors bulk-delete --index-name ${name}`)
        .map(({ argv }) => JSON.parse(argv[argv.indexOf('--body') + 1]).ids)
    // はじめからあったインデックスからは、setup.sh が足したベクトルだけを消します。
    assert.deepEqual(deletedVectors('oss-docs').map(ids => ids.length), [100, 100, 50])
    assert.deepEqual(deletedVectors('oss-docs').flat(), added)
    // setup.sh が作ったインデックスは、空にしてから消します。1 回目の失敗では、まだベクトルを消しません。
    assert.deepEqual(deletedVectors('oss-source').map(ids => ids.length), [100, 100, 1])
    const deleting = changingCommands(files).filter(command => command.includes('oss-source')).map(command => command.split(' ').slice(0, 3).join(' '))
    const [whole, some] = ['vectorize delete oss-source', 'vectorize vectors bulk-delete']
    assert.deepEqual(deleting, [whole, whole, some, some, some, whole])
  })

  test('一部を消したあとに構築し直すと、消したものだけを作り直す。そのあとも、すべて消せる', async () => {
    const files = scenario()
    const before = cfState(files)
    for (const step of ['workers', 'waf']) {
      const result = await start(files, 'destroy.sh', ['--yes', '--step', step])
      assert.equal(result.status, 0, result.output)
    }
    assert.deepEqual(Object.keys(cfState(files).workers), ['other-app'])
    assert.deepEqual(cfState(files).rulesets, OTHERS.rulesets)

    const rebuilt = await start(files, 'setup.sh', ['--yes'], SETUP_ENV)
    assert.equal(rebuilt.status, 0, rebuilt.output)
    const cf = cfState(files)
    const rulesOf = state => state.rulesets.flatMap(ruleset => ruleset.rules.map(rule => `${ruleset.phase} ${rule.ref}`)).toSorted()
    assert.deepEqual(Object.keys(cf.workers).toSorted(), Object.keys(before.workers).toSorted())
    assert.deepEqual(rulesOf(cf), rulesOf(before))
    for (const key of ['d1', 'buckets', 'vectorize', 'gateways', 'widgets', 'spendPolicies', 'emailAddresses', 'sendingDomains', 'mtlsHostnames', 'certificates']) {
      assert.deepEqual(cf[key], before[key], key)
    }

    const last = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE])
    assert.equal(last.status, 0, last.output)
    assertCloudRestored(files)
    assert.ok(!existsSync(files.stateDir))
  })

  test('消せないものがあっても、ほかを消す。原因を直してやり直すと、残りを消す', async () => {
    const files = scenario(({ cf }) => {
      cf.failures = ['d1 delete']
      // 1 回目だけ失敗する操作は、待って試し直します。
      cf.failOnce = ['queues delete', 'workers delete rag-state']
      // バケットを空にするジョブが、待つ時間のうちに終わりません。
      cf.bucketJobPolls = 1000
      cf.buckets['rag-audit'].objects = 5
      // ダッシュボードで先に Worker を消していても、残った証明書を消します。
      delete cf.workers['rag-monitor']
      delete cf.workers['rag-api']
      cf.domains = cf.domains.filter(domain => domain.service !== 'rag-api')
      cf.dnsRecords = cf.dnsRecords.filter(record => !record.name.startsWith('rag-api'))
    })
    const first = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE], { RAG_DESTROY_JOB_WAIT_SECONDS: '2' })
    assert.equal(first.status, 1, first.output)
    const cf = cfState(files)
    assert.deepEqual(cf.d1.map(database => database.name).toSorted(), ['other-db', 'rag-audit', 'rag-auth'])
    assert.ok(cf.buckets['rag-audit'])
    assert.deepEqual(Object.keys(cf.workers), ['other-app'])
    assert.deepEqual(cf.queues, OTHERS.queues)
    assert.deepEqual(cf.certificatePacks, OTHERS.certificatePacks)
    assert.match(first.stdout, /消せなかったもの\n {2}- 消せませんでした: R2 バケット rag-audit\n {2}- 消せませんでした: D1 データベース rag-auth\n/)
    assert.match(first.stdout, / {4}cf d1 delete [0-9a-f-]{36} --force\n/)
    assert.match(first.stderr, /2 秒待っても、ファイルを消すジョブが終わりませんでした/)
    // 次の実行で使う、記録とシークレットを残します。
    assert.ok(existsSync(join(files.stateDir, 'secrets.json')))

    change(files, state => { Object.assign(state, { failures: [], bucketJobPolls: 0 }) })
    const second = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE])
    assert.equal(second.status, 0, second.output)
    assertCloudRestored(files)
    assert.ok(!existsSync(files.stateDir))
  })

  test('状態を調べられないものは、消したことにしない', async () => {
    const files = scenario(({ cf }) => { cf.failures = ['vectorize list'] })
    const result = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE])
    assert.equal(result.status, 1, result.output)
    assert.match(result.stdout, /調べられなかったので、消していないものがあります: cf vectorize list/)
    assert.ok(cfState(files).vectorize.some(index => index.name === 'oss-docs'))
    assert.ok(existsSync(stateFileOf(files)))
  })

  /** 記録を残さない、前のバージョンの setup.sh で構築した環境にします。 */
  const withoutRecord = ({ state }) => {
    delete state.made
    for (const key of Object.keys(state).filter(name => name.startsWith('guided.'))) delete state[key]
  }

  test('記録がない環境では、決められないものを残して知らせる。--include-unrecorded を付けると消す', async () => {
    const files = scenario(({ cf, state }) => {
      withoutRecord({ state })
      // インデックスの世代を切り替えたあとに残った、前の世代のインデックスです。
      state['vectorize.oss-docs-old.sha256'] = 'digest'
      cf.vectorize.push({ name: 'oss-docs-old', config: {}, vectors: 1 })
    })
    const env = { RAG_ALERT_EMAIL_TO: SETUP_ENV.RAG_ALERT_EMAIL_TO, RAG_ALERT_EMAIL_FROM: SETUP_ENV.RAG_ALERT_EMAIL_FROM }
    const first = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE], env)
    assert.equal(first.status, 3, first.output)
    assert.match(first.stdout, /^setup\.sh が作ったのかを決められないもの$/m)
    const kept = cfState(files)
    // 名前とデプロイの記録から、setup.sh が作ったと分かるものは消えます。
    assert.deepEqual(Object.keys(kept.workers), ['other-app'])
    assert.deepEqual(kept.rulesets[0].rules, OTHERS.rulesets[0].rules)
    assert.deepEqual(kept.mtlsHostnames, OTHERS.mtlsHostnames)
    assert.deepEqual(kept.certificatePacks, OTHERS.certificatePacks)
    assert.deepEqual(kept.spendPolicies, OTHERS.spendPolicies)
    // 名前が同じというだけでは、消しません。
    assert.deepEqual(kept.d1.map(database => database.name).toSorted(), ['other-db', 'rag-audit', 'rag-auth'])
    assert.ok(kept.buckets['rag-audit'])
    assert.match(first.stdout, /- Vectorize のインデックス: oss-docs-old/)
    assert.ok(existsSync(stateFileOf(files)))

    // Worker を消したあとでも、残りを消し終えられます。
    const second = await start(files, 'destroy.sh', ['--yes', '--include-unrecorded', ...GUIDES_DONE], env)
    assert.equal(second.status, 0, second.output)
    const now = cfState(files)
    assert.deepEqual(now.d1, OTHERS.d1)
    assert.deepEqual(now.buckets, OTHERS.buckets)
    assert.deepEqual(now.vectorize, OTHERS.vectorize)
    assert.deepEqual(now.emailAddresses, OTHERS.emailAddresses)
    assert.deepEqual(now.zones, OTHERS.zones)
    // 送信の登録を取り消しても、DMARC のレコードは残ります。はじめからあったものかもしれないので、消し方だけを知らせます。
    assert.match(second.stdout, /TXT _dmarc\.example\.test（.*cf dns records delete dns-[0-9a-f]+ --zone zone-1）/)
    assert.ok(!existsSync(files.envFile) && !existsSync(files.stateDir))
  })

  test('端末では、記録がないものを 1 つずつ聞き、残すと答えたものを残す', { skip: !hasTerminal && 'util-linux の script コマンドがありません' }, async () => {
    const files = scenario(withoutRecord)
    const command = args => ['bash', pathOf('destroy.sh', files.repository), ...args]
    const names = ['Queue rag-audit', 'Queue rag-audit-dlq', 'Queue rag-control', 'R2 バケット rag-audit', 'D1 データベース rag-auth', 'D1 データベース rag-audit', 'Vectorize のインデックス oss-docs', 'Vectorize のインデックス oss-source', 'Vectorize のインデックス oss-tests', 'AI Gateway rag-gateway', 'Turnstile ウィジェット rag-login']
    const keep = ['D1 データベース rag-audit', 'Vectorize のインデックス oss-tests']
    const result = await runInTerminal(command([]), {
      cwd: files.repository,
      env: files.env,
      answers: [
        [/番号 \[2\]: /, '3'],
        ...names.map(name => [new RegExp(`^${name} を消しますか`, 'm'), keep.includes(name) ? 'n' : 'y']),
        [/これらを消しますか/, 'n'],
        [/example\.test と入力してください/, 'example.test'],
        [/API キーを消す[\s\S]*操作が済んだら Enter/, ''],
        [/控えを消す[\s\S]*操作が済んだら Enter/, ''],
      ],
    })
    assert.deepEqual(result.unanswered, [], result.output)
    assert.equal(result.status, 0, result.output)
    const cf = cfState(files)
    assert.deepEqual(cf.d1.map(database => database.name).toSorted(), ['other-db', 'rag-audit'])
    assert.deepEqual(cf.vectorize.map(index => index.name).toSorted(), ['oss-tests', 'other-index'])
    assert.deepEqual(cf.queues, OTHERS.queues)
    // 残すと答えたファイルでも、setup.sh だけが書く設定は消します。
    assert.ok(!existsSync(files.stateDir))
    assert.doesNotMatch(readFileSync(files.envFile, 'utf8'), /^RAG_AUTH_JWKS|^RAG_TURNSTILE_SITE_KEY/m)
  })

  test('端末では、Worker を消すと決めたあとに決められない証明書が見つかれば、続けて聞く', { skip: !hasTerminal && 'util-linux の script コマンドがありません' }, async () => {
    // 作業の記録をなくした環境では、Worker も setup.sh が作ったのかを決められません。
    const files = scenario(({ cf }) => cf.certificatePacks.push({ id: 'pack-before', zone: 'zone-1', type: 'advanced', hosts: ['auth.example.test'], status: 'active', certificates: [] }))
    rmSync(files.stateDir, { recursive: true })
    const result = await runInTerminal(['bash', pathOf('destroy.sh', files.repository)], {
      cwd: files.repository,
      env: files.env,
      answers: [
        [/ゾーンの名前（/, 'example.test'],
        [/- Worker: rag-auth[\s\S]*番号 \[2\]: /, '1'],
        [/- ホスト名の証明書: auth\.example\.test pack-before[\s\S]*番号 \[2\]: /, '1'],
        [/これらを消しますか/, 'n'],
        [/example\.test と入力してください/, ''],
      ],
    })
    assert.deepEqual(result.unanswered, [], result.output)
    assert.equal(result.status, 0, result.output)
    assert.deepEqual(changingCommands(files), [])
    const { entries } = readJson(stateFileOf(files)).made['account-1']
    assert.equal(entries['worker:rag-auth'].origin, 'created')
    assert.equal(entries['cert-pack:example.test/auth.example.test pack-before'].origin, 'created')
  })

  test('デプロイで付いた証明書を利用者が作り直していたら、決められないことを知らせて残す', async () => {
    const files = scenario(({ cf }) => {
      const pack = cf.certificatePacks.find(({ hosts }) => hosts.includes('auth.example.test'))
      Object.assign(pack, { id: 'pack-mine', primary_certificate: 'certificate-mine', certificates: [{ id: 'certificate-mine', hosts: pack.hosts }] })
    })
    const first = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE])
    assert.equal(first.status, 3, first.output)
    assert.match(first.stdout, /^setup\.sh が作ったのかを決められないもの$\n.*証明書: auth\.example\.test pack-mine（デプロイで付いた証明書が見つからない/m)
    assert.doesNotMatch(first.stdout, /最初の実行からの記録がそろっていません/)
    assert.deepEqual(cfState(files).certificatePacks.map(({ id }) => id), ['pack-universal', 'pack-mine'])
    assert.ok(existsSync(stateFileOf(files)))

    const second = await start(files, 'destroy.sh', ['--yes', '--include-unrecorded', ...GUIDES_DONE])
    assert.equal(second.status, 0, second.output)
    assertCloudRestored(files)
    assert.ok(!existsSync(files.stateDir))
  })

  test('確認の答えが違うか、確認できないときは、何も消さない', async () => {
    const files = scenario()
    const before = readFileSync(files.cfState, 'utf8')
    const refused = await start(files, 'destroy.sh', [])
    assert.equal(refused.status, 1, refused.output)
    assert.match(refused.stderr, /--yes を付けて実行してください/)
    if (hasTerminal) {
      const wrong = await runInTerminal(['bash', pathOf('destroy.sh', files.repository)], { cwd: files.repository, env: files.env, answers: [[/example\.test と入力してください/, 'example.com']] })
      assert.equal(wrong.status, 0, wrong.output)
      assert.match(wrong.output, /入力が違うので、何も消さずに終わります/)
    }
    assert.equal(readFileSync(files.cfState, 'utf8'), before)
    assert.deepEqual(changingCommands(files), [])
    assert.ok(existsSync(files.envFile))
  })

  test('setup.sh が追加したゾーンは、ネームサーバーを切り替えてから消す', async () => {
    const files = scenario(({ cf, state }) => {
      cloudOf(state)['zone:example.test'] = { kind: 'zone', name: 'example.test', origin: 'created', id: 'zone-1', zone: 'example.test' }
      cf.dnsRecords = cf.dnsRecords.filter(record => !OTHERS.dnsRecords.some(({ id }) => id === record.id))
    })
    const first = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE])
    assert.equal(first.status, 3, first.output)
    assert.match(first.output, /ドメイン example\.test のネームサーバーを、Cloudflare から別の会社に切り替える/)
    assert.equal(cfState(files).zones.length, 1)
    assert.ok(existsSync(stateFileOf(files)))

    // 利用者が足した DNS レコードがあるときは、端末で答えを聞くまで消しません。
    change(files, cf => { cf.dnsRecords.push({ id: 'dns-later', zone: 'zone-1', type: 'A', name: 'shop.example.test', content: '192.0.2.20' }) })
    const second = await start(files, 'destroy.sh', ['--yes', '--done', 'nameservers', ...GUIDES_DONE])
    assert.equal(second.status, 3, second.output)
    assert.match(second.stdout, /setup\.sh が作っていない DNS レコードが 1 件あります: A shop\.example\.test/)
    assert.equal(cfState(files).zones.length, 1)

    change(files, cf => { cf.dnsRecords = [] })
    const third = await start(files, 'destroy.sh', ['--yes', '--done', 'nameservers', ...GUIDES_DONE])
    assert.equal(third.status, 0, third.output)
    assert.deepEqual(cfState(files).zones, [])
    assert.ok(!existsSync(files.stateDir))
  })

  test('選んだ手順だけを実行できる。残っているものがあるあいだは、手元のファイルを消さない', async () => {
    const files = scenario()
    const waf = await start(files, 'destroy.sh', ['--yes', '--step', 'waf'])
    assert.equal(waf.status, 0, waf.output)
    assert.deepEqual(cfState(files).rulesets, OTHERS.rulesets)
    assert.ok(cfState(files).workers['rag-api'])

    const local = await start(files, 'destroy.sh', ['--yes', '--step', 'local'])
    assert.equal(local.status, 3, local.output)
    assert.match(local.stdout, /まだ残っているもの/)
    assert.match(local.stdout, /残っている作業があるので、手元のファイルは消しません/)
    assert.ok(existsSync(files.envFile))
  })

  test('別のアカウントに作ったものがあれば知らせて、記録を残す。そのアカウントの分も消すと、最後まで終わる', async () => {
    const files = scenario(({ state }) => {
      state.made['account-2'] = { complete: true, entries: { 'queue:rag-audit': { kind: 'queue', name: 'rag-audit', origin: 'created', id: 'queue-2' } } }
    })
    const result = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE], { CLOUDFLARE_ACCOUNT_ID: 'account-1' })
    assert.equal(result.status, 3, result.output)
    assert.match(result.output, /別のアカウント account-2 に作ったものも 1 件あります/)
    assertCloudRestored(files)
    assert.ok(existsSync(stateFileOf(files)))

    // 消し終えたアカウントの分は、まだ残っているものとして数えません。
    const last = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE], { CLOUDFLARE_ACCOUNT_ID: 'account-2' })
    assert.doesNotMatch(last.output, /別のアカウント/)
    assert.equal(last.status, 0, last.output)
    assert.ok(!existsSync(files.stateDir))
  })

  test('API トークンを使ったときは、最後にトークンの消し方を案内し、もう一度の実行を求めない', async () => {
    const files = scenario(({ cf, state }) => {
      cf.signedIn = false
      state['guided.api-token'] = 'yes'
      // 利用者が作った設定ファイルに、setup.sh が設定を足していました。
      state.made.local.entries['env-file:production.env'].origin = 'found'
    })
    writeFileSync(files.envFile, `# 利用者のメモ\nRAG_ZONE='example.test'\n${readFileSync(files.envFile, 'utf8')}`)
    const result = await start(files, 'destroy.sh', ['--yes', ...GUIDES_DONE], { CLOUDFLARE_API_TOKEN: 'good-token' })
    assert.equal(result.status, 3, result.output)
    assertCloudRestored(files)
    assert.match(result.output, /手作業が必要です: Cloudflare の API トークンを消す/)
    assert.match(result.stdout, /もう一度実行する必要はありません/)
    assert.ok(!existsSync(files.stateDir))
    const text = readFileSync(files.envFile, 'utf8')
    assert.match(text, /^# 利用者のメモ\nRAG_ZONE='example\.test'$/m)
    assert.doesNotMatch(text, /RAG_AUTH_JWKS|RAG_TURNSTILE_SITE_KEY/)
  })
})

describe('消すものがない環境', { concurrency: 3 }, () => {
  test('設定ファイルも作業の記録もないときは、ゾーンの指定を求めて止まる', async () => {
    const files = environment({ settings: null })
    const result = await start(files, 'destroy.sh', ['--yes'])
    assert.equal(result.status, 2, result.output)
    assert.match(result.stderr, /必要な設定がありません: RAG_ZONE/)
    assert.deepEqual(readLog(files).filter(entry => entry.argv[0] !== '--version'), [])
  })

  test('サインインしていないと、サインインのしかたを案内して止まる', async () => {
    const files = environment({ state: { signedIn: false } })
    const result = await start(files, 'destroy.sh', ['--yes'])
    assert.equal(result.status, 3, result.output)
    assert.match(result.output, /手作業が必要です: Cloudflare にサインインする/)
    assert.deepEqual(changingCommands(files), [])
  })
})
