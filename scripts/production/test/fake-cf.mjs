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
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
  // デプロイした Worker に付くものです。カスタムドメインを付けると、DNS レコードと証明書も作られます。
  domains: [],
  dnsRecords: [],
  certificatePacks: [],
  consumers: [],
  bucketJobs: [],
  // R2 のバケットを空にするジョブの状態を、何回調べたら終わるかです。0 のときは、依頼した時点で終わっています。
  bucketJobPolls: 1,
  r2Enabled: true,
  // ゾーンの状態を、何回調べたら active にするかです。ネームサーバーの切り替えが反映されるまでの時間の代わりです。
  zoneActivatesAfter: null,
  pushed: [],
  // 削除したベクトルが、一覧を何回取得したあとに消えるかです。削除があとから反映される動きの代わりです。
  vectorDeletesAfter: 0,
  // ベクトルの一覧を、1 回に何件まで返すかです。
  vectorPageSize: 1000,
  // 入っているベクトルがこの件数を超えるインデックスは、消せずに失敗します。null のときは、何件でも消せます。
  indexDeleteLimit: null,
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
/** 一覧の 1 ページ分を返します。 */
const pageOf = (rows, flags, perPage) => {
  const size = Number(flags['per-page'] ?? perPage)
  const start = (Number(flags.page ?? 1) - 1) * size
  return rows.slice(start, start + size)
}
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
if (argv[0] === 'auth' && (argv[1] === 'login' || argv[1] === 'logout')) {
  state.signedIn = argv[1] === 'login'
  save()
  process.exit(0)
}
if (!state.signedIn && process.env.CLOUDFLARE_API_TOKEN !== 'good-token') fail('Not authenticated. Run `cf auth login`.')

const { positional, flags } = parse(argv)
const path = positional.join(' ')

// 本物の cf は、消すコマンドを実行する前に確認を求めます。端末から実行していないときは、--force がないと止まります。
if (/ delete( |$)/.test(path) && !flags.force) fail(`Refusing to run a destructive command without --force: cf ${command}`)

/** 一覧から、条件に合う 1 件を取り除きます。なければ失敗します。 */
function removeFrom(rows, isWanted, label) {
  const index = rows.findIndex(isWanted)
  if (index < 0) fail(`${label} not found`)
  const [removed] = rows.splice(index, 1)
  save()
  return removed
}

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

/**
 * デプロイした Worker に、ビルドの出力に書かれたカスタムドメイン、キューの受け手、ほかの Worker への参照を付けます。
 * カスタムドメインを付けると、本物と同じく、DNS レコードと証明書も作ります。
 */
function attachWorker(name, worker) {
  const file = join(process.cwd(), '.cloudflare/output/v1/workers/default/worker.config.json')
  if (!existsSync(file)) return
  const config = JSON.parse(readFileSync(file, 'utf8'))
  worker.uses = [...new Set(Object.values(config.env ?? {}).map(binding => binding.worker).filter(used => used && used !== name))]
  for (const trigger of (config.triggers ?? []).filter(candidate => candidate.type === 'queue')) {
    const queue = state.queues.find(candidate => candidate.queue_name === trigger.name)
    if (!queue) fail(`Queue "${trigger.name}" does not exist.`)
    if (state.consumers.some(consumer => consumer.queue_id === queue.queue_id)) continue
    state.consumers.push({ consumer_id: id('consumer'), queue_id: queue.queue_id, queue_name: trigger.name, script: name, type: 'worker' })
  }
  for (const hostname of config.domains ?? []) {
    const zone = state.zones.find(candidate => hostname === candidate.name || hostname.endsWith(`.${candidate.name}`))
    if (!zone) fail(`No zone found for ${hostname}`)
    if (state.domains.some(domain => domain.hostname === hostname)) continue
    const certificate = randomUUID()
    state.domains.push({ id: id('domain'), hostname, service: name, zone_id: zone.id, zone_name: zone.name, certificate_id: certificate })
    state.dnsRecords.push({ id: id('dns'), zone: zone.id, type: 'AAAA', name: hostname, content: '100::', proxied: true })
    state.certificatePacks.push({ id: randomUUID(), zone: zone.id, type: 'advanced', hosts: [hostname], status: 'active', primary_certificate: certificate, certificates: [{ id: certificate, hosts: [hostname], status: 'active' }] })
  }
}

function indexOf(name) {
  return state.vectorize.find(candidate => candidate.name === name) ?? fail(`index not found: ${name}`)
}

/** 削除を頼まれたベクトルを、インデックスからなくします。 */
function settleVectors(index) {
  if (!index.deleting) return
  const deleted = new Set(index.deleting)
  index.ids = (index.ids ?? []).filter(value => !deleted.has(value))
  index.vectors = index.ids.length
  delete index.deleting
  delete index.deletesAfter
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

  case path === 'zones delete': {
    const zone = zoneOf()
    state.zones = state.zones.filter(candidate => candidate !== zone)
    state.dnsRecords = state.dnsRecords.filter(record => record.zone !== zone.id)
    state.certificatePacks = state.certificatePacks.filter(pack => pack.zone !== zone.id)
    save()
    out({ id: zone.id })
    break
  }

  case path === 'dns records list': {
    const zone = zoneOf()
    const records = state.dnsRecords.filter(record => {
      if (record.zone !== zone.id) return false
      if (flags.name !== undefined && record.name !== flags.name) return false
      return flags['name-endswith'] === undefined || record.name.endsWith(flags['name-endswith'])
    })
    out(pageOf(records, flags, 100).map(({ zone: _zone, ...record }) => record))
    break
  }
  case path.startsWith('dns records delete '): {
    const zone = zoneOf()
    removeFrom(state.dnsRecords, record => record.zone === zone.id && record.id === positional[3], `dns record ${positional[3]}`)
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
  case path.startsWith('d1 delete '): {
    const database = removeFrom(state.d1, candidate => candidate.uuid === positional[2], `database ${positional[2]}`)
    rmSync(join(stateDir, `d1-${database.uuid}.sqlite`), { force: true })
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
      db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)')
      db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name)
      found.applied.push(name)
    }
    save()
    out(found.applied.map(name => ({ name, status: 'applied' })))
    break
  }
  case path.startsWith('d1 query '): {
    const { found, db } = databaseOf(positional[2])
    // スクリプトは --body で、運用の資料の例は --sql で SQL を渡します。
    const { sql, params = [] } = flags.sql === undefined ? bodyOf(flags) : { sql: String(flags.sql) }
    // D1 の REST API と同じく、パラメーターは文字列だけを受け付けます。
    if (!params.every(param => typeof param === 'string')) fail('params must be strings')
    // D1 は、セミコロンでつないだ複数の文を、続けて実行します。
    if (params.length === 0 && /;\s*\S/.test(sql)) {
      db.exec(sql)
      // 適用したマイグレーションの記録は、データベースの中のテーブルにあります。そのテーブルを消すと、記録もなくなります。
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'd1_migrations'").get()) {
        found.applied = []
        save()
      }
      out([{ results: [], success: true, meta: { changes: 0 } }])
      break
    }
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
  case path.startsWith('queues delete '): {
    // 使っている Worker があっても、キューは消せます。
    const queue = removeFrom(state.queues, candidate => candidate.queue_id === positional[2], `queue ${positional[2]}`)
    state.consumers = state.consumers.filter(consumer => consumer.queue_id !== queue.queue_id)
    save()
    break
  }
  case path === 'queues consumers list':
    if (!state.queues.some(queue => queue.queue_id === flags['queue-id'])) fail(`queue not found: ${flags['queue-id']}`)
    out(state.consumers.filter(consumer => consumer.queue_id === flags['queue-id']))
    break
  case path.startsWith('queues consumers delete '):
    removeFrom(state.consumers, consumer => consumer.consumer_id === positional[3] && consumer.queue_id === flags['queue-id'], `consumer ${positional[3]}`)
    break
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

  case path.startsWith('r2 buckets locks delete '): {
    const bucket = state.buckets[positional[4]]
    if (!bucket) fail(`bucket not found: ${positional[4]}`)
    bucket.locks = []
    save()
    break
  }
  case path.startsWith('r2 buckets jobs create '): {
    const bucket = state.buckets[positional[4]]
    if (!bucket) fail(`bucket not found: ${positional[4]}`)
    if (flags['job-type'] !== 'prefixDelete' || flags.prefix !== '') fail('jobs: jobType and prefix are required')
    if (bucket.locks.length > 0) fail('The bucket has lock rules. (code: 10069)')
    const job = { id: randomUUID(), bucket: positional[4], jobType: 'prefixDelete', status: 'RUNNING', polls: state.bucketJobPolls }
    if (job.polls === 0) {
      job.status = 'COMPLETED'
      bucket.objects = 0
    }
    state.bucketJobs.push(job)
    save()
    out({ id: job.id, status: job.status, jobType: job.jobType })
    break
  }
  case path.startsWith('r2 buckets jobs get '): {
    const job = state.bucketJobs.find(candidate => candidate.id === positional[4] && candidate.bucket === flags['bucket-name'])
    if (!job) fail(`job not found: ${positional[4]}`)
    if (job.status === 'RUNNING') {
      job.polls -= 1
      if (job.polls <= 0) {
        job.status = 'COMPLETED'
        state.buckets[job.bucket].objects = 0
      }
      save()
    }
    out({ id: job.id, status: job.status, jobType: job.jobType })
    break
  }
  case path.startsWith('r2 buckets delete '): {
    const bucket = state.buckets[positional[3]]
    if (!bucket) fail(`The specified bucket does not exist. (code: 10006): ${positional[3]}`)
    if (bucket.objects > 0) fail('The bucket you tried to delete is not empty. (code: 10008)')
    delete state.buckets[positional[3]]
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
  case path.startsWith('vectorize delete '): {
    const { ids = [] } = indexOf(positional[2])
    if (state.indexDeleteLimit !== null && ids.length > state.indexDeleteLimit) fail(`too many vectors in index; max is ${state.indexDeleteLimit}, got ${ids.length}`)
    removeFrom(state.vectorize, index => index.name === positional[2], `index ${positional[2]}`)
    break
  }
  case path.startsWith('vectorize vectors upsert '): {
    const index = indexOf(positional[3])
    // 同じ ID のベクトルは置き換えます。vectors は、登録されているベクトルの数です。
    const ids = readFileSync(flags.file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).id)
    index.ids = [...new Set([...(index.ids ?? []), ...ids])]
    index.vectors = index.ids.length
    save()
    out({ mutationId: id('mutation') })
    break
  }
  case path === 'vectorize vectors list': {
    const index = indexOf(flags['index-name'])
    const size = Math.min(Number(flags['result-count'] ?? 100), state.vectorPageSize)
    if (!(size >= 1 && size <= 1000)) fail('count must be between 1 and 1000')
    // カーソルを付けないと、その時点の一覧が作られます。カーソルを付けると、続きが同じ一覧から返ります。
    if (flags.cursor === undefined) {
      if (index.deletesAfter > 0) index.deletesAfter -= 1
      else settleVectors(index)
      index.snapshot = index.ids ?? []
    }
    const start = Number(flags.cursor ?? 0), end = start + size
    const vectors = index.snapshot.slice(start, end).map(value => ({ id: value }))
    const totalCount = index.snapshot.length
    const isTruncated = end < totalCount
    if (!isTruncated) delete index.snapshot
    save()
    out({ count: vectors.length, totalCount, isTruncated, nextCursor: isTruncated ? String(end) : null, vectors })
    break
  }
  case path === 'vectorize vectors bulk-delete': {
    const index = indexOf(flags['index-name'])
    const { ids } = bodyOf(flags)
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every(value => typeof value === 'string')) fail('ids must be a list of strings')
    // 1 回に削除できる ID は 100 件までです。一覧で 1 回に取得できる件数（1000 件）より少ない数です。
    if (ids.length > 100) fail(`too many ids: ${ids.length} (max 100)`)
    index.deleting = [...(index.deleting ?? []), ...ids]
    index.deletesAfter = state.vectorDeletesAfter
    if (index.deletesAfter === 0) settleVectors(index)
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

  case path.startsWith('ai-gateway gateways delete '):
    removeFrom(state.gateways, gateway => gateway.id === positional[3], `gateway ${positional[3]}`)
    break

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

  case path.startsWith('turnstile widgets delete '):
    removeFrom(state.widgets, widget => widget.sitekey === positional[3], `widget ${positional[3]}`)
    break

  // 本物と同じく、--verified を付けないと、確認済みの宛先だけを返します。
  case path === 'email-routing addresses list':
    out(pageOf(state.emailAddresses.filter(address => Boolean(address.verified) === ((flags.verified ?? 'true') === 'true')), flags, 20))
    break
  case path === 'email-routing addresses create':
    if (state.emailAddresses.some(address => address.email === flags.email)) fail(`destination address already exists: ${flags.email}`)
    state.emailAddresses.push({ id: id('address'), email: flags.email, verified: null })
    save()
    out(state.emailAddresses.at(-1))
    break
  case path.startsWith('email-routing addresses delete '):
    removeFrom(state.emailAddresses, address => address.id === positional[3], `destination address ${positional[3]}`)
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
  // 送信をやめると、Email Service が管理する DNS レコードは消えますが、DMARC のレコードは残ります。
  case path.startsWith('email-sending subdomains delete '): {
    const zone = zoneOf()
    const domain = removeFrom(state.sendingDomains, candidate => candidate.tag === positional[3], `sending subdomain ${positional[3]}`)
    state.dnsRecords = state.dnsRecords.filter(record => record.zone !== zone.id || ![`cf-bounce.${domain.name}`, `cf-bounce._domainkey.${domain.name}`].includes(record.name))
    save()
    break
  }
  case path.startsWith('email-sending subdomains dns '): {
    const zone = zoneOf()
    const domain = state.sendingDomains.find(candidate => candidate.tag === positional[4])
    if (!domain) fail(`sending subdomain not found: ${positional[4]}`)
    if (positional[3] === 'fix') {
      const records = [
        ['mx.missing', 'MX', `cf-bounce.${domain.name}`, 'route1.mx.example'],
        ['spf.missing', 'TXT', `cf-bounce.${domain.name}`, 'v=spf1 include:_spf.mx.example ~all'],
        ['dkim.missing', 'TXT', `cf-bounce._domainkey.${domain.name}`, 'v=DKIM1; p=test'],
        ['dmarc.missing', 'TXT', `_dmarc.${domain.name}`, 'v=DMARC1; p=reject;'],
      ]
      for (const [code, type, name, content] of records) {
        if (domain.dnsErrors.includes(code)) state.dnsRecords.push({ id: id('dns'), zone: zone.id, type, name, content })
      }
      domain.dnsErrors = []
    } else if (positional[3] !== 'status') fail(`偽の cf が知らないコマンドです: cf ${command}`, 64)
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
  case path.startsWith('rulesets rules delete '): {
    const ruleset = state.rulesets.find(candidate => candidate.id === flags['ruleset-id'] && candidate.zone === zoneOf().id)
    if (!ruleset) fail(`ruleset not found: ${flags['ruleset-id']}`)
    removeFrom(ruleset.rules, rule => rule.id === positional[3], `rule ${positional[3]}`)
    out(ruleset)
    break
  }
  case path.startsWith('rulesets delete '):
    removeFrom(state.rulesets, ruleset => ruleset.id === positional[2] && ruleset.zone === zoneOf().id, `ruleset ${positional[2]}`)
    break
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
    attachWorker(name, worker)
    save()
    console.log(`Deployed ${name}`)
    break
  }
  case path === 'workers list':
    out(pageOf(Object.keys(state.workers).map(name => ({ id: `id-of-${name}`, name })), flags, 10))
    break
  case path.startsWith('workers get '): {
    const name = positional[2]
    if (!state.workers[name]) fail(`This Worker does not exist on your account: ${name}`)
    const referencing = Object.entries(state.workers).filter(([, worker]) => worker.uses?.includes(name))
    out({
      id: `id-of-${name}`,
      name,
      references: {
        dispatch_namespace_outbounds: [],
        domains: state.domains.filter(domain => domain.service === name).map(({ service: _service, ...domain }) => domain),
        durable_objects: [],
        queues: state.consumers.filter(consumer => consumer.script === name).map(consumer => ({ queue_consumer_id: consumer.consumer_id, queue_id: consumer.queue_id, queue_name: consumer.queue_name })),
        workers: referencing.map(([user]) => ({ id: `id-of-${user}`, name: user })),
      },
    })
    break
  }
  // カスタムドメインと、その DNS レコードは Worker と一緒に消えます。証明書は残ります。
  case path.startsWith('workers delete '): {
    const name = positional[2]
    if (!state.workers[name]) fail(`This Worker does not exist on your account: ${name}`)
    const users = Object.entries(state.workers).filter(([user, worker]) => user !== name && worker.uses?.includes(name)).map(([user]) => user)
    if (users.length > 0) fail(`This Worker is referenced by other Workers: ${users.join(', ')}`)
    if (state.consumers.some(consumer => consumer.script === name)) fail(`This Worker is still a consumer of a queue: ${name}`)
    const hosts = state.domains.filter(domain => domain.service === name).map(domain => domain.hostname)
    state.domains = state.domains.filter(domain => domain.service !== name)
    if (!state.keepsDnsRecords) state.dnsRecords = state.dnsRecords.filter(record => !(hosts.includes(record.name) && record.type === 'AAAA'))
    delete state.workers[name]
    save()
    break
  }
  // 先頭が、今動いているデプロイです。
  case path === 'workers deployments list': {
    const worker = state.workers[flags.worker]
    if (!worker) fail(`This Worker does not exist on your account: ${flags.worker}`)
    out({ deployments: worker.versions.slice(0, 1).map(version => ({ id: `deployment-of-${version.id}`, source: 'api', strategy: 'percentage', versions: [{ version_id: version.id, percentage: 100 }] })) })
    break
  }
  case path === 'workers versions list': {
    const worker = state.workers[flags.worker]
    if (!worker) fail(`This Worker does not exist on your account: ${flags.worker}`)
    out(worker.versions.slice(0, Number(flags['per-page'] ?? 10)).map(({ id: version, message }) => ({ id: version, ...(message && { annotations: { 'workers/message': message } }) })))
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
  case path === 'ssl client-certificates list':
    zoneOf()
    if (flags.status !== 'all' && flags.status !== undefined) fail(`client-certificates: status must be all: ${flags.status}`)
    out(pageOf(state.certificates, flags, 20))
    break
  // 失効した証明書も、一覧に残ります。
  case path.startsWith('ssl client-certificates delete '): {
    zoneOf()
    const certificate = state.certificates.find(candidate => candidate.id === positional[3])
    if (!certificate) fail(`certificate not found: ${positional[3]}`)
    if (certificate.status !== 'active') fail(`certificate is already revoked: ${positional[3]}`)
    certificate.status = 'revoked'
    save()
    out(certificate)
    break
  }
  case path === 'ssl certificate-packs list': {
    const zone = zoneOf()
    out(pageOf(state.certificatePacks.filter(pack => pack.zone === zone.id), flags, 20).map(({ zone: _zone, ...pack }) => pack))
    break
  }
  case path.startsWith('ssl certificate-packs delete '): {
    const zone = zoneOf()
    removeFrom(state.certificatePacks, pack => pack.zone === zone.id && pack.id === positional[3], `certificate pack ${positional[3]}`)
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

  case path.startsWith('billing spend-policies delete '):
    removeFrom(state.spendPolicies, policy => policy.id === positional[3] && String(policy.version) === String(flags['if-match']), `policy ${positional[3]} (version ${flags['if-match']})`)
    break

  case path.startsWith('alerting policies delete '):
    removeFrom(state.alertPolicies, policy => policy.id === positional[3], `policy ${positional[3]}`)
    break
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
