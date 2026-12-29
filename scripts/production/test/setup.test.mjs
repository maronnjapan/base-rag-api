// リポジトリの直下の setup.sh と、scripts/production/ の control.sh、rotate-signing-key.sh を、最初から最後まで実行するテストです。
//
// Cloudflare には接続しません。cf の代わりに fake-cf.mjs、curl の代わりに fake-curl.mjs を使います。
// 設定ファイル、シークレットの保管ファイル、作業の記録は、テストごとの一時フォルダーに作ります。
// `cf build` だけは本物を実行するので、workers/*/.cloudflare/ のビルドの結果が書き換わります。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hasTerminal, runInTerminal } from './terminal.mjs'

const scripts = fileURLToPath(new URL('../', import.meta.url))
const root = fileURLToPath(new URL('../../../', import.meta.url))
const testDir = fileURLToPath(new URL('./', import.meta.url))
const realCf = join(root, 'workers/auth/node_modules/.bin/cf')

/** スクリプトの場所です。構築のスクリプトはリポジトリの直下に、運用のスクリプトは scripts/production/ にあります。 */
const pathOf = script => join(script === 'setup.sh' ? root : scripts, script)

const PASSWORD = 'correct horse battery staple'
/** API Worker が呼び出す、ほかの会社の API のキーです。 */
const API_KEYS = { RAG_SECRET_TYPESAFE_API_KEY: 'typesafe-test-key', RAG_SECRET_ANTHROPIC_API_KEY: 'anthropic-test-key' }
const ZONE = { id: 'zone-1', name: 'example.test', status: 'active', plan: { name: 'Free Website' }, name_servers: ['ada.ns.example', 'bob.ns.example'], account: { id: 'account-1' } }

/** テストごとの環境を作ります。state は偽の cf の最初の状態、settings は production.env に書く行です。 */
function environment({ state = {}, settings = ["RAG_ZONE='example.test'"], data = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-production-flow-'))
  const files = {
    dir,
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
    USER: 'tester',
  }
  return files
}

/** スクリプトを、端末でない状態で実行します。 */
function run(files, script, args, extraEnv = {}) {
  const result = spawnSync('bash', [pathOf(script), ...args], { env: { ...files.env, ...extraEnv }, encoding: 'utf8', input: '', maxBuffer: 64 * 1024 * 1024 })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}\n${result.stderr}` }
}

const cfState = files => JSON.parse(readFileSync(files.cfState, 'utf8'))
const readLog = files => (existsSync(files.cfLog) ? readFileSync(files.cfLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
const clearLog = files => writeFileSync(files.cfLog, '')
const commandsOf = files => readLog(files).map(entry => entry.argv.join(' '))

/** Cloudflare の設定を変えないコマンドです。 */
const READ_ONLY =
  /^(--version|auth whoami|build|accounts |zones list|d1 list|d1 migrations list|d1 query|queues list|ai run|r2 buckets list|r2 buckets (locks|lifecycle) get|vectorize list|vectorize vectors list|ai-gateway gateways list|turnstile widgets (list|get)|email-routing addresses list|email-sending subdomains (list|dns status)|alerting policies list|rulesets (entrypoint get|list)|workers (versions|secrets) list|ssl client-certificates get|ssl certificate-authorities hostname-associations get|billing spend-policies list)/

/** 記録の中で、設定を変えたコマンドだけを返します。d1 query は、SELECT でないものを数えます。 */
function changingCommands(files) {
  return readLog(files)
    .filter(entry => {
      const command = entry.argv.join(' ')
      if (command.startsWith('d1 query')) return !/^\s*SELECT/i.test(JSON.parse(entry.argv[entry.argv.indexOf('--body') + 1]).sql)
      return !READ_ONLY.test(command)
    })
    .map(entry => entry.argv.join(' '))
}

/** シークレットの値が、文字列の中に出ていないことを確かめます。 */
function assertNoSecrets(files, texts) {
  const secrets = JSON.parse(readFileSync(join(files.stateDir, 'secrets.json'), 'utf8'))
  const needles = { PASSWORD, ...secrets }
  for (const key of JSON.parse(secrets.OIDC_SIGNING_JWKS).keys) needles[`署名鍵 ${key.kid} の d`] = key.d
  delete needles.OIDC_SIGNING_JWKS
  for (const [name, value] of Object.entries(needles)) {
    if (value === 'disabled') continue
    for (const [where, text] of Object.entries(texts)) assert.ok(!text.includes(value), `${name} の値が ${where} に出ています`)
  }
}

const publicKids = files => JSON.parse(/^RAG_AUTH_JWKS='(.*)'$/m.exec(readFileSync(files.envFile, 'utf8'))[1]).keys.map(key => key.kid)

test('--list と --help は、設定がなくても表示できる', () => {
  const files = environment({ settings: null })
  const list = run(files, 'setup.sh', ['--list'])
  assert.equal(list.status, 0)
  for (const id of ['prereq', 'settings', 'signin', 'zone', 'd1', 'queues', 'r2', 'vectorize', 'ai-gateway', 'turnstile', 'secrets', 'alert-email', 'register', 'waf', 'rate-limit', 'deploy', 'mtls', 'spend', 'verify', 'summary']) {
    assert.match(list.stdout, new RegExp(`\\b${id}\\b`))
  }
  // Workers Paid は契約済みを前提にするので、契約を確かめる手順はありません。
  assert.doesNotMatch(list.stdout, /\bplan\b/)
  for (const script of ['setup.sh', 'control.sh', 'rotate-signing-key.sh']) {
    const help = run(files, script, ['--help'])
    assert.equal(help.status, 0, script)
    assert.match(help.stdout, /使い方/)
  }
  assert.deepEqual(readLog(files), [])
})

test('--dry-run は、サインインしていなくても全部の予定を表示し、何も作らない', () => {
  const files = environment({ state: { signedIn: false }, settings: null })
  const result = run(files, 'setup.sh', ['--dry-run'])
  // 予定を表示するだけなので、手作業は残りません。
  assert.equal(result.status, 0, result.output)
  assert.match(result.stdout, /--dry-run なので実行しません: cf d1 create --name rag-auth/)
  assert.match(result.stdout, /予定: Worker rag-monitor（デプロイ）/)
  assert.doesNotMatch(result.stdout, /手作業が必要です/)
  assert.ok(!existsSync(files.envFile))
  assert.ok(!existsSync(files.stateDir))
  assert.deepEqual(changingCommands(files), [])
})

test('端末でない実行で必要な設定がないと、設定のしかたを表示して終了コード 2 で止まる', () => {
  const files = environment({ settings: null })
  const result = run(files, 'setup.sh', ['--yes'])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /必要な設定がありません: RAG_ZONE/)
  assert.match(result.stderr, /--from settings/)
  assert.deepEqual(changingCommands(files), [])
})

test('サインインしていないと、サインインのしかたを案内して終了コード 3 で止まる', () => {
  const files = environment({ state: { signedIn: false } })
  const result = run(files, 'setup.sh', ['--yes'])
  assert.equal(result.status, 3)
  assert.match(result.output, /Cloudflare にサインインする/)
  assert.match(result.output, /--from signin/)
})

test('ゾーンが有効になるまで、先へ進まない', () => {
  const files = environment({ state: { zones: [{ ...ZONE, status: 'pending' }] } })
  const result = run(files, 'setup.sh', ['--yes'])
  assert.equal(result.status, 3)
  assert.match(result.output, /ada\.ns\.example/)
  assert.match(result.output, /--from zone/)
  assert.deepEqual(changingCommands(files), [])
})

test('ほかのカスタムルールと合わせて上限を超えるときは、ルールを作らずに止まる', () => {
  const others = [1, 2].map(index => ({ id: `other-${index}`, description: `ほかのルール ${index}`, expression: `(ip.src eq 192.0.2.${index})`, action: 'block', enabled: true }))
  const files = environment({ state: { rulesets: [{ id: 'ruleset-1', zone: 'zone-1', name: 'default', kind: 'zone', phase: 'http_request_firewall_custom', rules: others }] } })
  const result = run(files, 'setup.sh', ['--yes', '--step', 'waf'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /この構成のルールを足すと 6 件になります/)
  assert.match(result.stderr, /--from waf/)
  assert.equal(cfState(files).rulesets[0].rules.length, 2)
})

test('構築、やり直し、鍵の入れ替え、運用の指示', async t => {
  const files = environment({
    settings: ["RAG_ZONE='example.test'", "RAG_FIRST_USER_ID='admin'", "RAG_FIRST_USER_EMAIL='admin@example.test'", "RAG_APP_REDIRECT_URIS='https://app.example.test/callback'", "RAG_SPEND_ALERT_EMAIL='billing@example.test'"],
  })
  const texts = {}

  await t.test('1 回の実行で、リソース、登録、ルール、Worker、証明書がそろう', () => {
    const result = run(files, 'setup.sh', ['--yes'], { RAG_FIRST_USER_PASSWORD: PASSWORD, ...API_KEYS })
    // 入力がそろっていれば、手作業は残りません。
    assert.equal(result.status, 0, result.output)
    assert.match(result.stdout, /構築は済みました。残っている作業はありません。/)
    assert.doesNotMatch(result.stdout, /手作業が必要です/)
    assert.match(result.stdout, /回答: インストールして使います。/)
    texts.firstRun = result.output

    const state = cfState(files)
    assert.deepEqual(state.d1.map(database => database.name), ['rag-auth', 'rag-audit'])
    assert.ok(state.d1.every(database => database.applied.length > 0))
    assert.deepEqual(state.queues.map(queue => queue.queue_name), ['rag-audit', 'rag-audit-dlq', 'rag-control'])
    assert.deepEqual(Object.keys(state.buckets), ['rag-audit'])
    assert.equal(state.buckets['rag-audit'].locks[0].condition.maxAgeSeconds, 365 * 86400)
    assert.equal(state.buckets['rag-audit'].lifecycle[0].deleteObjectsTransition.condition.maxAge, 400 * 86400)
    assert.deepEqual(state.vectorize.map(index => [index.name, index.config.dimensions, index.config.metric, index.vectors]), [
      ['oss-docs', 1024, 'cosine', 3],
      ['oss-source', 1024, 'cosine', 3],
      ['oss-tests', 1024, 'cosine', 3],
    ])
    assert.deepEqual(state.gateways.map(gateway => [gateway.id, gateway.authentication, gateway.collect_logs, gateway.cache_ttl]), [['rag-gateway', true, false, 0]])
    assert.deepEqual(state.widgets.map(widget => widget.domains), [['auth.example.test']])

    const custom = state.rulesets.find(ruleset => ruleset.phase === 'http_request_firewall_custom')
    const rateLimit = state.rulesets.find(ruleset => ruleset.phase === 'http_ratelimit')
    assert.equal(custom.rules.length, 4)
    assert.equal(rateLimit.rules.length, 1)
    assert.equal(rateLimit.rules[0].ratelimit.requests_per_period, 50)

    assert.deepEqual(state.workers['rag-auth'].secrets, ['DPOP_NONCE_SECRET', 'OIDC_SIGNING_JWKS', 'PSEUDONYM_KEY', 'TURNSTILE_SECRET'])
    assert.deepEqual(state.workers['rag-api'].secrets, ['ANTHROPIC_API_KEY', 'PSEUDONYM_KEY', 'TYPESAFE_API_KEY'])
    assert.deepEqual(state.workers['rag-monitor'].secrets, ['ALERT_WEBHOOK_URL', 'PROBE_CLIENT_SECRET'])
    assert.deepEqual(state.workers['rag-state'].secrets, [])
    assert.ok(Object.values(state.workers).every(worker => worker.versions.length === 1))
    assert.equal(state.certificates.length, 1)
    assert.deepEqual(state.mtlsHostnames, ['auth-mtls.example.test', 'rag-api-mtls.example.test'])
    assert.deepEqual(state.spendPolicies.map(policy => [policy.product_id, policy.action, policy.threshold_cents, policy.notification_email, policy.enabled]), [
      ['workers', 'notification', 1000, 'billing@example.test', true],
      ['durable_objects', 'notification', 1000, 'billing@example.test', true],
    ])
    // アカウント全体の利用額の通知（Budget alert）も、スクリプトが作ります。
    assert.deepEqual(state.alertPolicies.map(({ id: _id, ...policy }) => policy), [
      { name: 'rag: アカウント全体の利用額の通知', alert_type: 'billing_budget_alert', enabled: true, filters: { total_spend_dollars: ['100'] }, mechanisms: { email: [{ id: 'billing@example.test' }] } },
    ])
  })

  await t.test('呼ばれる Worker を先に、呼ぶ Worker をあとにデプロイする', () => {
    const deployed = readLog(files).filter(entry => entry.argv[0] === 'deploy').map(entry => entry.cwd.split('/').at(-1))
    assert.deepEqual(deployed, ['state', 'audit', 'auth', 'api', 'monitor'])
    // WAF のルールと登録は、Worker を公開する前に済ませます。
    const commands = commandsOf(files)
    const firstDeploy = commands.findIndex(command => command.startsWith('deploy'))
    assert.ok(commands.findIndex(command => command.startsWith('rulesets create')) < firstDeploy)
    assert.ok(commands.findIndex(command => command.startsWith('d1 query')) < firstDeploy)
    // mTLS のホスト名は、ホスト名ができたあと（デプロイのあと）に設定します。
    assert.ok(commands.findIndex(command => command.startsWith('ssl certificate-authorities hostname-associations update')) > firstDeploy)
  })

  await t.test('認可サーバーのデータベースに、クライアントと利用者が登録される', () => {
    const database = cfState(files).d1.find(candidate => candidate.name === 'rag-auth')
    const db = new DatabaseSync(join(files.dir, `d1-${database.uuid}.sqlite`))
    assert.deepEqual(db.prepare('SELECT id FROM clients ORDER BY id').all().map(row => row.id), ['rag-admin', 'rag-app', 'rag-monitor'])
    assert.deepEqual(db.prepare('SELECT client_id, client_auth_type FROM client_auths ORDER BY client_id').all().map(row => `${row.client_id}:${row.client_auth_type}`), ['rag-admin:self_signed_tls_client_auth', 'rag-monitor:client_secret_basic'])
    assert.deepEqual(db.prepare("SELECT value FROM client_redirect_uris WHERE client_id = 'rag-app'").all().map(row => row.value), ['https://app.example.test/callback'])
    const user = db.prepare("SELECT id, email, password_hash FROM users WHERE id = 'admin'").get()
    assert.equal(user.email, 'admin@example.test')
    // 保存されるのは、パスワードとシークレットのハッシュだけです。
    assert.ok(user.password_hash.length > 20 && !user.password_hash.includes(PASSWORD))
    const secrets = JSON.parse(readFileSync(join(files.stateDir, 'secrets.json'), 'utf8'))
    for (const row of db.prepare('SELECT secret FROM client_secrets').all()) assert.ok(!row.secret.includes(secrets.PROBE_CLIENT_SECRET))
    db.close()
  })

  await t.test('シークレットは、画面、cf と curl の引数、設定ファイル、作業の記録に出ない', () => {
    assertNoSecrets(files, {
      画面: texts.firstRun,
      'cf の引数': readFileSync(files.cfLog, 'utf8'),
      'curl の引数': readFileSync(files.env.FAKE_CURL_LOG, 'utf8'),
      'production.env': readFileSync(files.envFile, 'utf8'),
      作業の記録: readFileSync(join(files.stateDir, 'state.json'), 'utf8'),
      '偽の cf の状態': readFileSync(files.cfState, 'utf8').replace(/"secret": "[^"]*"/g, ''),
    })
    // 保管ファイルと秘密鍵は、所有者だけが読めます。一時ファイルは残しません。
    assert.equal(statSync(files.stateDir).mode & 0o777, 0o700)
    for (const name of ['secrets.json', 'state.json', 'admin-client.key', 'admin-client.pem']) assert.equal(statSync(join(files.stateDir, name)).mode & 0o777, 0o600, name)
    assert.ok(!existsSync(join(files.stateDir, 'tmp')))
    // デプロイに渡したシークレットのファイルも、消してあります。
    for (const entry of readLog(files).filter(candidate => candidate.argv[0] === 'deploy' && candidate.argv.includes('--secrets-file'))) {
      assert.ok(!existsSync(entry.argv[entry.argv.indexOf('--secrets-file') + 1]))
    }
  })

  await t.test('もう一度実行しても、何も作り直さない', () => {
    clearLog(files)
    const result = run(files, 'setup.sh', ['--yes'])
    assert.equal(result.status, 0, result.output)
    assert.deepEqual(changingCommands(files), [])
    assert.match(result.stdout, /構築は済みました。/)
    assert.ok(Object.values(cfState(files).workers).every(worker => worker.versions.length === 1))
  })

  await t.test('構築のあとの --dry-run は、変更の予定がないことを示す', () => {
    clearLog(files)
    const before = readFileSync(join(files.stateDir, 'state.json'), 'utf8')
    const result = run(files, 'setup.sh', ['--dry-run'])
    assert.equal(result.status, 0, result.output)
    assert.deepEqual(changingCommands(files), [])
    assert.ok(!result.stdout.includes('行う予定のこと'))
    assert.equal(readFileSync(join(files.stateDir, 'state.json'), 'utf8'), before)
  })

  await t.test('WAF が効いていないと、verify が終了コード 3 で知らせる', () => {
    const result = run(files, 'setup.sh', ['--step', 'verify'], { FAKE_CURL_MODE: 'no-waf' })
    assert.equal(result.status, 3)
    assert.match(result.stdout, /確認できません: API の \/rag のほかのパスを、WAF が拒否する（期待した状態コードは 403、実際は 404）/)
    const down = run(files, 'setup.sh', ['--step', 'verify'], { FAKE_CURL_MODE: 'down' })
    assert.equal(down.status, 3)
    assert.match(down.stdout, /auth\.example\.test に接続できません/)
  })

  await t.test('反映が遅れているときは確かめ直し、質問は、ほかの確認がすべて通ったあとに送る', () => {
    const log = files.env.FAKE_CURL_LOG
    writeFileSync(log, '')
    const slow = run(files, 'setup.sh', ['--step', 'verify'], { FAKE_CURL_MODE: 'slow-waf', RAG_VERIFY_WAIT_SECONDS: '30', RAG_VERIFY_INTERVAL_SECONDS: '1' })
    assert.equal(slow.status, 0, slow.output)
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert.equal(calls.filter(args => args.at(-1).endsWith('/not-registered-path')).length, 3)
    assert.equal(calls.filter(args => args.some(arg => arg.startsWith('@'))).length, 1)
    assert.ok(!calls.flat().some(arg => arg.includes('fake-token')), 'トークンが curl の引数に出ています')

    // 質問には料金がかかるので、失敗が続いても 3 回までしか送りません。
    writeFileSync(log, '')
    const failed = run(files, 'setup.sh', ['--step', 'verify'], { FAKE_CURL_MODE: 'no-answer', RAG_VERIFY_WAIT_SECONDS: '5', RAG_VERIFY_INTERVAL_SECONDS: '1' })
    assert.equal(failed.status, 3)
    assert.match(failed.stdout, /API が回答する/)
    assert.equal(readFileSync(log, 'utf8').split('\n').filter(line => line.includes('"@')).length, 3)
  })

  await t.test('式が変わったルールだけを書き換える', () => {
    const state = cfState(files)
    state.rulesets.find(ruleset => ruleset.phase === 'http_request_firewall_custom').rules[0].expression = '(http.host eq "old.example.test")'
    writeFileSync(files.cfState, JSON.stringify(state))
    clearLog(files)
    const result = run(files, 'setup.sh', ['--yes', '--step', 'waf'])
    assert.equal(result.status, 0, result.output)
    assert.deepEqual(changingCommands(files).map(command => command.split(' ').slice(0, 3).join(' ')), ['rulesets rules update'])
    assert.match(cfState(files).rulesets.find(ruleset => ruleset.phase === 'http_request_firewall_custom').rules[0].expression, /api\.example\.test/)
  })

  await t.test('署名鍵を、add、promote、retire の順に入れ替える', () => {
    const before = publicKids(files)
    const deploys = name => cfState(files).workers[name].versions.length

    assert.equal(run(files, 'rotate-signing-key.sh', ['promote']).status, 1)

    const add = run(files, 'rotate-signing-key.sh', ['add'])
    assert.equal(add.status, 0, add.output)
    const afterAdd = publicKids(files)
    // 新しい公開鍵が、認可サーバーと API の両方に配られます。署名に使う鍵は、先頭のままです。
    assert.equal(afterAdd.length, 4)
    assert.deepEqual(afterAdd.slice(0, 2), before)
    assert.deepEqual([deploys('rag-auth'), deploys('rag-api'), deploys('rag-state')], [2, 2, 1])

    const promote = run(files, 'rotate-signing-key.sh', ['promote'])
    assert.equal(promote.status, 0, promote.output)
    assert.deepEqual(publicKids(files), [...afterAdd.slice(2), ...before])
    assert.deepEqual([deploys('rag-auth'), deploys('rag-api')], [3, 3])

    // 前の鍵で署名したトークンの期限が切れるまで、前の鍵を外せません。
    const early = run(files, 'rotate-signing-key.sh', ['retire'])
    assert.equal(early.status, 1)
    assert.match(early.stderr, /あと \d+ 分待ってから/)
    assert.equal(publicKids(files).length, 4)

    const retire = run(files, 'rotate-signing-key.sh', ['retire', '--force'])
    assert.equal(retire.status, 0, retire.output)
    assert.deepEqual(publicKids(files), afterAdd.slice(2))
    assert.deepEqual([deploys('rag-auth'), deploys('rag-api')], [4, 4])
    assert.equal(run(files, 'setup.sh', ['--step', 'verify']).status, 0)

    texts.rotation = [add, promote, early, retire].map(result => result.output).join('\n')
    assertNoSecrets(files, { 鍵の入れ替えの画面: texts.rotation, 'cf の引数': readFileSync(files.cfLog, 'utf8') })
    // 書き換える前の保管ファイルの控えも、所有者だけが読めます。
    const backups = readdirSync(files.stateDir).filter(name => name.startsWith('secrets.json.before-'))
    assert.equal(backups.length, 3)
    for (const name of backups) assert.equal(statSync(join(files.stateDir, name)).mode & 0o777, 0o600)
  })

  await t.test('クライアント証明書を発行し直すと、登録が新しい証明書に切り替わる', () => {
    const before = readFileSync(join(files.stateDir, 'admin-client.pem'), 'utf8')
    const result = run(files, 'setup.sh', ['--yes', '--step', 'mtls'], { RAG_RENEW_CLIENT_CERTIFICATE: '1' })
    assert.equal(result.status, 0, result.output)
    assert.notEqual(readFileSync(join(files.stateDir, 'admin-client.pem'), 'utf8'), before)
    assert.equal(cfState(files).certificates.length, 2)
    assert.match(result.stdout, /クライアント rag-admin（登録の内容を更新）/)
    assert.match(result.stdout, /ssl client-certificates delete cert-\w+ --zone example\.test/)
    assert.equal(readdirSync(files.stateDir).filter(name => /^admin-client\.(key|pem)\.\d{8}T\d{6}Z$/.test(name)).length, 2)
  })

  await t.test('control.sh は、確かめた指示だけを管理用の Queue に送る', () => {
    const queue = cfState(files).queues.find(candidate => candidate.queue_name === 'rag-control').queue_id
    const pushed = () => cfState(files).pushed

    const dryRun = run(files, 'control.sh', ['stop', '--scope', 'intake', '--reason', '調査のため', '--dry-run'])
    assert.equal(dryRun.status, 0, dryRun.output)
    assert.match(dryRun.stdout, /--dry-run なので実行しません: cf queues messages push/)
    assert.deepEqual(pushed(), [])

    // 端末でない実行では、--yes がなければ送りません。
    assert.equal(run(files, 'control.sh', ['resume', '--scope', 'intake']).status, 1)
    assert.deepEqual(pushed(), [])

    const stop = run(files, 'control.sh', ['stop', '--scope', 'model:@cf/openai/gpt-oss-20b', '--ledgers', 'A,B', '--reason', 'モデルの障害', '--yes'])
    assert.equal(stop.status, 0, stop.output)
    const resolve = run(files, 'control.sh', ['resolve-unknown', '--ledger', 'A', '--operation', 'op_123', '--amount-microusd', '1800', '--operator', 'alice', '--yes'])
    assert.equal(resolve.status, 0, resolve.output)
    assert.deepEqual(pushed(), [
      { queue, request: { body: { command: 'stop', ledgers: ['A', 'B'], scope: 'model:@cf/openai/gpt-oss-20b', reason: 'モデルの障害', operator: 'tester' }, content_type: 'json' } },
      { queue, request: { body: { command: 'resolve_unknown', ledger: 'A', operationId: 'op_123', amountMicroUsd: 1800, operator: 'alice' }, content_type: 'json' } },
    ])

    // 形の違う指示は、送る前に終了コード 2 で止めます。
    const invalid = [
      ['stop', '--scope', 'intake'],
      ['stop', '--scope', 'everything', '--reason', 'x'],
      ['resume', '--scope', 'intake', '--reason', 'x'],
      ['resend-audit', '--ledgers', 'A,Z'],
      ['resolve-unknown', '--ledger', 'A'],
      ['resolve-unknown', '--ledger', 'A', '--operation', 'op_1', '--amount-microusd', '1.5'],
      ['delete-everything'],
    ]
    for (const args of invalid) assert.equal(run(files, 'control.sh', [...args, '--yes']).status, 2, args.join(' '))
    assert.equal(run(files, 'control.sh', ['resume', '--scope', 'intake', '--yes'], { USER: '' }).status, 2)
    assert.equal(pushed().length, 2)
  })
})

/** 収集元のファイルを置いたフォルダーを作ります。 */
function sourcesOf(files) {
  const dir = join(files.dir, 'sources')
  mkdirSync(dir)
  writeFileSync(join(dir, 'README.md'), '# Sample\n\nInstall it.')
  writeFileSync(join(dir, 'index.ts'), Array.from({ length: 20 }, (_, index) => `export const value${index} = ${index}`).join('\n'))
  return dir
}

test('入力がそろっていない構築は、できる所まで進めて、残りを案内する', () => {
  const files = environment({
    state: { failures: ['billing spend-policies create', 'alerting policies create', 'ai run'] },
    settings: ["RAG_ZONE='example.test'", "RAG_FIRST_USER_ID='admin'", "RAG_SPEND_ALERT_EMAIL='billing@example.test'", "RAG_MTLS='off'"],
    data: false,
  })
  files.env.RAG_PRODUCTION_SOURCE_DIR = sourcesOf(files)
  const result = run(files, 'setup.sh', ['--yes'], API_KEYS)
  assert.equal(result.status, 3, result.output)
  // 資料のデータ、利用者のパスワード、利用額の通知が残ります。
  for (const id of ['vector-data', 'first-user', 'spend-alert', 'budget-alert']) assert.match(result.stdout, new RegExp(`（${id}）`))
  assert.match(result.stdout, /--step vectorize/)
  assert.match(result.stdout, /read -rs RAG_FIRST_USER_PASSWORD/)
  assert.match(result.stdout, /行いませんでした: アプリのクライアントの登録/)

  const state = cfState(files)
  // mTLS を使わない構成では、証明書と管理用のクライアントを作らず、ルールは 2 件になります。
  assert.equal(state.certificates.length, 0)
  assert.deepEqual(state.mtlsHostnames, [])
  assert.equal(state.rulesets.find(ruleset => ruleset.phase === 'http_request_firewall_custom').rules.length, 2)
  assert.equal(Object.keys(state.workers).length, 5)
  assert.deepEqual(state.vectorize.map(index => index.vectors), [0, 0, 0])
  assert.deepEqual(state.spendPolicies, [])
  assert.match(result.stdout, /質問を送れるクライアントが、定期試験のクライアントのほかにありません/)

  // 原因を直してパスワードを渡すと、残りが済みます。資料は、分割と埋め込みの計算から登録まで進みます。
  writeFileSync(files.cfState, JSON.stringify({ ...state, failures: [] }))
  const second = run(files, 'setup.sh', ['--yes'], { RAG_FIRST_USER_PASSWORD: PASSWORD })
  assert.equal(second.status, 0, second.output)
  // テストの分類にあたるファイルはないので、oss-tests には何も送りません。
  assert.deepEqual(cfState(files).vectorize.map(index => index.vectors), [1, 20, 0])
  assert.equal(cfState(files).spendPolicies.length, 2)
  assert.equal(cfState(files).alertPolicies.length, 1)
  assert.match(second.stdout, /完了: 利用者 admin（登録）/)

  // 資料を変えて RAG_REBUILD_VECTORS=1 を付けると、変わった分だけを計算して、登録し直します。
  writeFileSync(join(files.env.RAG_PRODUCTION_SOURCE_DIR, 'README.md'), '# Sample\n\nInstall it twice.')
  clearLog(files)
  const rebuilt = run(files, 'setup.sh', ['--yes', '--step', 'vectorize'], { RAG_REBUILD_VECTORS: '1' })
  assert.equal(rebuilt.status, 0, rebuilt.output)
  const runs = readLog(files).filter(entry => entry.argv[1] === 'run' && entry.argv[0] === 'ai')
  assert.deepEqual(runs.map(entry => JSON.parse(entry.argv.at(-1)).text), [['README.md\n# Sample\n\nInstall it twice.']])
  assert.deepEqual(changingCommands(files).map(command => command.split(' ').slice(0, 4).join(' ')), ['vectorize vectors upsert oss-docs'])
})

/** 前に登録した資料が 3 つのインデックスにある状態を作ります。oss-docs は、一覧が 2 回、削除が 11 回に分かれる件数にします。 */
function registered(files, extra = {}) {
  const config = { dimensions: 1024, metric: 'cosine' }
  const index = (name, count) => ({ name, config, vectors: count, ids: Array.from({ length: count }, (_, number) => `old-${number}`) })
  writeFileSync(files.cfState, JSON.stringify({ ...cfState(files), vectorize: [index('oss-docs', 1001), index('oss-source', 2), index('oss-tests', 1), index('other-docs', 1)], ...extra }))
}
/** 記録した cf のコマンドを、インデックスの名前までに縮めて返します。 */
const vectorCommands = files => changingCommands(files).map(command => command.replace(/ --(body|file) .*/, ''))
const indexCounts = files => cfState(files).vectorize.map(index => index.vectors)

test('RAG_RESET_VECTORS=1 を付けると、登録済みの資料をすべて削除してから、rag.config.ts の内容で登録し直す', () => {
  const files = environment({ state: { vectorDeletesAfter: 2 } })
  files.env.RAG_PRODUCTION_SOURCE_DIR = sourcesOf(files)
  files.env.RAG_CLEAR_INTERVAL_SECONDS = '0'
  registered(files)
  const reset = (args, env = {}) => run(files, 'setup.sh', [...args, '--step', 'vectorize'], { RAG_RESET_VECTORS: '1', ...env })

  // --dry-run では、対象のインデックスを表示し、何も変えません。
  const planned = reset(['--dry-run'])
  assert.equal(planned.status, 0, planned.output)
  for (const name of ['oss-docs', 'oss-source', 'oss-tests']) assert.match(planned.stdout, new RegExp(`予定: ベクトルの削除 ${name}\\n`))
  assert.doesNotMatch(planned.stdout, /other-docs/)
  assert.deepEqual(changingCommands(files), [])

  // 端末でない実行で --yes を付けないと、確かめられないので、何も変えずに止まります。
  const before = readFileSync(join(files.dataDir, 'docs.ndjson'), 'utf8')
  const unconfirmed = reset([])
  assert.equal(unconfirmed.status, 1, unconfirmed.output)
  assert.match(unconfirmed.stderr, /--yes を付けて実行してください/)
  assert.deepEqual(changingCommands(files), [])
  assert.equal(readFileSync(join(files.dataDir, 'docs.ndjson'), 'utf8'), before)

  const done = reset(['--yes'])
  assert.equal(done.status, 0, done.output)
  assert.match(done.stdout, /完了: ベクトルの削除 oss-docs（1001 件）/)
  // インデックスごとに、削除が反映されてから送信します。対象の資料がない oss-tests は、空になります。
  // 1 回に削除できるのは 100 件までなので、1001 件は 11 回に分けて削除します。
  assert.deepEqual(vectorCommands(files), [
    ...Array(11).fill('vectorize vectors bulk-delete --index-name oss-docs'),
    'vectorize vectors upsert oss-docs',
    'vectorize vectors bulk-delete --index-name oss-source',
    'vectorize vectors upsert oss-source',
    'vectorize vectors bulk-delete --index-name oss-tests',
  ])
  // rag.config.ts にないインデックスの資料は、残ります。
  assert.deepEqual(indexCounts(files), [1, 20, 0, 1])
  assert.ok(!cfState(files).vectorize.slice(0, 3).some(index => index.ids.some(id => id.startsWith('old-'))))

  // 指定を付けない実行では、削除も送信もしません。資料が同じでも、指定を付けると登録し直します。埋め込みは計算し直しません。
  clearLog(files)
  const plain = run(files, 'setup.sh', ['--yes', '--step', 'vectorize'])
  assert.equal(plain.status, 0, plain.output)
  assert.match(plain.stdout, /data\/ にある資料のデータを使います。.*RAG_RESET_VECTORS=1/)
  assert.deepEqual(changingCommands(files), [])
  assert.equal(reset(['--yes']).status, 0)
  assert.deepEqual(indexCounts(files), [1, 20, 0, 1])
  assert.ok(!readLog(files).some(entry => entry.argv[0] === 'ai'))
})

test('資料のデータを作れないときは、RAG_RESET_VECTORS=1 を付けても、登録済みの資料を削除しない', () => {
  const files = environment({ state: { failures: ['ai run'] }, data: false })
  files.env.RAG_PRODUCTION_SOURCE_DIR = sourcesOf(files)
  registered(files)
  const result = run(files, 'setup.sh', ['--yes', '--step', 'vectorize'], { RAG_RESET_VECTORS: '1' })
  assert.equal(result.status, 3, result.output)
  assert.match(result.stdout, /登録済みの資料は削除していません[\s\S]*RAG_RESET_VECTORS=1 .*--step vectorize/)
  assert.deepEqual(changingCommands(files), [])
  assert.deepEqual(indexCounts(files), [1001, 2, 1, 1])
})

test('資料の削除が途中で止まったら、次の実行で、残りの削除から登録まで続ける', () => {
  const files = environment({ state: { failures: ['vectorize vectors bulk-delete --index-name oss-source'] } })
  files.env.RAG_PRODUCTION_SOURCE_DIR = sourcesOf(files)
  files.env.RAG_CLEAR_INTERVAL_SECONDS = '0'
  registered(files)
  const failed = run(files, 'setup.sh', ['--yes', '--step', 'vectorize'], { RAG_RESET_VECTORS: '1' })
  assert.equal(failed.status, 1, failed.output)
  assert.match(failed.stderr, /bulk-delete --index-name oss-source --body '<2 件の ID>'[\s\S]*--from vectorize/)
  assert.deepEqual(indexCounts(files), [1, 2, 1, 1])

  // 削除が反映されないときは、待つ時間の上限で止まり、送信しません。
  writeFileSync(files.cfState, JSON.stringify({ ...cfState(files), failures: [], vectorDeletesAfter: 1000 }))
  clearLog(files)
  const slow = run(files, 'setup.sh', ['--yes', '--step', 'vectorize'], { RAG_CLEAR_WAIT_SECONDS: '0' })
  assert.equal(slow.status, 1, slow.output)
  assert.match(slow.stderr, /oss-source の資料の削除が、0 秒たっても反映されませんでした/)
  assert.deepEqual(vectorCommands(files), ['vectorize vectors bulk-delete --index-name oss-source'])

  // 指定を付けなくても、残りのインデックスの削除と登録を続けます。済んだ oss-docs は変えません。
  writeFileSync(files.cfState, JSON.stringify({ ...cfState(files), vectorDeletesAfter: 0 }))
  clearLog(files)
  const resumed = run(files, 'setup.sh', ['--yes', '--step', 'vectorize'])
  assert.equal(resumed.status, 0, resumed.output)
  assert.deepEqual(vectorCommands(files), [
    'vectorize vectors bulk-delete --index-name oss-source',
    'vectorize vectors upsert oss-source',
    'vectorize vectors bulk-delete --index-name oss-tests',
  ])
  assert.deepEqual(indexCounts(files), [1, 20, 0, 1])
  // 続きが済むと、次の実行では何も変えません。
  clearLog(files)
  assert.equal(run(files, 'setup.sh', ['--yes', '--step', 'vectorize']).status, 0)
  assert.deepEqual(vectorCommands(files), [])
})

test('端末では、登録済みの資料を削除してよいかを尋ね、n と答えると削除しない', { skip: !hasTerminal && '擬似端末を作る script コマンドがありません' }, async () => {
  const files = environment({ settings: ["RAG_ZONE='example.test'", "RAG_MTLS='off'"] })
  files.env.RAG_PRODUCTION_SOURCE_DIR = sourcesOf(files)
  files.env.RAG_CLEAR_INTERVAL_SECONDS = '0'
  registered(files)
  const answered = answer => runInTerminal(['bash', pathOf('setup.sh'), '--step', 'vectorize'], {
    cwd: root,
    env: { ...files.env, RAG_RESET_VECTORS: '1' },
    answers: [[/oss-docs[\s\S]*登録済みの資料を削除して、登録し直しますか.*: $/, answer]],
  })
  const declined = await answered('n')
  assert.deepEqual(declined.unanswered, [], declined.output)
  assert.match(declined.output, /行いませんでした: 登録済みの資料の削除/)
  assert.ok(!vectorCommands(files).some(command => command.includes('bulk-delete')), declined.output)
  const accepted = await answered('y')
  assert.equal(accepted.status, 0, accepted.output)
  assert.deepEqual(indexCounts(files), [1, 20, 0, 1])
})

test('収集元のディレクトリにファイルがなければ、指定のしかたを案内し、埋め込みを計算しない', () => {
  const files = environment({ data: false })
  files.env.RAG_PRODUCTION_SOURCE_DIR = join(files.dir, 'sources')
  const missing = run(files, 'setup.sh', ['--yes', '--step', 'vectorize'])
  assert.equal(missing.status, 3, missing.output)
  assert.match(missing.stdout, /収集元のディレクトリにファイルがありません: .*sources\n[\s\S]*rag\.config\.ts の root/)
  assert.ok(!existsSync(files.env.RAG_PRODUCTION_SOURCE_DIR))
  assert.ok(!readLog(files).some(entry => entry.argv[0] === 'ai'))
  sourcesOf(files)
  const ready = run(files, 'setup.sh', ['--yes', '--step', 'vectorize'])
  assert.equal(ready.status, 0, ready.output)
  assert.deepEqual(cfState(files).vectorize.map(index => index.vectors), [1, 20, 0])
})

test('API キーは、受け付けられたものだけを保管する。端末でない実行で渡さないと、渡し方を案内して終了コード 2 で止まる', () => {
  const files = environment()
  // secrets の手順は、Turnstile のシークレットも必要とします。
  const step = (args, keys) => run(files, 'setup.sh', args, { RAG_SECRET_TURNSTILE_SECRET: 'turnstile-test-secret', ...keys })
  const stored = name => JSON.parse(readFileSync(join(files.stateDir, 'secrets.json'), 'utf8'))[name]

  const missing = step(['--yes', '--step', 'secrets'], {})
  assert.equal(missing.status, 2, missing.output)
  assert.match(missing.stderr, /使える API キーがありません: TYPESAFE_API_KEY[\s\S]*console\.typesafe\.ai\/keys[\s\S]*read -rs RAG_SECRET_TYPESAFE_API_KEY[\s\S]*--from secrets/)

  const rejected = step(['--yes', '--step', 'secrets'], { ...API_KEYS, RAG_SECRET_ANTHROPIC_API_KEY: 'rejected-anthropic-key' })
  assert.equal(rejected.status, 2, rejected.output)
  assert.match(rejected.stderr, /ANTHROPIC_API_KEY は受け付けられませんでした（応答の状態コードは 401）[\s\S]*platform\.claude\.com\/keys\/api-keys/)
  assert.equal(stored('TYPESAFE_API_KEY'), API_KEYS.RAG_SECRET_TYPESAFE_API_KEY)
  assert.equal(stored('ANTHROPIC_API_KEY'), undefined)
  assert.ok(!rejected.output.includes('rejected-anthropic-key'))

  // --dry-run では、API を呼ばず、キーも尋ねません。
  writeFileSync(files.env.FAKE_CURL_LOG, '')
  const planned = step(['--dry-run', '--step', 'secrets'], {})
  assert.equal(planned.status, 0, planned.output)
  assert.match(planned.stdout, /予定: シークレット ANTHROPIC_API_KEY/)
  assert.equal(readFileSync(files.env.FAKE_CURL_LOG, 'utf8'), '')

  // API に接続できないときは、確かめられなかったことを知らせて保管します。
  const offline = step(['--yes', '--step', 'secrets'], { ...API_KEYS, FAKE_CURL_MODE: 'down' })
  assert.equal(offline.status, 0, offline.output)
  assert.match(offline.stdout, /ANTHROPIC_API_KEY が使えるかどうかを、確かめられませんでした/)
  assert.equal(stored('ANTHROPIC_API_KEY'), API_KEYS.RAG_SECRET_ANTHROPIC_API_KEY)
  assertNoSecrets(files, { 画面: [missing, rejected, planned, offline].map(result => result.output).join('\n'), 'curl の引数': readFileSync(files.env.FAKE_CURL_LOG, 'utf8') })
})

test('R2 が有効でないと、申し込みのしかたを案内して止まる', () => {
  const files = environment({ state: { r2Enabled: false } })
  const result = run(files, 'setup.sh', ['--yes', '--step', 'r2'])
  assert.equal(result.status, 3)
  assert.match(result.output, /手作業が必要です: R2 を使えるようにする/)
  assert.match(result.output, /--from r2/)
})

test('通知メールの送信元と宛先を、Email Service に登録する', () => {
  const mail = (from, state = {}) => environment({ state, settings: ["RAG_ZONE='example.test'", "RAG_ALERT_EMAIL_TO='oncall@example.org'", `RAG_ALERT_EMAIL_FROM='${from}'`] })
  const step = (files, ...args) => run(files, 'setup.sh', ['--yes', '--step', 'alert-email', ...args])
  const domainsOf = files => cfState(files).sendingDomains.map(domain => [domain.name, domain.enabled, domain.dnsErrors])

  // ドメインを登録し、送信に使う DNS レコードを足します。
  const files = mail('monitor@mail.example.test')
  const result = step(files)
  assert.equal(result.status, 0, result.output)
  assert.deepEqual(domainsOf(files), [['mail.example.test', true, []]])
  assert.deepEqual(cfState(files).emailAddresses, [{ email: 'oncall@example.org', verified: null }])

  // もう一度実行しても、何も変えません。利用者が DMARC のレコードを消していても、足し直しません。
  for (const dnsErrors of [[], ['dmarc.missing']]) {
    const state = cfState(files)
    writeFileSync(files.cfState, JSON.stringify({ ...state, sendingDomains: state.sendingDomains.map(domain => ({ ...domain, dnsErrors })) }))
    clearLog(files)
    assert.equal(step(files).status, 0)
    assert.deepEqual(changingCommands(files), [])
  }

  // DNS レコードを足せなかったときは、操作を案内します。次の実行では、足りないレコードだけを足します。
  const interrupted = mail('monitor@example.test', { failOnce: ['email-sending subdomains dns fix'] })
  const failed = step(interrupted)
  assert.equal(failed.status, 3, failed.output)
  assert.match(failed.output, /手作業が必要です: 監視の通知メールの送信元を登録する/)
  clearLog(interrupted)
  const resumed = step(interrupted)
  assert.equal(resumed.status, 0, resumed.output)
  assert.deepEqual(domainsOf(interrupted), [['example.test', true, []]])
  assert.deepEqual(changingCommands(interrupted).map(command => command.split(' ').slice(0, 4).join(' ')), ['email-sending subdomains dns fix'])

  // 登録できなかったときも、操作を案内します。ダッシュボードで済ませたと伝えると、同じコマンドをくり返しません。
  const rejected = mail('monitor@example.test', { failures: ['email-sending subdomains create'] })
  const manual = step(rejected)
  assert.equal(manual.status, 3)
  assert.match(manual.output, /email-service\/sending/)
  clearLog(rejected)
  assert.equal(step(rejected, '--done', 'alert-email').status, 0)
  assert.deepEqual(changingCommands(rejected), [])
})

test('端末では、設定がない状態から 1 回の実行で、質問に答えながら構築を終える', { skip: !hasTerminal && 'util-linux の script がありません' }, async () => {
  const files = environment({
    settings: null,
    data: false,
    state: { signedIn: false, zones: [], zoneActivatesAfter: 3, r2Enabled: false, failOnce: ['queues create'], failures: ['ai-gateway gateways update'] },
  })
  files.env.RAG_PRODUCTION_SOURCE_DIR = join(files.dir, 'sources')
  files.env.RAG_POLL_SECONDS = '1'
  const edit = change => writeFileSync(files.cfState, JSON.stringify({ ...cfState(files), ...change }))
  const { status, output, unanswered } = await runInTerminal(['bash', pathOf('setup.sh')], {
    cwd: root,
    env: files.env,
    answers: [
      [/本番で使うドメイン.*: $/, 'https://example.test/'],
      [/ドメインの名前だけ[\s\S]*本番で使うドメイン.*: $/, 'example.test'],
      [/クライアント証明書を使う接続を用意しますか.*: $/, ''],
      [/サインインの方法の番号.*: $/, '2'],
      [/API トークン（入力した文字は表示されません）: $/, 'bad-token'],
      [/確かめられませんでした[\s\S]*サインインの方法の番号.*: $/, '1'],
      // ゾーンは、ネームサーバーを切り替えたあと、何も入力しなくても、有効になると先へ進みます。
      [/Cloudflare に追加しますか.*: $/, ''],
      // 失敗したコマンドは、原因を直してからもう一度試せます。
      [/queues create[\s\S]*もう一度試します.*: $/, ''],
      [/R2 を使えるようにする[\s\S]*あとで行うときは s と入力して Enter）: $/, () => edit({ r2Enabled: true })],
      // 収集元のディレクトリは、利用者が rag.config.ts で指定します。
      [/収集元のディレクトリにファイルがありません[\s\S]*保存したら Enter キーを押してください.*: $/, () => { sourcesOf(files); return '' }],
      // 受け付けられない API キーは保管せず、もう一度尋ねます。
      [/console\.typesafe\.ai\/keys[\s\S]*TYPESAFE_API_KEY.*: $/, 'rejected-typesafe-key'],
      [/TYPESAFE_API_KEY は受け付けられませんでした[\s\S]*TYPESAFE_API_KEY（.*: $/, API_KEYS.RAG_SECRET_TYPESAFE_API_KEY],
      [/platform\.claude\.com\/keys\/api-keys[\s\S]*ANTHROPIC_API_KEY（.*: $/, ` ${API_KEYS.RAG_SECRET_ANTHROPIC_API_KEY} `],
      [/Webhook の URL.*: $/, 'https://hooks.example.test/secret-path'],
      [/通知を受け取るメールアドレス.*: $/, 'oncall@example.org'],
      [/送信元のアドレス.*: $/, ''],
      [/アプリのリダイレクト URI.*: $/, 'https://app.example.test/callback'],
      [/からの呼び出しを許可しますか.*: $/, 'y'],
      [/利用者の ID.*: $/, ''],
      [/パスワード: $/, PASSWORD],
      [/もう一度）: $/, PASSWORD],
    ],
  })
  assert.equal(status, 0, output)
  assert.deepEqual(unanswered, [])
  assert.match(output, /ada\.ns\.example/)
  assert.match(output, /構築は済みました。残っている作業はありません。/)

  const state = cfState(files)
  assert.equal(Object.keys(state.workers).length, 5)
  assert.deepEqual(state.vectorize.map(index => index.vectors), [1, 20, 0])
  assert.deepEqual(state.sendingDomains.map(domain => domain.name), ['example.test'])
  assert.equal(state.queues.length, 3)
  assert.equal(state.alertPolicies[0].mechanisms.email[0].id, 'oncall@example.org')
  const saved = readFileSync(files.envFile, 'utf8')
  for (const line of ["RAG_ZONE='example.test'", "RAG_MTLS='on'", "CLOUDFLARE_ACCOUNT_ID='account-1'", "RAG_CORS_ORIGINS='https://app.example.test'", "RAG_FIRST_USER_ID='admin'", "RAG_ALERT_EMAIL_FROM='rag-monitor@example.test'"]) assert.ok(saved.includes(line), line)
  assertNoSecrets(files, { 画面: output, 'cf の引数': readFileSync(files.cfLog, 'utf8'), 'curl の引数': readFileSync(files.env.FAKE_CURL_LOG, 'utf8'), 'production.env': saved })
  for (const value of ['bad-token', 'rejected-typesafe-key']) assert.ok(!output.includes(value) && !saved.includes(value), value)
  const secrets = JSON.parse(readFileSync(join(files.stateDir, 'secrets.json'), 'utf8'))
  assert.deepEqual([secrets.TYPESAFE_API_KEY, secrets.ANTHROPIC_API_KEY], Object.values(API_KEYS))

  // もう一度実行しても、何も変わりません。
  clearLog(files)
  const again = run(files, 'setup.sh', ['--yes'])
  assert.equal(again.status, 0, again.output)
  assert.deepEqual(changingCommands(files), [])
})

test('端末では、済んだことをスクリプトから確かめられない手作業を、利用者の答えで済んだと記録する', { skip: !hasTerminal && 'util-linux の script がありません' }, async () => {
  const files = environment({
    settings: ["RAG_ZONE='example.test'", "RAG_MTLS='on'", "RAG_SPEND_ALERT_EMAIL='billing@example.test'"],
    state: { failures: ['alerting policies create'] },
  })
  const { status, output, unanswered } = await runInTerminal(['bash', pathOf('setup.sh'), '--step', 'spend'], {
    cwd: root,
    env: files.env,
    answers: [
      [/alerting policies create[\s\S]*あとで行うときは s と入力して Enter）: $/, ''],
      [/操作が済んでいるなら y.*: $/, 'y'],
    ],
  })
  assert.equal(status, 0, output)
  assert.deepEqual(unanswered, [])
  // 記録が残るので、次の実行では案内されません。
  const again = run(files, 'setup.sh', ['--yes', '--step', 'spend'])
  assert.equal(again.status, 0, again.output)
  assert.ok(!again.output.includes('手作業が必要です'), again.output)
})

test('メールの送信元、Budget alert、証明書を使うアプリを、スクリプトだけで用意する', () => {
  const settings = [
    "RAG_ZONE='example.test'",
    "RAG_APP_REDIRECT_URIS='https://bff.example.test/callback'",
    "RAG_APP_SENDER='mtls'",
    "RAG_ALERT_EMAIL_TO='ops@example.test'",
    "RAG_ALERT_EMAIL_FROM='alert@example.test'",
    "RAG_SPEND_ALERT_EMAIL='billing@example.test'",
    "RAG_BUDGET_ALERT_USD='120'",
  ]
  const files = environment({ settings })
  const result = run(files, 'setup.sh', ['--yes'], API_KEYS)
  assert.equal(result.status, 0, result.output)
  assert.doesNotMatch(result.stdout, /手作業が必要です/)

  const state = cfState(files)
  // 送信元のドメインを登録し、送信に使う DNS レコードを足します。
  assert.deepEqual(state.sendingDomains.map(domain => [domain.name, domain.enabled, domain.dnsErrors]), [['example.test', true, []]])
  assert.deepEqual(state.alertPolicies.map(policy => [policy.alert_type, policy.filters.total_spend_dollars, policy.mechanisms.email]), [
    ['billing_budget_alert', ['120'], [{ id: 'billing@example.test' }]],
  ])

  // アプリは、認可コードフローのクライアントとして、クライアント証明書と一緒に登録されます。
  assert.equal(state.certificates.length, 2)
  for (const name of ['app-client.key', 'app-client.pem']) assert.equal(statSync(join(files.stateDir, name)).mode & 0o777, 0o600, name)
  const database = state.d1.find(candidate => candidate.name === 'rag-auth')
  const db = new DatabaseSync(join(files.dir, `d1-${database.uuid}.sqlite`))
  assert.deepEqual(db.prepare('SELECT client_id, client_auth_type FROM client_auths ORDER BY client_id').all().map(row => `${row.client_id}:${row.client_auth_type}`), [
    'rag-admin:self_signed_tls_client_auth',
    'rag-app:self_signed_tls_client_auth',
    'rag-monitor:client_secret_basic',
  ])
  assert.deepEqual(db.prepare("SELECT value FROM client_redirect_uris WHERE client_id = 'rag-app'").all().map(row => row.value), ['https://bff.example.test/callback'])
  db.close()
  // 証明書を求める認可サーバーのルールは、PAR と UserInfo も通します。
  const rules = state.rulesets.find(ruleset => ruleset.phase === 'http_request_firewall_custom').rules
  assert.match(rules.find(rule => rule.ref === 'rag_auth_mtls_paths').expression, /"\/token" "\/revoke" "\/par" "\/userinfo"/)

  // もう一度実行しても、何も作り直しません。
  clearLog(files)
  const again = run(files, 'setup.sh', ['--yes'])
  assert.equal(again.status, 0, again.output)
  assert.deepEqual(changingCommands(files), [])

  // 金額を変えると、同じ通知を書き換えます。
  writeFileSync(files.envFile, readFileSync(files.envFile, 'utf8').replace("RAG_BUDGET_ALERT_USD='120'", "RAG_BUDGET_ALERT_USD='200'"))
  const changed = run(files, 'setup.sh', ['--yes', '--step', 'spend'])
  assert.equal(changed.status, 0, changed.output)
  assert.deepEqual(cfState(files).alertPolicies.map(policy => policy.filters.total_spend_dollars), [['200']])
  assert.ok(commandsOf(files).some(command => command.startsWith('alerting policies update ')))
})

test('証明書を使う接続を用意しない構成では、アプリに証明書を使わせる設定を受け付けない', () => {
  const files = environment({ settings: ["RAG_ZONE='example.test'", "RAG_MTLS='off'", "RAG_APP_SENDER='mtls'"] })
  const result = run(files, 'setup.sh', ['--dry-run'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /RAG_APP_SENDER が mtls ですが/)
  const unknown = run(environment({ settings: ["RAG_ZONE='example.test'", "RAG_APP_SENDER='cookie'"] }), 'setup.sh', ['--dry-run'])
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /RAG_APP_SENDER の値を使えません/)
})
