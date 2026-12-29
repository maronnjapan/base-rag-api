#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// テスト用の、偽の cf コマンドです。Cloudflare には接続しません。
//
// 構築スクリプトが呼ぶコマンドだけを受け付け、状態を FAKE_CF_STATE のファイル（JSON）に持ちます。
// 受け取った引数は、1 回の呼び出しごとに FAKE_CF_LOG のファイルへ 1 行の JSON で書き足します。
// テストは、この記録を読んで、呼ばれたコマンドと、引数にシークレットが出ていないことを確かめます。
//
// 出力の形は、本物の cf（1.4.0）に合わせています。一覧は配列、1 件の結果はオブジェクトで出力します。
// `cf build` だけは、本物の cf（FAKE_CF_REAL）に渡します。ビルドは手元で完結し、Cloudflare に何も送らないためです。
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const argv = process.argv.slice(2)
const stateFile = process.env.FAKE_CF_STATE
if (!stateFile) fail('FAKE_CF_STATE がありません。')
const stateDir = dirname(stateFile)

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

const DEFAULT_STATE = {
  signedIn: true,
  accounts: [{ id: 'account-1', name: 'テスト用のアカウント' }],
  zones: [],
  d1: [],
  queues: [],
  buckets: {},
  vectorize: [],
  gateways: [],
  widgets: [],
  rulesets: [],
  workers: {},
  certificates: [],
  mtlsHostnames: [],
  spendPolicies: [],
  alertPolicies: [],
  emailAddresses: [],
  sendingDomains: [],
  r2Enabled: true,
  // ゾーンの状態を、何回調べたら active にするかです。ネームサーバーの切り替えが反映されるまでの時間の代わりです。
  zoneActivatesAfter: null,
  pushed: [],
  // 削除したベクトルが、一覧を何回取得したあとに消えるかです。削除があとから反映される動きの代わりです。
  vectorDeletesAfter: 0,
  // コマンドの先頭（例: "billing spend-policies create"）を書くと、そのコマンドが失敗します。
  failures: [],
}

const state = { ...DEFAULT_STATE, ...(existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}) }
const save = () => writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`)

if (process.env.FAKE_CF_LOG) appendFileSync(process.env.FAKE_CF_LOG, `${JSON.stringify({ argv, cwd: process.cwd() })}\n`)

/** 引数を、位置で指定したものと、名前で指定したものに分けます。 */
function parse(args) {
  const positional = []
  const flags = {}
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg.startsWith('--')) {
      positional.push(arg)
    } else if (BOOLEAN_FLAGS.has(arg)) {
      flags[arg.slice(2)] = true
    } else {
      flags[arg.slice(2)] = args[index + 1]
      index += 1
    }
  }
  return { positional, flags }
}
const BOOLEAN_FLAGS = new Set(['--json', '--force', '--prebuilt', '--dry-run'])

const out = value => {
  if (value !== undefined && value !== null) console.log(JSON.stringify(value, null, 2))
}
const bodyOf = flags => JSON.parse(flags.body ?? '{}')
const id = prefix => `${prefix}-${randomUUID().slice(0, 8)}`

const command = argv.join(' ')
// 書いたコマンドが 1 回だけ失敗します。原因を直してからやり直したときの動きを確かめるために使います。
const once = (state.failOnce ?? []).findIndex(failure => command.startsWith(failure))
if (once >= 0) {
  const [failure] = state.failOnce.splice(once, 1)
  save()
  fail(`偽の cf: ${failure} は 1 回だけ失敗する設定です。`)
}
for (const failure of state.failures) {
  if (command.startsWith(failure)) fail(`偽の cf: ${failure} は失敗する設定です。`)
}

if (argv[0] === '--version') {
  console.log('1.4.0')
  process.exit(0)
}

if (argv[0] === 'build') {
  const real = process.env.FAKE_CF_REAL
  if (!real) fail('FAKE_CF_REAL がありません。')
  const result = spawnSync(real, argv, { stdio: 'inherit' })
  process.exit(result.status ?? 1)
}

if (argv[0] === 'auth' && argv[1] === 'whoami') {
  const signedIn = state.signedIn || process.env.CLOUDFLARE_API_TOKEN === 'good-token'
  out(signedIn ? { authenticated: true, tokenValid: true, accounts: state.accounts } : { authenticated: false })
  process.exit(signedIn ? 0 : 1)
}
if (argv[0] === 'auth' && argv[1] === 'login') {
  state.signedIn = true
  save()
  process.exit(0)
}
if (!state.signedIn && process.env.CLOUDFLARE_API_TOKEN !== 'good-token') fail('Not authenticated. Run `cf auth login`.')

const { positional, flags } = parse(argv)
const path = positional.join(' ')

/** ゾーンの指定（ID かドメイン）から、ゾーンを探します。 */
function zoneOf() {
  const zone = state.zones.find(candidate => candidate.id === flags.zone || candidate.name === flags.zone)
  if (!zone) fail(`zone not found: ${flags.zone}`)
  return zone
}

/** 偽の D1 を、本物の SQLite のファイルで持ちます。構築スクリプトの SQL を、実際のテーブルで確かめるためです。 */
function databaseOf(databaseId) {
  const found = state.d1.find(database => database.uuid === databaseId)
  if (!found) fail(`database not found: ${databaseId}`)
  return { found, db: new DatabaseSync(join(stateDir, `d1-${databaseId}.sqlite`)) }
}

/** テスト用の認証局で、CSR に署名します。本物の証明書でないと、構築スクリプトが公開鍵を読めないためです。 */
function signCertificate(csr, days) {
  const caKey = join(stateDir, 'fake-ca.key')
  const caCert = join(stateDir, 'fake-ca.pem')
  if (!existsSync(caKey)) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert, '-days', '3650', '-subj', '/CN=fake-ca'], { stdio: 'ignore' })
  }
  const csrFile = join(stateDir, `csr-${randomUUID()}.pem`)
  writeFileSync(csrFile, csr)
  return execFileSync('openssl', ['x509', '-req', '-in', csrFile, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-days', String(days)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

const workerNameOf = dir => `${process.env.RAG_STACK_PREFIX || 'rag'}-${basename(dir)}`

switch (true) {
  case path === 'accounts list':
    out(state.accounts)
    break

  case path === 'zones list':
    if (state.zoneActivatesAfter !== null) {
      if (state.zoneActivatesAfter === 0) for (const zone of state.zones) zone.status = 'active'
      else if (state.zones.length > 0) state.zoneActivatesAfter -= 1
      save()
    }
    out(state.zones.filter(zone => !flags.name || zone.name === flags.name))
    break
  case path === 'zones create': {
    const zone = { id: id('zone'), name: flags.name, status: 'pending', name_servers: ['ada.ns.example', 'bob.ns.example'], plan: { name: 'Free Website' }, account: { id: flags['account-id'] } }
    state.zones.push(zone)
    save()
    out(zone)
    break
  }

  case path === 'zones activation-check activate':
    zoneOf()
    out({ id: flags.zone })
    break

  case path.startsWith('ai run '): {
    const { text } = bodyOf(flags)
    out({ shape: [text.length, 1024], data: text.map(() => Array.from({ length: 1024 }, () => 0.25)) })
    break
  }

  case path === 'd1 list':
    out(state.d1.filter(database => !flags.name || database.name === flags.name).map(({ uuid, name }) => ({ uuid, name })))
    break
  case path === 'd1 create': {
    if (state.d1.some(database => database.name === flags.name)) fail(`A database with the name ${flags.name} already exists.`)
    const database = { uuid: randomUUID(), name: flags.name, applied: [] }
    state.d1.push(database)
    save()
    out({ uuid: database.uuid, name: database.name })
    break
  }
  case path.startsWith('d1 migrations list '): {
    const { found } = databaseOf(positional[3])
    out(readdirSync(flags.dir).filter(name => name.endsWith('.sql')).sort().filter(name => !found.applied.includes(name)).map(name => ({ name })))
    break
  }
  case path.startsWith('d1 migrations apply '): {
    const { found, db } = databaseOf(positional[3])
    for (const name of readdirSync(flags.dir).filter(file => file.endsWith('.sql')).sort()) {
      if (found.applied.includes(name)) continue
      db.exec(readFileSync(join(flags.dir, name), 'utf8'))
      found.applied.push(name)
    }
    save()
    out(found.applied.map(name => ({ name, status: 'applied' })))
    break
  }
  case path.startsWith('d1 query '): {
    const { db } = databaseOf(positional[2])
    // スクリプトは --body で、運用の資料の例は --sql で SQL を渡します。
    const { sql, params = [] } = flags.sql === undefined ? bodyOf(flags) : { sql: String(flags.sql) }
    // D1 の REST API と同じく、パラメーターは文字列だけを受け付けます。
    if (!params.every(param => typeof param === 'string')) fail('params must be strings')
    const statement = db.prepare(sql)
    if (/^\s*(select|with)\b/i.test(sql)) {
      out([{ results: statement.all(...params).map(row => ({ ...row })), success: true, meta: { changes: 0 } }])
    } else {
      const result = statement.run(...params)
      out([{ results: [], success: true, meta: { changes: Number(result.changes) } }])
    }
    break
  }

  case path === 'queues list':
    out(state.queues.filter(queue => !flags.name || queue.queue_name === flags.name))
    break
  case path === 'queues create': {
    if (state.queues.some(queue => queue.queue_name === flags['queue-name'])) fail(`Queue name ${flags['queue-name']} is already taken.`)
    const queue = { queue_id: id('queue'), queue_name: flags['queue-name'] }
    state.queues.push(queue)
    save()
    out(queue)
    break
  }
  case path.startsWith('queues messages push '): {
    if (!state.queues.some(queue => queue.queue_id === positional[3])) fail(`queue not found: ${positional[3]}`)
    state.pushed.push({ queue: positional[3], request: bodyOf(flags) })
    save()
    break
  }

  case path === 'r2 buckets list':
    if (!state.r2Enabled) fail('Please enable R2 through the Cloudflare Dashboard.')
    out({ buckets: Object.keys(state.buckets).filter(name => name.includes(flags['name-contains'] ?? '')).map(name => ({ name })) })
    break
  case path === 'r2 buckets create':
    if (state.buckets[flags.name]) fail(`The bucket ${flags.name} already exists.`)
    state.buckets[flags.name] = { locks: [], lifecycle: [] }
    save()
    out({ name: flags.name })
    break
  case /^r2 buckets (locks|lifecycle) get /.test(path): {
    const bucket = state.buckets[positional[4]]
    if (!bucket) fail(`bucket not found: ${positional[4]}`)
    out({ rules: bucket[positional[2]] })
    break
  }
  case /^r2 buckets (locks|lifecycle) replace /.test(path): {
    const bucket = state.buckets[positional[4]]
    if (!bucket) fail(`bucket not found: ${positional[4]}`)
    bucket[positional[2]] = bodyOf(flags).rules
    save()
    break
  }

  case path === 'vectorize list':
    out(state.vectorize.map(({ name, config }) => ({ name, config })))
    break
  case path === 'vectorize create': {
    if (state.vectorize.some(index => index.name === flags.name)) fail(`index ${flags.name} already exists`)
    const index = { name: flags.name, config: { dimensions: Number(flags['index-config-dimensions']), metric: flags['index-config-metric'] }, vectors: 0, ids: [] }
    state.vectorize.push(index)
    save()
    out({ name: index.name, config: index.config })
    break
  }
  case path.startsWith('vectorize vectors upsert '): {
    const index = state.vectorize.find(candidate => candidate.name === positional[3])
    if (!index) fail(`index not found: ${positional[3]}`)
    // 同じ ID のベクトルは置き換えます。vectors は、登録されているベクトルの数です。
    index.ids = [...new Set([...(index.ids ?? []), ...readFileSync(flags.file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).id)])]
    index.vectors = index.ids.length
    save()
    out({ mutationId: id('mutation') })
    break
  }
  case path === 'vectorize vectors list': {
    const index = state.vectorize.find(candidate => candidate.name === flags['index-name'])
    if (!index) fail(`index not found: ${flags['index-name']}`)
    const size = Number(flags['result-count'] ?? 100)
    if (!(size >= 1 && size <= 1000)) fail('count must be between 1 and 1000')
    // カーソルを付けないと、その時点の一覧が作られます。カーソルを付けると、続きが同じ一覧から返ります。
    if (flags.cursor === undefined) {
      if (index.deleting?.length > 0 && index.deletesAfter > 0) {
        index.deletesAfter -= 1
      } else if (index.deleting?.length > 0) {
        const deleted = new Set(index.deleting)
        index.ids = index.ids.filter(value => !deleted.has(value))
        index.vectors = index.ids.length
        index.deleting = []
      }
      index.snapshot = index.ids ?? []
    }
    const start = Number(flags.cursor ?? 0), end = start + size
    const vectors = index.snapshot.slice(start, end).map(value => ({ id: value }))
    const isTruncated = end < index.snapshot.length
    save()
    out({ count: vectors.length, totalCount: index.snapshot.length, isTruncated, nextCursor: isTruncated ? String(end) : null, vectors })
    break
  }
  case path === 'vectorize vectors bulk-delete': {
    const index = state.vectorize.find(candidate => candidate.name === flags['index-name'])
    if (!index) fail(`index not found: ${flags['index-name']}`)
    const { ids } = bodyOf(flags)
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every(value => typeof value === 'string')) fail('ids must be a list of strings')
    // 1 回に削除できる ID は 100 件までです。一覧で 1 回に取得できる件数（1000 件）より少ない数です。
    if (ids.length > 100) fail(`too many ids: ${ids.length} (max 100)`)
    index.deleting = [...(index.deleting ?? []), ...ids]
    index.deletesAfter = state.vectorDeletesAfter
    save()
    out({ mutationId: id('mutation') })
    break
  }

  case path === 'ai-gateway gateways list':
    out(state.gateways.filter(gateway => !flags.search || gateway.id.includes(flags.search)))
    break
  case path === 'ai-gateway gateways create': {
    const gateway = bodyOf(flags)
    for (const field of ['id', 'cache_invalidate_on_update', 'cache_ttl', 'collect_logs', 'rate_limiting_interval', 'rate_limiting_limit']) {
      if (gateway[field] === undefined) fail(`ai-gateway: ${field} is required`)
    }
    state.gateways.push(gateway)
    save()
    out(gateway)
    break
  }
  case path.startsWith('ai-gateway gateways update '): {
    const index = state.gateways.findIndex(gateway => gateway.id === positional[3])
    if (index < 0) fail(`gateway not found: ${positional[3]}`)
    state.gateways[index] = { ...state.gateways[index], ...bodyOf(flags) }
    save()
    out(state.gateways[index])
    break
  }

  case path === 'turnstile widgets list':
    out(state.widgets.map(({ secret: _secret, ...widget }) => widget))
    break
  case path.startsWith('turnstile widgets get '): {
    const widget = state.widgets.find(candidate => candidate.sitekey === positional[3])
    if (!widget) fail(`widget not found: ${positional[3]}`)
    out(widget)
    break
  }
  case path === 'turnstile widgets create': {
    const widget = { sitekey: `0x4${id('site')}`, secret: `0x4${randomUUID()}`, ...bodyOf(flags) }
    state.widgets.push(widget)
    save()
    out(widget)
    break
  }
  case path.startsWith('turnstile widgets update '): {
    const widget = state.widgets.find(candidate => candidate.sitekey === positional[3])
    if (!widget) fail(`widget not found: ${positional[3]}`)
    Object.assign(widget, bodyOf(flags))
    save()
    out(widget)
    break
  }

  case path === 'email-routing addresses list':
    out(state.emailAddresses)
    break
  case path === 'email-routing addresses create':
    state.emailAddresses.push({ email: flags.email, verified: null })
    save()
    out(state.emailAddresses.at(-1))
    break

  // 項目の名前は、API の資料の応答（name、tag、enabled など）に合わせています。
  // dnsErrors は、送信に使う DNS レコードの問題です。登録した直後は、必要なレコードがどれもない状態にします。
  case path === 'email-sending subdomains list':
    zoneOf()
    out(state.sendingDomains)
    break
  case path === 'email-sending subdomains create': {
    const zone = zoneOf()
    const name = flags.name
    if (name !== zone.name && !String(name).endsWith(`.${zone.name}`)) fail(`sending subdomain must belong to the zone: ${name}`)
    let domain = state.sendingDomains.find(candidate => candidate.name === name)
    if (domain) {
      domain.enabled = true
    } else {
      domain = { tag: id('sending'), name, enabled: true, dkim_selector: 'cf-bounce', return_path_domain: `cf-bounce.${name}`, dnsErrors: ['mx.missing', 'spf.missing', 'dkim.missing', 'dmarc.missing'] }
      state.sendingDomains.push(domain)
    }
    save()
    out(domain)
    break
  }
  case path.startsWith('email-sending subdomains dns '): {
    zoneOf()
    const domain = state.sendingDomains.find(candidate => candidate.tag === positional[4])
    if (!domain) fail(`sending subdomain not found: ${positional[4]}`)
    if (positional[3] === 'fix') domain.dnsErrors = []
    else if (positional[3] !== 'status') fail(`偽の cf が知らないコマンドです: cf ${command}`, 64)
    save()
    const status = { 0: 'ready', 4: 'unconfigured' }[domain.dnsErrors.length] ?? 'misconfigured'
    out({ errors: domain.dnsErrors.map(code => ({ code })), records: [], status })
    break
  }

  case path.startsWith('rulesets entrypoint get '): {
    const zone = zoneOf()
    const ruleset = state.rulesets.find(candidate => candidate.zone === zone.id && candidate.phase === positional[3])
    if (!ruleset) fail(`could not find entrypoint ruleset in the ${positional[3]} phase`)
    out(ruleset)
    break
  }
  case path === 'rulesets list': {
    const zone = zoneOf()
    out(state.rulesets.filter(ruleset => ruleset.zone === zone.id).map(({ rules: _rules, ...ruleset }) => ruleset))
    break
  }
  case path === 'rulesets create': {
    const zone = zoneOf()
    const body = bodyOf(flags)
    if (body.kind !== 'zone' || !body.phase || !body.name) fail('rulesets: kind, phase and name are required')
    if (state.rulesets.some(ruleset => ruleset.zone === zone.id && ruleset.phase === body.phase)) fail('a ruleset for this phase already exists')
    const ruleset = { id: id('ruleset'), zone: zone.id, name: body.name, kind: body.kind, phase: body.phase, rules: (body.rules ?? []).map(rule => ({ id: id('rule'), enabled: true, ...rule })) }
    state.rulesets.push(ruleset)
    save()
    out(ruleset)
    break
  }
  case path.startsWith('rulesets rules create '): {
    const ruleset = state.rulesets.find(candidate => candidate.id === positional[3] && candidate.zone === zoneOf().id)
    if (!ruleset) fail(`ruleset not found: ${positional[3]}`)
    ruleset.rules.push({ id: id('rule'), enabled: true, ...bodyOf(flags) })
    save()
    out(ruleset)
    break
  }
  case path.startsWith('rulesets rules update '): {
    const ruleset = state.rulesets.find(candidate => candidate.id === flags['ruleset-id'] && candidate.zone === zoneOf().id)
    const index = ruleset?.rules.findIndex(rule => rule.id === positional[3]) ?? -1
    if (index < 0) fail(`rule not found: ${positional[3]}`)
    ruleset.rules[index] = { id: positional[3], enabled: true, ...bodyOf(flags) }
    save()
    out(ruleset)
    break
  }

  case path === 'deploy': {
    if (!flags.prebuilt) fail('偽の cf は、deploy --prebuilt だけを受け付けます。')
    const name = workerNameOf(process.cwd())
    const worker = (state.workers[name] ??= { versions: [], secrets: [] })
    let secretsDigest = ''
    if (flags['secrets-file']) {
      // シークレットの値は、状態に残しません。名前と、値のハッシュだけを残します。
      const secrets = JSON.parse(readFileSync(flags['secrets-file'], 'utf8'))
      worker.secrets = Object.keys(secrets).sort()
      secretsDigest = createHash('sha256').update(JSON.stringify(secrets)).digest('hex')
    }
    worker.versions.unshift({ id: id('version'), message: flags.message ?? '', secretsDigest })
    save()
    console.log(`Deployed ${name}`)
    break
  }
  case path === 'workers versions list': {
    const worker = state.workers[flags.worker]
    if (!worker) fail(`This Worker does not exist on your account: ${flags.worker}`)
    out(worker.versions.slice(0, Number(flags['per-page'] ?? 25)).map(version => ({ id: version.id })))
    break
  }
  case path === 'workers secrets list': {
    const worker = state.workers[flags.worker]
    if (!worker) fail(`This Worker does not exist on your account: ${flags.worker}`)
    out(worker.secrets.map(name => ({ name, type: 'secret_text' })))
    break
  }

  case path === 'ssl client-certificates create': {
    zoneOf()
    const body = bodyOf(flags)
    if (typeof body.csr !== 'string' || !Number.isInteger(body.validity_days)) fail('client-certificates: csr and validity_days are required')
    const certificate = { id: id('cert'), status: 'active', certificate: signCertificate(body.csr, body.validity_days), expires_on: new Date(Date.now() + body.validity_days * 86400000).toISOString() }
    state.certificates.push(certificate)
    save()
    out(certificate)
    break
  }
  case path.startsWith('ssl client-certificates get '): {
    zoneOf()
    const certificate = state.certificates.find(candidate => candidate.id === positional[3])
    if (!certificate) fail(`certificate not found: ${positional[3]}`)
    out(certificate)
    break
  }
  case path === 'ssl certificate-authorities hostname-associations get':
    zoneOf()
    out({ hostnames: state.mtlsHostnames })
    break
  case path === 'ssl certificate-authorities hostname-associations update':
    zoneOf()
    state.mtlsHostnames = bodyOf(flags).hostnames
    save()
    out({ hostnames: state.mtlsHostnames })
    break

  case path === 'billing spend-policies list':
    out(state.spendPolicies)
    break
  case path === 'billing spend-policies create': {
    const policy = {
      id: id('policy'),
      version: 1,
      name: flags.name,
      product_id: flags['product-id'],
      enabled: flags.enabled === 'true',
      threshold_cents: Number(flags['threshold-cents']),
      action: flags.action,
      notification_email: flags['notification-email'],
    }
    state.spendPolicies.push(policy)
    save()
    out(policy)
    break
  }
  case path.startsWith('billing spend-policies update '): {
    const policy = state.spendPolicies.find(candidate => candidate.id === positional[3])
    if (!policy) fail(`policy not found: ${positional[3]}`)
    if (String(policy.version) !== String(flags['if-match'])) fail('precondition failed: version mismatch')
    Object.assign(policy, {
      version: policy.version + 1,
      name: flags.name,
      product_id: flags['product-id'],
      enabled: flags.enabled === 'true',
      threshold_cents: Number(flags['threshold-cents']),
      action: flags.action,
      notification_email: flags['notification-email'],
    })
    save()
    out(policy)
    break
  }

  case path === 'alerting policies list':
    out(state.alertPolicies)
    break
  case path === 'alerting policies create':
  case path.startsWith('alerting policies update '): {
    const body = bodyOf(flags)
    if (typeof body.name !== 'string' || typeof body.enabled !== 'boolean' || typeof body.alert_type !== 'string') fail('name, alert_type and enabled are required')
    const dollars = body.filters?.total_spend_dollars
    // billing_budget_alert は、金額を 0 より大きい数の文字列で、ちょうど 1 つ受け取ります。
    if (body.alert_type === 'billing_budget_alert' && !(Array.isArray(dollars) && dollars.length === 1 && typeof dollars[0] === 'string' && Number(dollars[0]) > 0)) {
      fail('filters.total_spend_dollars must hold exactly one value greater than zero')
    }
    if (path === 'alerting policies create') {
      const policy = { id: id('alert'), ...body }
      state.alertPolicies.push(policy)
      save()
      out({ id: policy.id })
      break
    }
    const policy = state.alertPolicies.find(candidate => candidate.id === positional[3])
    if (!policy) fail(`policy not found: ${positional[3]}`)
    Object.assign(policy, body)
    save()
    out({ id: policy.id })
    break
  }

  default:
    fail(`偽の cf が知らないコマンドです: cf ${command}`, 64)
}
