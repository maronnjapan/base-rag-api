// destroy.sh が使う部品（helpers/）のテストです。Cloudflare には接続しません。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LookupError, rowsOf } from '../helpers/cloudflare.mjs'
import { decide, plan } from '../helpers/inventory.mjs'
import { applyLocal, localPlan, packageDirs } from '../helpers/local-files.mjs'
import { beginMade, forgetMade, madeOf, recordMade, recordedAccounts } from '../helpers/made.mjs'
import { emergencyRule } from '../helpers/rules.mjs'
import { isEmptySettings, isMadeBySetup, withSetting, withoutSettings } from '../helpers/settings.mjs'
import { addedVectorsFile, deleteBatches } from '../helpers/vectors.mjs'

const helpers = fileURLToPath(new URL('../helpers/', import.meta.url))
const workDir = () => mkdtempSync(join(tmpdir(), 'rag-production-test-'))

// ------------------------------------------------------------
// 作ったものの記録
// ------------------------------------------------------------

const NOW = '2026-01-01T00:00:00.000Z'
const complete = beginMade({}, 'account-1', true)
const incomplete = beginMade({}, 'account-1', false)
const record = (state, ...entries) => entries.reduce((current, entry) => recordMade(current, 'account-1', { kind: 'queue', name: 'rag-audit', ...entry }, NOW), state)
const originOf = state => madeOf(state, 'account-1', 'queue', 'rag-audit')?.origin

test('記録: 作ったという記録は、あとの実行で見つけただけのものとして書き換えない', () => {
  assert.equal(originOf(record(complete, { origin: 'created' }, { origin: 'found' })), 'created')
  assert.equal(originOf(record(complete, { origin: 'created', id: 'queue-1' }, { origin: 'changed', id: 'queue-1', before: {} })), 'created')
  // 内容が変わらない記録では、同じオブジェクトを返します。store.mjs は、このときファイルに書きません。
  const once = record(complete, { origin: 'found' })
  assert.equal(record(once, { origin: 'found' }), once)
})

test('記録: 変える前の値は、最初に変えたときのものを残す', () => {
  const state = record(complete, { origin: 'found' }, { origin: 'changed', before: { cache_ttl: 1 } }, { origin: 'changed', before: { cache_ttl: 0 } })
  assert.deepEqual(madeOf(state, 'account-1', 'queue', 'rag-audit').before, { cache_ttl: 1 })
})

test('記録: 記録がそろっていない環境では、見つけたものを、はじめからあったものとして記録しない', () => {
  assert.equal(originOf(record(incomplete, { origin: 'found' })), undefined)
  assert.equal(originOf(record(incomplete, { origin: 'changed', before: {} })), undefined)
  assert.equal(originOf(record(incomplete, { origin: 'created' })), 'created')
  // 作ったものが消され、同じ名前で別のものが作られていたら、前の記録を使いません。
  assert.equal(originOf(record(incomplete, { origin: 'created', id: 'queue-1' }, { origin: 'found', id: 'queue-2' })), undefined)
  assert.equal(originOf(record(complete, { origin: 'created', id: 'queue-1' }, { origin: 'found', id: 'queue-2' })), 'found')
})

test('記録: 手元のものとアカウントのものを、分けて記録する', () => {
  const both = recordMade(record(complete, { origin: 'created' }), '', { origin: 'created', kind: 'tool', name: 'gum' }, NOW)
  assert.deepEqual(recordedAccounts(both), ['account-1'])
  assert.equal(madeOf(both, 'account-2', 'tool', 'gum').origin, 'created')
  assert.equal(madeOf(recordMade(both, 'account-1', { origin: 'created', kind: 'rule', name: 'example.test/rag_api_paths' }, NOW), 'account-1', 'rule', 'example.test/rag_api_paths').zone, 'example.test')
  assert.throws(() => recordMade(both, '', { origin: 'created', kind: 'queue', name: 'rag-audit' }), /アカウントの ID が必要です/)
  assert.deepEqual(recordedAccounts(forgetMade(both, 'account-1', 'queue', 'rag-audit')), [])
})

test('記録: store.mjs のコマンドで、書いて読んで消せる', () => {
  const file = join(workDir(), 'state.json')
  const store = (...args) => execFileSync('node', [join(helpers, 'store.mjs'), ...args], { encoding: 'utf8' })
  store('made-begin', file, 'account-1', 'yes')
  assert.equal(store('made-complete', file, 'account-1'), 'yes')
  assert.equal(store('made-complete', file, 'local'), '')
  store('made-set', file, 'account-1', 'changed', 'gateway', 'rag-gateway', '', '{"cache_ttl":60}')
  assert.equal(store('made-get', file, 'account-1', 'gateway', 'rag-gateway'), 'changed')
  assert.equal(store('made-list', file, 'account-1', 'gateway'), 'rag-gateway\0changed\0{"cache_ttl":60}\0')
  assert.equal(store('made-accounts', file), 'account-1\n')
  store('made-unset', file, 'account-1', 'gateway', 'rag-gateway')
  assert.equal(store('made-get', file, 'account-1', 'gateway', 'rag-gateway'), '')
  for (const key of ['client.app', 'client.admin', 'deploy.api']) store('state-set', file, key, 'x')
  store('state-unset', file, 'client.*', 'missing')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['made', 'deploy.api'])
})

// ------------------------------------------------------------
// 消すものを決める
// ------------------------------------------------------------

test('消すもの: 記録、手がかり、オプションから、扱いを決める', () => {
  const live = { id: 'id-1' }
  const actionOf = options => decide({ live, ...options }).action
  assert.equal(decide({ entry: { origin: 'created' } }).action, 'none')
  assert.equal(actionOf({ entry: { origin: 'created', id: 'id-1' } }), 'delete')
  assert.equal(actionOf({ entry: { origin: 'changed' } }), 'revert')
  assert.equal(actionOf({ entry: { origin: 'found' }, evidence: true, include: true }), 'keep')
  assert.equal(actionOf({ entry: { origin: 'kept' }, evidence: true }), 'keep')
  assert.equal(actionOf({ entry: { origin: 'kept' }, include: true }), 'delete')
  assert.equal(actionOf({ evidence: true }), 'delete')
  assert.equal(actionOf({ complete: true, include: true }), 'keep')
  assert.equal(actionOf({}), 'ask')
  assert.equal(actionOf({ include: true }), 'delete')
  // setup.sh が作ったものが消され、同じ名前で別のものが作られているときは、消しません。
  assert.equal(actionOf({ entry: { origin: 'created', id: 'id-0' }, include: true }), 'keep')
})

const namesOf = env => {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('RAG_')))
  return JSON.parse(execFileSync('node', ['--disable-warning=ExperimentalWarning', join(helpers, 'stack-info.mjs'), '--names'], { env: { ...inherited, ...env }, encoding: 'utf8' }))
}
const STACK = namesOf({ RAG_ZONE: 'example.test' })
const ZONE = { id: 'zone-1', name: 'example.test', status: 'active' }

/** cf の代わりに、コマンドの先頭と答えの表から答える読み手です。答えが Error のときは、問い合わせが失敗します。 */
function readerOf(answers) {
  const all = { 'zones list': [ZONE], ...answers }
  const read = async (...args) => {
    const command = args.join(' ')
    const key = Object.keys(all).find(prefix => command.startsWith(prefix))
    if (all[key] instanceof Error) throw new LookupError(args, all[key].message)
    return key === undefined ? [] : all[key]
  }
  const rows = async (...args) => rowsOf(await read(...args))
  return { read, rows, pages: (_perPage, ...args) => rows(...args) }
}

/** 記録を並べた state を作ります。 */
const stateOf = (entries, others = {}) => ({ ...others, made: { 'account-1': { complete: true, entries: Object.fromEntries(entries.map(entry => [`${entry.kind}:${entry.name}`, { origin: 'created', zone: entry.name.includes('/') ? entry.name.split('/')[0] : undefined, ...entry }])) } } })
const planOf = (state, answers, request = {}) => plan({ account: 'account-1', stack: STACK, state, ...request }, readerOf(answers))
const summaryOf = ({ targets }) => targets.map(({ key, action }) => [key, action])

test('消すもの: 調べられない手順があっても、ほかの手順を調べる。R2 を使っていないアカウントは、失敗にしない', async () => {
  const state = stateOf([{ kind: 'queue', name: 'rag-audit', id: 'queue-1' }, { kind: 'd1', name: 'rag-auth', id: 'd1-1' }])
  const found = await planOf(state, {
    'd1 list': new Error('Service unavailable'),
    'r2 buckets list': new Error('Please enable R2 through the Cloudflare Dashboard. (code: 10042)'),
    'queues list': [{ queue_id: 'queue-1', queue_name: 'rag-audit' }],
  })
  assert.deepEqual(summaryOf(found), [['queue:rag-audit', 'delete'], ['zone:example.test', 'keep']])
  assert.deepEqual(found.problems.map(problem => problem.step), ['d1'])
  assert.match(found.problems[0].command, /^cf d1 list --name rag-au/)
})

test('消すもの: 作ったものが消され、同じ名前で作り直されていたら、残す', async () => {
  const state = stateOf([{ kind: 'queue', name: 'rag-audit', id: 'queue-1' }])
  const found = await planOf(state, { 'queues list': [{ queue_id: 'queue-2', queue_name: 'rag-audit' }] }, { steps: ['queues'] })
  assert.deepEqual(summaryOf(found), [['queue:rag-audit', 'keep']])
  assert.match(found.targets[0].reason, /同じ名前で別のものが作られています/)
})

test('消すもの: 前の世代のインデックスを見つける', async () => {
  const state = stateOf([], { 'vectorize.oss-docs-old.sha256': 'digest' })
  const answers = { 'vectorize list': [{ name: 'oss-docs-old' }, { name: 'other' }] }
  assert.deepEqual(summaryOf(await planOf(state, answers, { steps: ['vectorize'] })), [['index:oss-docs-old', 'keep']])
  // 記録がそろっていない環境では、インデックスをどうするか、利用者に聞きます。
  state.made['account-1'].complete = false
  assert.deepEqual(summaryOf(await planOf(state, answers, { steps: ['vectorize'] })), [['index:oss-docs-old', 'ask']])
})

test('消すもの: ホスト名の証明書は、setup.sh のデプロイで付いたものをすべて消し、ほかの証明書を残す', async () => {
  const host = 'example.test/auth.example.test'
  const certificate = (name, id) => ({ kind: 'cert-pack', name: `${name} ${id}`, id })
  // デプロイし直したホスト名には 2 枚、使わなくなったホスト名には 1 枚の記録があります。
  const state = stateOf([certificate(host, 'pack-1'), certificate(host, 'certificate-2'), certificate('example.test/old.example.test', 'pack-3')], { 'deploy.auth': 'digest' })
  const packs = [
    { id: 'pack-1', type: 'advanced', hosts: ['auth.example.test'], certificates: [{ id: 'certificate-1' }] },
    { id: 'pack-2', type: 'advanced', hosts: ['auth.example.test'], certificates: [{ id: 'certificate-2' }] },
    { id: 'pack-3', type: 'advanced', hosts: ['example.test', 'old.example.test'], certificates: [] },
    // 利用者が同じホスト名のために作った証明書と、ほかのホスト名にも使う証明書です。
    { id: 'pack-4', type: 'advanced', hosts: ['auth.example.test'], certificates: [{ id: 'certificate-4' }] },
    { id: 'pack-5', type: 'advanced', hosts: ['auth.example.test', 'www.example.test'], certificates: [] },
    { id: 'pack-6', type: 'universal', hosts: ['example.test', '*.example.test'], certificates: [] },
  ]
  const actionsOf = async request => (await planOf(state, { 'ssl certificate-packs list': packs }, { steps: ['hostnames'], ...request })).targets.map(({ action, commands }) => [commands[0][4], action])
  const found = await planOf(state, { 'ssl certificate-packs list': packs }, { steps: ['hostnames'] })
  assert.deepEqual(await actionsOf(), [['pack-1', 'delete'], ['pack-2', 'delete'], ['pack-4', 'keep'], ['pack-3', 'delete']])
  assert.deepEqual(found.targets[0].commands, [['cf', 'ssl', 'certificate-packs', 'delete', 'pack-1', '--zone', 'zone-1', '--force']])
  assert.match(found.targets[2].reason, /不要なら、次のコマンドで消せます: cf ssl certificate-packs delete pack-4 --zone zone-1$/)
  // 記録がそろっていない環境では、記録にない証明書をどうするか、利用者に聞きます。残すという答えは、次の実行でも使います。
  state.made['account-1'].complete = false
  assert.deepEqual((await actionsOf())[2], ['pack-4', 'ask'])
  assert.deepEqual((await actionsOf({ include: true }))[2], ['pack-4', 'delete'])
  state.made['account-1'].entries['cert-pack:kept'] = { kind: 'cert-pack', name: `${host} pack-4`, zone: 'example.test', origin: 'kept' }
  assert.deepEqual((await actionsOf())[2], ['pack-4', 'keep'])
})

test('消すもの: Worker のホスト名と同じ名前の DNS レコードのうち、利用者が別の用途で足したものは、記録しない', async () => {
  const state = stateOf([{ kind: 'worker', name: 'rag-auth' }])
  const found = await planOf(state, {
    'workers list': [{ name: 'rag-auth' }],
    'workers get': { references: { domains: [{ hostname: 'auth.example.test', zone_name: 'example.test', certificate_id: 'certificate-1' }] } },
    'dns records list': [
      { id: 'dns-1', type: 'AAAA', name: 'auth.example.test', content: '100::' },
      { id: 'dns-2', type: 'TXT', name: 'auth.example.test', content: 'verification=1' },
      { id: 'dns-3', type: 'CAA', name: 'auth.example.test' },
    ],
  }, { steps: ['workers'] })
  assert.deepEqual(found.targets[0].remember, [
    ['created', 'cert-pack', 'example.test/auth.example.test certificate-1', 'certificate-1'],
    ['created', 'dns', 'example.test/AAAA auth.example.test dns-1', 'dns-1'],
  ])
})

test('消すもの: デプロイで付いた証明書が見つからないときは、残っている証明書をどうするか利用者に聞く', async () => {
  const host = 'example.test/auth.example.test'
  const pack = (id, detail = {}) => ({ id, type: 'advanced', hosts: ['auth.example.test'], status: 'active', certificates: [], ...detail })
  const targetsOf = async (names, packs, request) => {
    const state = stateOf(names.map(name => ({ kind: 'cert-pack', name })), { 'deploy.auth': 'digest' })
    return (await planOf(state, { 'ssl certificate-packs list': packs }, { steps: ['hostnames'], ...request })).targets
  }
  const actionsOf = async (...args) => (await targetsOf(...args)).map(({ action, commands }) => [commands[0][4], action])
  // 記録した証明書がないときと、ID を記録できなかったときです。
  for (const name of [`${host} pack-1`, host]) {
    const [target] = await targetsOf([name], [pack('pack-2')])
    assert.equal(target.action, 'ask')
    assert.match(target.reason, /あとから作り直されたものかもしれません/)
    assert.deepEqual(await actionsOf([name], [pack('pack-2')], { include: true }), [['pack-2', 'delete']])
  }
  // 質問の答えは、証明書の ID を付けて記録します。
  assert.deepEqual(await actionsOf([host, `${host} pack-2`], [pack('pack-2')]), [['pack-2', 'delete']])
  // 消えていく途中の証明書は、もう消しません。ほかの証明書は、デプロイで付いたものではないと分かります。
  assert.deepEqual(await actionsOf([`${host} pack-1`], [pack('pack-1', { status: 'pending_deletion' }), pack('pack-2')]), [['pack-2', 'keep']])
  // 利用者が登録した証明書は、自動で作られるものとは種類が違います。
  assert.deepEqual(await actionsOf([`${host} pack-1`], [pack('pack-2', { type: 'sni_custom' })]), [])
})

test('消すもの: はじめからあったインデックスからは、setup.sh が足したベクトルだけを消す', async () => {
  const stateDir = workDir()
  const file = addedVectorsFile(stateDir, 'oss-docs')
  const add = (uploading, existing) => {
    const [vectors, listed] = ['vectors.ndjson', 'listed.txt'].map(name => join(stateDir, name))
    writeFileSync(vectors, uploading.map(id => `${JSON.stringify({ id, values: [0] })}\n`).join(''))
    writeFileSync(listed, existing.map(id => `${JSON.stringify(id)}\n`).join(''))
    return execFileSync('node', [join(helpers, 'vectors.mjs'), 'add', vectors, listed, file], { encoding: 'utf8' })
  }
  assert.equal(add(['a', 'b'], ['b', '改行\nを含む ID']), '1')
  // 資料を変えて登録し直すと、前に足した ID も残ります。登録が反映される前なので、一覧に出ていないこともあります。
  assert.equal(add(['b', 'c'], ['b']), '2')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), ['a', 'c'])

  // 消す ID は、指定した件数ごとに分けます。
  const batchesOf = (...args) => execFileSync('node', [join(helpers, 'vectors.mjs'), 'batches', ...args], { encoding: 'utf8' }).split('\0').filter(Boolean).map(body => JSON.parse(body).ids)
  const many = Array.from({ length: 250 }, (_, index) => `${index}\n番目`)
  assert.deepEqual(deleteBatches([], 100), [])
  assert.deepEqual(batchesOf('recorded', file, '100'), [['a', 'c']])
  const listed = join(stateDir, 'listed.txt')
  writeFileSync(listed, many.map(id => `${JSON.stringify(id)}\n`).join(''))
  assert.deepEqual(batchesOf('listed', listed, '100'), [many.slice(0, 100), many.slice(100, 200), many.slice(200)])

  const state = stateOf([{ kind: 'index', name: 'oss-docs', origin: 'changed', before: { vectors: 'added' } }])
  const answers = { 'vectorize list': [{ name: 'oss-docs' }] }
  const [target] = (await planOf(state, answers, { steps: ['vectorize'], stateDir })).targets
  assert.deepEqual([target.action, target.commands, target.guide], ['revert', [['vectors', 'oss-docs']], ''])
  assert.match(target.name, /ベクトル 2 件を消し、インデックスは残します/)
  // ID の記録をなくしたときは、消すものを決められないので、案内だけをします。
  const [lost] = (await planOf(state, answers, { steps: ['vectorize'], stateDir: workDir() })).targets
  assert.deepEqual([lost.action, lost.commands], ['revert', []])
  assert.match(lost.guide, /cf vectorize vectors bulk-delete --index-name oss-docs/)
})

test('消すもの: はじめからあった Worker を書き換えたときは、Worker とホスト名の証明書を残す', async () => {
  const state = stateOf([{ kind: 'worker', name: 'rag-auth', origin: 'changed', before: { versions: [] } }], { 'deploy.auth': 'digest' })
  const answers = { 'workers list': [{ name: 'rag-auth' }], 'ssl certificate-packs list': [{ id: 'pack-1', type: 'advanced', hosts: ['auth.example.test'], certificates: [] }] }
  const found = await planOf(state, answers, { steps: ['workers', 'hostnames'] })
  assert.deepEqual(summaryOf(found), [['worker:rag-auth', 'revert']])
  assert.deepEqual(found.targets[0].commands, [])
  assert.match(found.targets[0].guide, /前のソースコードから、デプロイし直します/)
})

test('消すもの: WAF のルールは、ref が保存されていなくても説明で見分け、利用者のルールを残す', async () => {
  const stop = emergencyRule(STACK)
  const rules = [
    { id: 'rule-1', description: 'rag: API は POST /rag だけを受け付ける' },
    { id: 'rule-2', ref: stop.ref, description: stop.description },
    { id: 'rule-3', description: '利用者のルール' },
  ]
  const state = stateOf([{ kind: 'rule', name: 'example.test/rag_api_paths' }, { kind: 'ruleset', name: 'example.test/http_request_firewall_custom', id: 'ruleset-1' }])
  const answers = { 'rulesets entrypoint get http_request_firewall_custom': { id: 'ruleset-1', name: 'default', rules }, 'rulesets entrypoint get http_ratelimit': new Error('not found'), 'rulesets list': [] }
  const found = await planOf(state, answers, { steps: ['waf'] })
  // 利用者のルールが残るので、ルールセットは消しません。受付を止めるために利用者が作ったルールは、残すことを知らせます。
  assert.deepEqual(found.targets.map(({ name, action }) => [name, action]), [['rag: API は POST /rag だけを受け付ける', 'delete'], [stop.description, 'keep']])
  assert.deepEqual(found.problems, [])
})

test('消すもの: クライアント証明書を求めるホスト名は、ほかのホスト名を残して外す', async () => {
  const state = stateOf([{ kind: 'mtls-host', name: 'example.test/auth-mtls.example.test' }, { kind: 'mtls-host', name: 'example.test/rag-api-mtls.example.test', origin: 'found' }])
  const answers = { 'ssl certificate-authorities hostname-associations get': { hostnames: ['other.example.test', 'auth-mtls.example.test', 'rag-api-mtls.example.test'] } }
  const found = await planOf(state, answers, { steps: ['mtls'] })
  const target = found.targets.find(({ action }) => action === 'delete')
  assert.equal(target.name, 'auth-mtls.example.test')
  assert.deepEqual(JSON.parse(target.commands[0].at(-1)), { hostnames: ['other.example.test', 'rag-api-mtls.example.test'] })

  // Worker だけを作った記録がそろっていれば、同じホスト名でも、利用者が足したものです。記録がそろっていなければ、setup.sh が足したものとして外します。
  const byUser = stateOf([{ kind: 'worker', name: 'rag-auth' }, { kind: 'worker', name: 'rag-api' }])
  assert.deepEqual((await planOf(byUser, answers, { steps: ['mtls'] })).targets.map(({ name, action }) => [name, action]), [['auth-mtls.example.test', 'keep'], ['rag-api-mtls.example.test', 'keep']])
  byUser.made['account-1'].complete = false
  assert.deepEqual((await planOf(byUser, answers, { steps: ['mtls'] })).targets.map(({ name, action }) => [name, action]), [['auth-mtls.example.test、rag-api-mtls.example.test', 'delete']])
})

test('消すもの: ゾーンは、setup.sh が追加した記録があるときだけ消す', async () => {
  const actionsOf = async (state, include) => summaryOf(await planOf(state, {}, { steps: ['zone'], include }))
  assert.deepEqual(await actionsOf(stateOf([{ kind: 'zone', name: 'example.test', id: 'zone-1' }]), false), [['zone:example.test', 'delete']])
  assert.deepEqual(await actionsOf({}, true), [['zone:example.test', 'keep']])
})

test('構成: --names は、ゾーンが決まっていなくても、rag.config.ts の設定で API が動かなくても、名前を返す', () => {
  assert.equal(STACK.names.auditBucket, 'rag-audit')
  const other = namesOf({ RAG_STACK_PREFIX: 'docs' })
  assert.equal(other.names.api, 'docs-api')
  assert.equal(other.zone, '')
  assert.ok(other.indexes.length > 0)
})

// ------------------------------------------------------------
// 手元のファイル
// ------------------------------------------------------------

test('設定ファイル: setup.sh が書いた行だけを消し、ほかの行を変えない', () => {
  const made = withSetting(withSetting('', 'RAG_ZONE', 'example.test'), 'RAG_AUTH_JWKS', '{"keys":[]}')
  assert.ok(isMadeBySetup(made))
  assert.ok(!isEmptySettings(made))
  assert.ok(isEmptySettings(withoutSettings(made, ['RAG_ZONE', 'RAG_AUTH_JWKS'])))
  const mine = "# メモ\nexport RAG_ZONE='example.test'\nRAG_AUTH_JWKS='{}'\n"
  assert.ok(!isMadeBySetup(mine))
  assert.equal(withoutSettings(mine, ['RAG_AUTH_JWKS']), "# メモ\nexport RAG_ZONE='example.test'\n")
})

/** 手元のファイルをそろえた、仮のリポジトリを作ります。 */
function localFiles({ env = '', entries = [], complete: isComplete = true } = {}) {
  const root = workDir()
  const write = (path, text = '') => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  for (const path of ['.production/state.json', '.production/secrets.json', '.production/secrets.json.before-add-1', '.production/admin-client.key', '.production/控え.txt', 'data/docs.ndjson', 'data/tests.ndjson', 'node_modules/a/index.js', 'workers/api/.cloudflare/output/worker.js', 'workers/api/src/index.ts']) write(path)
  if (env) write('production.env', env)
  const made = Object.fromEntries(entries.map(entry => [`${entry.kind}:${entry.name}`, { origin: 'created', ...entry }]))
  const state = { 'deploy.api': 'x', made: { local: { complete: isComplete, entries: made } } }
  const stack = { indexes: ['docs', 'source', 'tests'].map(name => ({ file: join(root, `data/${name}.ndjson`) })) }
  return { root, request: { root, envFile: join(root, 'production.env'), stateDir: join(root, '.production'), state, stack } }
}
const actionsOf = ({ items }) => Object.fromEntries(items.map(({ id, action }) => [id, action]))

test('手元のファイル: setup.sh が作ったものだけを消す', () => {
  const env = withSetting(withSetting('', 'RAG_ZONE', 'example.test'), 'RAG_AUTH_JWKS', '{}')
  const { root, request } = localFiles({
    env,
    entries: [{ kind: 'env-file', name: 'production.env' }, { kind: 'setting', name: 'RAG_ZONE' }, { kind: 'setting', name: 'RAG_AUTH_JWKS' }, { kind: 'data', name: 'data/docs.ndjson' }, { kind: 'data', name: 'data' }],
  })
  const planned = localPlan(request)
  assert.deepEqual(actionsOf(planned), { env: 'delete', data: 'delete', 'other-data': 'keep', build: 'delete', deps: 'keep', state: 'delete', 'other-state': 'keep' })
  assert.deepEqual(applyLocal(planned).filter(({ message }) => message), [])
  const remaining = ['production.env', 'data/docs.ndjson', 'data/tests.ndjson', '.production/state.json', '.production/secrets.json', '.production/admin-client.key', '.production/控え.txt', 'workers/api/.cloudflare', 'workers/api/src/index.ts', 'node_modules/a/index.js'].filter(path => existsSync(join(root, path)))
  // setup.sh が作ったフォルダーでも、ほかのファイルが入っていれば残します。
  assert.deepEqual(remaining, ['data/tests.ndjson', '.production/控え.txt', 'workers/api/src/index.ts', 'node_modules/a/index.js'])
})

test('手元のファイル: 依存パッケージは、pnpm-workspace.yaml に書いてあるフォルダーのものを、すべて消す', () => {
  const repository = fileURLToPath(new URL('../../../', import.meta.url))
  const inRepository = packageDirs(repository).map(dir => relative(repository, dir))
  for (const dir of ['', 'workers/api', 'workers/e2e', 'samples/client']) assert.ok(inRepository.includes(dir), dir)

  const { root, request } = localFiles({ entries: [{ kind: 'deps', name: 'node_modules' }] })
  cpSync(join(repository, 'pnpm-workspace.yaml'), join(root, 'pnpm-workspace.yaml'))
  for (const dir of ['workers/api', 'samples/client', 'memo/tool']) mkdirSync(join(root, dir, 'node_modules'), { recursive: true })
  const { labels } = localPlan(request).items.find(({ id }) => id === 'deps')
  assert.deepEqual(labels.toSorted(), ['node_modules', 'samples/client/node_modules', 'workers/api/node_modules'])
})

test('手元のファイル: 利用者が作った設定ファイルは、setup.sh が書いた設定だけを戻す', () => {
  const env = "# メモ\nRAG_ZONE='example.test'\nRAG_API_HOST='api.example.test'\nRAG_AUTH_JWKS='{}'\n"
  const { root, request } = localFiles({ env, entries: [{ kind: 'env-file', name: 'production.env', origin: 'found' }, { kind: 'setting', name: 'RAG_AUTH_JWKS' }, { kind: 'setting', name: 'RAG_API_HOST', origin: 'changed', before: 'old.example.test' }] })
  const planned = localPlan(request)
  assert.equal(actionsOf(planned).env, 'revert')
  applyLocal(planned)
  assert.equal(readFileSync(join(root, 'production.env'), 'utf8'), "# メモ\nRAG_ZONE='example.test'\nRAG_API_HOST='old.example.test'\n")
})

test('手元のファイル: 記録がそろっていないときは、答えに従う', () => {
  const env = withSetting(withSetting('', 'RAG_ZONE', 'example.test'), 'RAG_AUTH_JWKS', '{}')
  const { request } = localFiles({ env, complete: false })
  const planWith = unrecorded => actionsOf(localPlan({ ...request, unrecorded }))
  assert.deepEqual(planWith('ask'), { env: 'ask', 'other-data': 'ask', build: 'delete', deps: 'ask', state: 'delete', 'other-state': 'keep' })
  assert.deepEqual(planWith('delete'), { env: 'delete', 'other-data': 'delete', build: 'delete', deps: 'delete', state: 'delete', 'other-state': 'keep' })
  // 残すと答えても、setup.sh だけが書く設定は消します。
  assert.deepEqual(planWith('keep'), { env: 'revert', 'other-data': 'keep', build: 'delete', deps: 'keep', state: 'delete', 'other-state': 'keep' })
  assert.deepEqual(localPlan({ ...request, unrecorded: 'keep' }).items[0].unset, ['RAG_AUTH_JWKS'])
  // 依存パッケージを destroy.sh が入れたときは、記録がなくても消します。
  assert.equal(actionsOf(localPlan({ ...request, unrecorded: 'keep', installedDependencies: true })).deps, 'delete')
})

test('手元のファイル: 消せないものがあれば、作業の記録を残す', () => {
  const { root, request } = localFiles({ env: withSetting('', 'RAG_ZONE', 'example.test') })
  const planned = localPlan(request)
  // 利用者のファイルに戻す操作が失敗したことにします。
  planned.items.unshift({ action: 'revert', id: 'env', title: '設定ファイル', paths: [join(root, 'なくなったファイル')], labels: ['なくなったファイル'], unset: ['RAG_ZONE'], restore: [], rest: [] })
  const results = applyLocal(planned)
  assert.match(results[0].message, /ENOENT/)
  assert.match(results.at(-1).message, /作業の記録を残しました/)
  assert.ok(existsSync(join(root, '.production/state.json')))
})

test('手元のファイル: コマンドの出力には、設定の名前だけを出し、値を出さない', () => {
  const { root, request } = localFiles({ env: "RAG_ZONE='example.test'\nRAG_AUTH_JWKS='値'\n", entries: [{ kind: 'setting', name: 'RAG_AUTH_JWKS' }] })
  const { state, ...rest } = request
  writeFileSync(join(root, '.production/state.json'), JSON.stringify(state))
  const file = join(root, 'plan.json')
  const local = (...args) => spawnSync('node', [join(helpers, 'local-files.mjs'), ...args], { encoding: 'utf8', input: JSON.stringify({ ...rest, stateFile: join(root, '.production/state.json') }) })
  assert.equal(local('plan', file).status, 0)
  const shown = local('show', file, 'revert').stdout
  assert.match(shown, /setup\.sh が書いた RAG_AUTH_JWKS の行を消します/)
  assert.match(shown, /ほかの設定（RAG_ZONE）は、そのまま残します/)
  assert.doesNotMatch(shown, /値/)
  assert.ok(!readFileSync(file, 'utf8').includes("'値'"))
})
