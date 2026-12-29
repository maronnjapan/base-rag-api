// 構築スクリプトの部品（helpers/）のテストです。Cloudflare には接続しません。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { controlRequestOf } from '../helpers/control-message.mjs'
import { clientRegistrationsOf, fingerprintOf, register, toRestStatement } from '../helpers/register.mjs'
import { FREE_CUSTOM_RULE_LIMIT, customRules, emergencyRule, planRules, rateLimitRules } from '../helpers/rules.mjs'
import { parseSettings, withSetting } from '../helpers/settings.mjs'
import { generateSigningJwks, publicJwksOf } from '../helpers/signing-keys.mjs'
import { RETIRE_WAIT_MS, RotationError, addKeys, describeKeys, markDeployed, promoteKeys, retireKeys } from '../helpers/signing-rotation.mjs'

const helpers = fileURLToPath(new URL('../helpers/', import.meta.url))
const root = fileURLToPath(new URL('../../../', import.meta.url))
const workDir = () => mkdtempSync(join(tmpdir(), 'rag-production-test-'))

const STACK = {
  prefix: 'rag',
  mtls: true,
  authHost: 'auth.example.test',
  authMtlsHost: 'auth-mtls.example.test',
  apiHost: 'rag-api.example.test',
  apiMtlsHost: 'rag-api-mtls.example.test',
}

test('設定ファイル: 値を書いて読むと、同じ値に戻る', () => {
  const values = ["it's", 'a $HOME value', 'https://a.example.test/cb,https://b.example.test/cb', '{"keys":[{"kid":"k1"}]}']
  for (const value of values) {
    const text = withSetting('', 'RAG_ZONE', value)
    assert.equal(parseSettings(text).settings.get('RAG_ZONE'), value)
  }
})

test('設定ファイル: 同じ名前を書き換えると、行が増えない', () => {
  const first = withSetting('', 'RAG_ZONE', 'a.example.test')
  const second = withSetting(first, 'RAG_ZONE', 'b.example.test')
  assert.equal(second.match(/^RAG_ZONE=/gm).length, 1)
  assert.equal(parseSettings(second).settings.get('RAG_ZONE'), 'b.example.test')
})

test('設定ファイル: シークレットとパスワードは、書いてあっても読み込まない', () => {
  const { settings, ignored } = parseSettings("RAG_ZONE='example.test'\nRAG_SECRET_PSEUDONYM_KEY='x'\nRAG_FIRST_USER_PASSWORD='y'\nPATH='/tmp'\n")
  assert.deepEqual([...settings.keys()], ['RAG_ZONE'])
  assert.deepEqual(ignored, ['RAG_SECRET_PSEUDONYM_KEY', 'RAG_FIRST_USER_PASSWORD', 'PATH'])
})

test('設定ファイル: 値に改行を入れられない', () => {
  assert.throws(() => withSetting('', 'RAG_ZONE', 'a\nb'))
})

test('WAF のルール: mTLS を使う構成では 4 件、使わない構成では 2 件になる', () => {
  const withMtls = customRules(STACK)
  const withoutMtls = customRules({ ...STACK, mtls: false, authMtlsHost: '', apiMtlsHost: '' })
  assert.equal(withMtls.length, 4)
  assert.equal(withoutMtls.length, 2)
  // 緊急停止のルールを 1 件足せるように、上限より 1 件少なくします。
  assert.ok(withMtls.length < FREE_CUSTOM_RULE_LIMIT)
  assert.ok(withMtls.every(rule => rule.action === 'block' && rule.enabled === true && rule.description.startsWith('rag: ')))
  assert.ok(withoutMtls.every(rule => !rule.expression.includes('mtls')))
  // 失効した証明書も拒否します。
  assert.match(withMtls.at(-1).expression, /cert_verified or cf\.tls_client_auth\.cert_revoked/)
  assert.equal(new Set(withMtls.map(rule => rule.ref)).size, 4)
})

test('WAF のルール: 証明書を求める認可サーバーは、クライアントが直接呼ぶエンドポイントだけを通す', () => {
  const rule = customRules(STACK).find(candidate => candidate.ref.endsWith('auth_mtls_paths'))
  // 認可コードフローのクライアントも証明書を使えるように、PAR と UserInfo を通します。
  assert.match(rule.expression, /http\.request\.method eq "POST" and http\.request\.uri\.path in \{"\/token" "\/revoke" "\/par" "\/userinfo"\}/)
  assert.match(rule.expression, /http\.request\.method eq "GET" and http\.request\.uri\.path eq "\/userinfo"/)
  // ブラウザーが開くエンドポイントは、証明書を求めないホストだけで受け付けます。
  for (const path of ['/authorize', '/login', '/consent']) assert.ok(!rule.expression.includes(`"${path}"`))
})

test('登録: アプリは、DPoP の鍵かクライアント証明書のどちらかにトークンを結び付ける', () => {
  const dir = workDir()
  const key = join(dir, 'app.key')
  const certificateFile = join(dir, 'app.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', certificateFile, '-days', '1', '-subj', '/CN=rag-app'], { stdio: 'ignore' })
  const app = { clientId: 'rag-app', clientName: 'rag のアプリ', redirectUris: ['https://app.example.com/callback'] }

  const [withKey] = clientRegistrationsOf({ app }, () => 'secret')
  assert.deepEqual([withKey.clientType, withKey.tokenEndpointAuthMethods, withKey.dpopBoundAccessTokens, withKey.tlsClientCertificateBoundAccessTokens], ['public', ['none'], true, undefined])

  // 証明書を渡すと、認可コードフローのまま、証明書で認証して証明書に結び付けるクライアントになります。
  const [withCertificate] = clientRegistrationsOf({ app: { ...app, certificateFile } }, () => 'secret')
  assert.deepEqual(withCertificate.grantTypes, ['authorization_code', 'refresh_token'])
  assert.deepEqual([withCertificate.clientType, withCertificate.tokenEndpointAuthMethods, withCertificate.dpopBoundAccessTokens, withCertificate.tlsClientCertificateBoundAccessTokens], ['confidential', ['self_signed_tls_client_auth'], false, true])
  assert.equal(withCertificate.keys.self_signed_tls_client_auth.keys[0].x5c.length, 1)
  assert.notEqual(fingerprintOf(withKey), fingerprintOf(withCertificate))
})

test('WAF のルール: レート制限は、10 秒に 50 回を超えたら 10 秒拒否する', () => {
  const [rule] = rateLimitRules(STACK)
  assert.deepEqual(rule.ratelimit, { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 50, mitigation_timeout: 10 })
  // Free プランの式で使える項目は、パスだけです。
  assert.ok(!rule.expression.includes('http.host'))
  // この構成が応答するすべてのパスを数えます。認可サーバーのパスは、カスタムルールが通すパスと同じです。
  const authPaths = customRules(STACK).find(candidate => candidate.ref.endsWith('auth_paths')).expression.match(/not http\.request\.uri\.path in \{([^}]+)\}/)[1]
  assert.equal(rule.expression, `(http.request.uri.path in {${authPaths} "/rag"})`)
  assert.equal(authPaths.split(' ').length, 10)
  assert.match(emergencyRule(STACK).expression, /api\.example\.test.*auth\.example\.test/)
})

test('WAF のルール: ルールセットがなければ、すべて作る', () => {
  const plan = planRules(customRules(STACK), null)
  assert.equal(plan.rulesetId, '')
  assert.equal(plan.create.length, 4)
  assert.equal(plan.total, 4)
})

test('WAF のルール: 同じルールは作り直さず、ほかのルールには触れない', () => {
  const desired = customRules(STACK)
  const existing = {
    id: 'ruleset-1',
    rules: [
      { id: 'other', description: 'ほかの人のルール', expression: '(ip.src eq 192.0.2.1)', action: 'block', enabled: true },
      ...desired.map((rule, index) => ({ ...rule, id: `rule-${index}`, version: '1', last_updated: '2026-01-01T00:00:00Z' })),
    ],
  }
  const plan = planRules(desired, existing)
  assert.deepEqual({ create: plan.create.length, update: plan.update.length, unchanged: plan.unchanged.length, others: plan.others, total: plan.total }, { create: 0, update: 0, unchanged: 4, others: 1, total: 5 })
})

test('WAF のルール: 式が変わったルールだけを書き換える', () => {
  const desired = customRules(STACK)
  const existing = { id: 'ruleset-1', rules: desired.map((rule, index) => ({ ...rule, id: `rule-${index}` })) }
  existing.rules[1].expression = '(http.host eq "old.example.test")'
  const plan = planRules(desired, existing)
  assert.equal(plan.create.length, 0)
  assert.deepEqual(plan.update.map(change => change.id), ['rule-1'])
  assert.equal(plan.update[0].rule.expression, desired[1].expression)
})

test('WAF のルール: ref が保存されていなくても、説明が同じルールを同じものとして扱う', () => {
  const desired = customRules(STACK)
  const existing = { id: 'ruleset-1', rules: desired.map(({ ref: _ref, ...rule }, index) => ({ ...rule, id: `rule-${index}`, ref: `generated-${index}` })) }
  const plan = planRules(desired, existing)
  assert.equal(plan.create.length, 0)
  assert.equal(plan.unchanged.length, 4)
})

test('署名鍵: ES256 と RS256 の鍵を作り、公開鍵には秘密の成分を入れない', async () => {
  const jwks = await generateSigningJwks()
  assert.deepEqual(jwks.keys.map(key => key.alg), ['ES256', 'RS256'])
  assert.ok(jwks.keys.every(key => typeof key.d === 'string' && typeof key.kid === 'string'))
  const published = publicJwksOf(jwks)
  assert.deepEqual(published.keys.map(key => key.kid), jwks.keys.map(key => key.kid))
  for (const key of published.keys) {
    for (const secretPart of ['d', 'p', 'q', 'dp', 'dq', 'qi']) assert.equal(key[secretPart], undefined)
  }
})

test('署名鍵の入れ替え: add、promote、retire の順に進む', async () => {
  const before = await generateSigningJwks()
  const generated = await generateSigningJwks()
  const oldKids = before.keys.map(key => key.kid)
  const newKids = generated.keys.map(key => key.kid)

  // add: 新しい鍵を末尾に足す。署名に使う鍵は変わらない。
  const added = addKeys(before, null, generated)
  assert.deepEqual(added.jwks.keys.map(key => key.kid), [...oldKids, ...newKids])
  assert.deepEqual(describeKeys(added.jwks).filter(key => key.role === 'signing').map(key => key.kid), oldKids)
  assert.throws(() => addKeys(added.jwks, added.rotation, generated), RotationError)

  // promote: add のデプロイが済むまでは進めない。
  assert.throws(() => promoteKeys(added.jwks, added.rotation), RotationError)
  const addedAndDeployed = markDeployed(added.rotation, 1000)
  const promoted = promoteKeys(added.jwks, addedAndDeployed)
  assert.deepEqual(promoted.jwks.keys.map(key => key.kid), [...newKids, ...oldKids])
  assert.deepEqual(describeKeys(promoted.jwks).filter(key => key.role === 'signing').map(key => key.kid), newKids)
  // 段階が変わったら、デプロイの記録は引き継がない。
  assert.equal(promoted.rotation.deployedAt, undefined)

  // retire: promote のデプロイから、決めた時間がたつまでは進めない。
  assert.throws(() => retireKeys(promoted.jwks, promoted.rotation), RotationError)
  const promotedAndDeployed = markDeployed(promoted.rotation, 1000)
  assert.throws(() => retireKeys(promoted.jwks, promotedAndDeployed, { now: 1000 + RETIRE_WAIT_MS - 1 }), RotationError)
  const retired = retireKeys(promoted.jwks, promotedAndDeployed, { now: 1000 + RETIRE_WAIT_MS })
  assert.deepEqual(retired.jwks.keys.map(key => key.kid), newKids)
  assert.equal(retired.rotation, null)
  // --force は、待ち時間の確認を省く。
  assert.deepEqual(retireKeys(promoted.jwks, promoted.rotation, { force: true }).jwks.keys.map(key => key.kid), newKids)
})

test('署名鍵の入れ替え: 順を飛ばせない', async () => {
  const jwks = await generateSigningJwks()
  assert.throws(() => promoteKeys(jwks, null), RotationError)
  assert.throws(() => retireKeys(jwks, null), RotationError)
  assert.throws(() => retireKeys(jwks, { phase: 'added', newKids: [], oldKids: [] }, { force: true }), RotationError)
})

test('運用の指示: state Worker が受け付ける形のメッセージを作る', async () => {
  const request = await controlRequestOf(root, { command: 'stop', ledgers: ['A', 'B'], scope: 'model:@cf/openai/gpt-oss-20b', reason: '障害', operator: 'alice' })
  assert.deepEqual(request, { body: { command: 'stop', ledgers: ['A', 'B'], scope: 'model:@cf/openai/gpt-oss-20b', reason: '障害', operator: 'alice' }, content_type: 'json' })
  const resolve = await controlRequestOf(root, { command: 'resolve_unknown', ledger: 'C', operationId: 'op_1', operator: 'alice' })
  assert.deepEqual(resolve.body, { command: 'resolve_unknown', ledger: 'C', operationId: 'op_1', operator: 'alice' })
})

test('運用の指示: 形の違うメッセージを送らない', async () => {
  const invalid = [
    { command: 'stop', ledgers: 'all', scope: 'intake', operator: 'alice' },
    { command: 'stop', ledgers: ['E'], scope: 'intake', reason: 'x', operator: 'alice' },
    { command: 'resume', ledgers: 'all', scope: 'everything', operator: 'alice' },
    { command: 'resolve_unknown', ledger: 'A', operationId: 'op_1', amountMicroUsd: -1, operator: 'alice' },
    { command: 'resend_audit', ledgers: 'all', operator: '' },
    { command: 'delete_everything', operator: 'alice' },
    { command: 'resume', ledgers: 'all', scope: 'intake', operator: 'alice', extra: true },
  ]
  for (const candidate of invalid) await assert.rejects(controlRequestOf(root, candidate), JSON.stringify(candidate))
})

test('登録: null は SQL の NULL に書き換え、ほかの値は文字列で渡す', () => {
  const statement = toRestStatement({ sql: "INSERT INTO t (a, b, c, d) VALUES (?, ?, '?', ?)", params: ['x', null, 42] })
  assert.deepEqual(statement, { sql: "INSERT INTO t (a, b, c, d) VALUES (?, NULL, '?', ?)", params: ['x', '42'] })
  assert.throws(() => toRestStatement({ sql: 'SELECT ?', params: [] }))
})

test('登録: 内容が同じクライアントは書き込まず、登録済みの利用者のパスワードは変えない', async () => {
  const rows = { clients: new Set(), users: new Set() }
  const calls = []
  const db = {
    async all({ sql, params }) {
      const table = sql.includes('FROM clients') ? rows.clients : rows.users
      return table.has(params[0]) ? [{ id: params[0] }] : []
    },
  }
  const registerClient = async (_db, client) => { calls.push(`client:${client.clientId}`); rows.clients.add(client.clientId) }
  const registerUser = async (_db, user) => { calls.push(`user:${user.sub}`); rows.users.add(user.sub) }
  const client = { clientId: 'rag-monitor', clientSecret: 'secret-1', scope: 'rag:query' }
  const user = { sub: 'admin', email: '', email_verified: false, password: 'a long password', reset: false }

  const first = await register({ db, clients: [client], user, registerClient, registerUser })
  assert.deepEqual([first.clients[0].action, first.user.action], ['created', 'created'])
  const known = { 'rag-monitor': first.clients[0].fingerprint }

  const second = await register({ db, clients: [client], user, known, registerClient, registerUser })
  assert.deepEqual([second.clients[0].action, second.user.action], ['unchanged', 'kept'])

  const changed = await register({ db, clients: [{ ...client, clientSecret: 'secret-2' }], user: { ...user, reset: true }, known, registerClient, registerUser })
  assert.deepEqual([changed.clients[0].action, changed.user.action], ['updated', 'updated'])
  assert.deepEqual(calls, ['client:rag-monitor', 'user:admin', 'client:rag-monitor', 'user:admin'])

  // 記録するハッシュから、シークレットを読み取れない。
  assert.ok(!fingerprintOf(client).includes('secret-1'))
  assert.notEqual(fingerprintOf(client), fingerprintOf({ ...client, clientSecret: 'secret-2' }))

  const planned = await register({ db: undefined, clients: [client], user, dryRun: true, registerClient, registerUser })
  assert.deepEqual([planned.clients[0].action, planned.user.action], ['planned', 'planned'])
})

test('構成: 依存パッケージを入れる前でも求められ、動かない rag.config.ts は、直し方を表示して止まる', () => {
  // stack-info.mjs が読むファイルだけを一時フォルダーに写します。node_modules がない場所なので、npm のパッケージを読み込むと失敗します。
  const dir = workDir()
  const sources = ['rag.config.ts', 'scripts/production/helpers', 'workers/api/scripts', 'workers/api/src', 'workers/shared']
  for (const path of sources) cpSync(join(root, path), join(dir, path), { recursive: true, filter: source => !source.includes('node_modules') })
  const original = readFileSync(join(dir, 'rag.config.ts'), 'utf8')
  const infoOf = change => {
    writeFileSync(join(dir, 'rag.config.ts'), change(original))
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('RAG_')))
    return spawnSync('node', ['--disable-warning=ExperimentalWarning', join(dir, 'scripts/production/helpers/stack-info.mjs')], { env: { ...env, RAG_ZONE: 'example.test' }, encoding: 'utf8' })
  }

  const info = JSON.parse(infoOf(text => text).stdout)
  assert.equal(info.apiHost, 'rag-api.example.test')
  assert.equal(info.queryScope, 'rag:query rag:docs rag:source rag:tests')
  assert.equal(info.claudeModel, 'claude-sonnet-4-6')
  assert.equal(JSON.parse(infoOf(text => text.replace("mode: 'auto'", "mode: 'cloudflare'")).stdout).claudeModel, '')

  const mistakes = [
    [text => text.replace("mode: 'auto'", "mode: 'openai'"), /llm\.mode の値を使えません: openai/],
    [text => text.replace('claude-sonnet-4-6', 'claude-unknown'), /llm\.claude に書いたモデルの単価が分かりません: claude-unknown/],
    [text => text.replace('    tests:', "    wiki: '社内の Wiki を確認する必要があるか？',\n    tests:"), /スコープがありません: wiki\n使える種類: docs、source、tests\n.*README\.md/],
    [text => text.replace(/ {2}indexes: \{[\s\S]*?\n {2}\},/, '  indexes: {},'), /indexes に、資料の種類がありません/],
    [text => text.replace("name: 'oss',", "name: 'oss' oops,"), /rag\.config\.ts を読めませんでした。\n.*rag\.config\.ts:\d+/],
  ]
  for (const [change, message] of mistakes) {
    assert.notEqual(change(original), original, String(message))
    const result = infoOf(change)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, message)
    assert.equal(result.stdout, '')
  }
})

test('R2 のルール: 同じルールがあれば書き換えず、ほかのルールを残す', () => {
  const run = (kind, current) => JSON.parse(execFileSync('node', [join(helpers, 'bucket-rules.mjs'), kind, 'rag-audit-rule', '86400'], { input: current, encoding: 'utf8' }))
  const first = run('lock', '')
  assert.equal(first.changed, true)
  const other = { id: 'other-rule', enabled: true, prefix: 'tmp/', condition: { type: 'Age', maxAgeSeconds: 60 } }
  const merged = run('lock', JSON.stringify({ rules: [other] }))
  assert.deepEqual(merged.body.rules.map(rule => rule.id), ['other-rule', 'rag-audit-rule'])
  assert.equal(run('lock', JSON.stringify(merged.body)).changed, false)
  assert.equal(run('lifecycle', '').changed, true)
})

test('保管ファイル: シークレットを作り、値を出力せず、所有者だけが読めるファイルに書く', () => {
  const dir = workDir()
  const file = join(dir, 'secrets.json')
  const store = (...args) => spawnSync('node', [join(helpers, 'store.mjs'), ...args], { encoding: 'utf8' })
  const created = store('secret-ensure', file, 'PSEUDONYM_KEY', 'random')
  assert.equal(created.status, 0, created.stderr)
  const value = JSON.parse(readFileSync(file, 'utf8')).PSEUDONYM_KEY
  assert.ok(value.length >= 32)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.ok(!created.stdout.includes(value))
  // もう一度実行しても、作り直さない。
  store('secret-ensure', file, 'PSEUDONYM_KEY', 'random')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).PSEUDONYM_KEY, value)
  assert.equal(store('secret-has', file, 'PSEUDONYM_KEY').status, 0)
  assert.notEqual(store('secret-has', file, 'MISSING').status, 0)
  const digest = store('secret-digest', file, 'PSEUDONYM_KEY')
  assert.ok(!digest.stdout.includes(value))
})
