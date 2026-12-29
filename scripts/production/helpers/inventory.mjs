// destroy.sh が消すものを決めます。
//
// setup.sh が作ったものの記録（made.mjs）と、今の設定から決まる名前を、Cloudflare の今の状態と比べます。
// このスクリプトは調べるだけで、何も変えません。消すコマンドは、destroy.sh が実行します。
//
//   node inventory.mjs plan <結果を書くファイル>     標準入力: 調べる内容の JSON（plan 関数の request）
//   node inventory.mjs show <ファイル> <まとまり>    delete、revert、keep、ask、unknown のどれかの一覧を、文章で出力します
//   node inventory.mjs keys <ファイル> <手順> <動作>...  その手順の、その動作の対象のキーを、NUL 区切りで出力します
//   node inventory.mjs label <ファイル> <キー>       1 つの対象の、種類と名前を出力します
//   node inventory.mjs unrecorded <ファイル>         消すと決めたもののうち、記録がないものの種類と名前を、NUL 区切りで出力します
//   node inventory.mjs target <ファイル> <キー>      1 つの対象に行う操作を、NUL 区切りで出力します
//   node inventory.mjs guides <ファイル>             コマンドで元に戻せないものの案内を、文章で出力します
//   node inventory.mjs guided <ファイル>             案内した操作が済んだあとに、作業の記録を書き直す操作を、NUL 区切りで出力します
//   node inventory.mjs losses <ファイル>             消すと失われるデータを、1 行に 1 つずつ出力します
//   node inventory.mjs gone <ファイル>               記録にあるのに Cloudflare にはもうないものの種類と名前を、NUL 区切りで出力します
//   node inventory.mjs problems <ファイル> <手順>    調べられなかったコマンドとエラーを、NUL 区切りで出力します
//   node inventory.mjs accounts <ファイル>           ほかのアカウントに残っているものの、アカウントの ID と件数を出力します
//
// 手順に all を指定すると、すべての手順を対象にします。
//
// 対象ごとの動作（action）
//   delete   setup.sh が作ったので、消します
//   revert   はじめからあったものを setup.sh が変えたので、変える前の値に戻します
//   keep     setup.sh が作ったものではないので、残します
//   ask      setup.sh が作ったのかを記録から決められないので、利用者に聞きます
//   unknown  Cloudflare に問い合わせていないので、あるかどうかが分かりません（サインインせずに --dry-run を付けたとき）
import { createPublicKey, X509Certificate } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cfReader, contentOf, LookupError } from './cloudflare.mjs'
import { entriesOf, isComplete, keyOf, recordedAccounts } from './made.mjs'
import { customRules, emergencyRule, rateLimitRules } from './rules.mjs'
import { addedVectorsFile, readAddedVectors } from './vectors.mjs'

/** 一覧に出すときの、種類ごとの見出しです。この順に並べます。 */
const GROUPS = {
  worker: 'Worker',
  dns: 'DNS レコード',
  'cert-pack': 'ホスト名の証明書',
  'mtls-host': 'mTLS を有効にしたホスト名',
  'client-cert': 'クライアント証明書',
  rule: 'WAF のルールとレート制限',
  ruleset: 'WAF のルールセット',
  queue: 'Queue',
  bucket: 'R2 バケット',
  'bucket-rule': 'R2 バケットのルール',
  d1: 'D1 データベース',
  index: 'Vectorize のインデックス',
  gateway: 'AI Gateway',
  widget: 'Turnstile ウィジェット',
  'sending-domain': '通知メールの送信元のドメイン',
  address: '通知メールの宛先',
  'spend-policy': '利用額の通知',
  'budget-alert': '利用額の通知（Budget alert）',
  zone: 'ゾーン',
}

/** 1 つの対象を指す文です。説明の文がそのまま名前になっている種類は、名前をかぎ括弧で囲みます。 */
function labelOf({ kind, name }) {
  const title = kind === 'rule' ? 'WAF のルール' : GROUPS[kind]
  return ['rule', 'spend-policy', 'budget-alert'].includes(kind) ? `${title}「${name}」` : `${title} ${name}`
}

const KEEP_REASONS = {
  found: 'setup.sh を使う前からありました',
  kept: '残すと答えたものです。消すときは、--include-unrecorded を付けて実行してください',
  replaced: 'setup.sh が作ったものは消され、同じ名前で別のものが作られています',
  unrecorded: 'setup.sh が作ったという記録がありません',
}

/** Worker を消す順です。ほかの Worker から呼ばれる Worker は、呼ぶ側を消してからでないと消せません。 */
const WORKER_ORDER = ['monitor', 'api', 'auth', 'audit', 'state']

/** ホスト名の宛先を決める DNS レコードの種類です。カスタムドメインが作るのは、この種類のレコードだけです。同じ名前の TXT などは、利用者が別の用途で足したものです。 */
const ADDRESS_TYPES = ['A', 'AAAA', 'CNAME']

/** すでに消えたか、消えていく途中の証明書の状態です。 */
const DELETED_PACKS = ['deleted', 'pending_deletion']

/** WAF のルールを置くフェーズです。 */
const PHASES = ['http_request_firewall_custom', 'http_ratelimit']

/**
 * 1 つの対象をどう扱うかを決めます。
 *
 * entry は記録、live は Cloudflare にある今のもの、complete は記録がそろっているかどうかです。
 * evidence は、記録がなくても setup.sh が作ったと分かる手がかりがあるかどうかです。
 * include は、記録がそろっていないときに、setup.sh が作ったものとして扱うかどうかです。
 */
export function decide({ entry, live, complete = false, evidence = false, include = false }) {
  if (!live) return { action: 'none' }
  // ID が違うものは、setup.sh が作ったものが消されたあとに、別に作られたものです。
  if (entry?.id && live.id && entry.id !== live.id) return { action: 'keep', reason: KEEP_REASONS.replaced }
  if (entry?.origin === 'created') return { action: 'delete' }
  if (entry?.origin === 'changed') return { action: 'revert' }
  if (entry?.origin === 'found') return { action: 'keep', reason: KEEP_REASONS.found }
  if (entry?.origin === 'kept') return include ? { action: 'delete' } : { action: 'keep', reason: KEEP_REASONS.kept }
  if (evidence) return { action: 'delete' }
  if (complete) return { action: 'keep', reason: KEEP_REASONS.unrecorded }
  return include ? { action: 'delete' } : { action: 'ask' }
}

const unique = values => [...new Set(values.filter(Boolean))]

/** 「<ゾーン>/<名前>」の形の名前を、ゾーンと残りに分けます。 */
function splitZone(name) {
  const slash = name.indexOf('/')
  return [name.slice(0, slash), name.slice(slash + 1)]
}

/** ホスト名の証明書の、記録の名前です。ホスト名を付け直すと証明書も新しくなるので、ID も入れて、1 枚ずつ分けて記録します。 */
const certificateName = (hostKey, id) => (id ? `${hostKey} ${id}` : hostKey)

/** 証明書の記録の名前から、「<ゾーン>/<ホスト名>」の部分を取り出します。 */
const hostKeyOf = entry => entry.name.split(' ')[0]

/** Worker の役割（state、audit など）を、Worker の名前から求めます。 */
const roleOf = name => WORKER_ORDER.find(role => name.endsWith(`-${role}`)) ?? ''

/** 秘密鍵のファイルから、公開鍵を求めます。読めないファイルは無視します。 */
function publicKeyOf(file) {
  try {
    return createPublicKey(readFileSync(file)).export({ type: 'spki', format: 'pem' })
  } catch {
    return undefined
  }
}

/** 証明書の公開鍵を求めます。読めないときは undefined を返します。 */
function certificateKeyOf(pem) {
  try {
    return new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'pem' })
  } catch {
    return undefined
  }
}

/** setup.sh が作った、クライアント証明書の秘密鍵の公開鍵です。 */
function localKeys(stateDir) {
  if (!stateDir || !existsSync(stateDir)) return []
  return unique(readdirSync(stateDir).filter(name => /^(admin|app)-client\.key/.test(name)).map(name => publicKeyOf(join(stateDir, name))))
}

/**
 * 消すもの、元に戻すもの、残すものを調べます。
 *
 * request
 *   cf        { bin, cwd }。サインインしていないときは省きます
 *   account   操作するアカウントの ID
 *   stack     stack-info.mjs の結果
 *   state     state.json の内容
 *   stateDir  クライアント証明書の秘密鍵があるフォルダー
 *   steps     調べる手順。省くと、すべて調べます
 *   include   記録がないものも、setup.sh が作ったものとして扱うかどうか
 */
export async function plan(request, reader = request.cf && cfReader(request.cf)) {
  const { account = '', stack, state, stateDir, include = false } = request
  const offline = !reader
  // サインインせずに調べるときは、アカウントが 1 つしか記録されていなければ、その記録を使います。
  const recorded = recordedAccounts(state)
  const scope = account || (recorded.length === 1 ? recorded[0] : '')
  const complete = isComplete(state, scope)
  const entries = entriesOf(state, scope)
  const entriesFor = kind => entries.filter(entry => entry.kind === kind)
  const entryOf = (kind, name) => entries.find(entry => entry.kind === kind && entry.name === name)
  const workerNames = Object.fromEntries(WORKER_ORDER.map(role => [role, stack.names[role]]))
  const targets = []
  const problems = []

  /** 今の設定の名前を持つものは、記録がなければ、はじめて見つけたものとして調べます。 */
  const namesFor = (kind, names) => unique([...entriesFor(kind).map(entry => entry.name), ...names])

  /** 以前の setup.sh が残した記録です。作ったという記録がなくても、デプロイしたことが分かります。 */
  const deployedBefore = role => Boolean(state[`deploy.${role}`])
  const madeWorker = role => {
    const entry = entryOf('worker', workerNames[role])
    return entry ? entry.origin === 'created' : deployedBefore(role)
  }

  /**
   * 対象を 1 つ足します。
   *
   * detail の項目
   *   name      表示する名前
   *   commands  実行する操作。cf の引数の配列か、次のどれかです（destroy/20-cloudflare.sh の apply_target）
   *             ['empty', バケット]  バケットを空にする。['index', インデックス]  インデックスを消す。['vectors', インデックス]  setup.sh が足したベクトルだけを消す
   *   forget    消したあとに消す記録
   *   unset     消したあとに消す、作業の記録のキー（末尾が * なら、それより前が同じキーすべて）
   *   remember  実行する前に残す記録
   *   guide     コマンドで元に戻せないときに案内する文
   *   fresh     先に行った操作の影響を受けるので、実行する直前に調べ直すかどうか
   */
  function add(step, kind, key, decision, detail = {}) {
    if (decision.action === 'none') return
    const entry = entryOf(kind, key)
    targets.push({
      step,
      kind,
      key: keyOf(kind, key),
      name: detail.name ?? key,
      action: offline && !entry && decision.action !== 'keep' ? 'unknown' : decision.action,
      reason: decision.reason ?? '',
      createdAt: detail.createdAt ?? '',
      note: detail.note ?? '',
      commands: (detail.guide ? [] : (detail.commands ?? [])).map(args => (['empty', 'index', 'vectors'].includes(args[0]) ? args : ['cf', ...args])),
      forget: detail.forget ?? [[kind, key]],
      unset: detail.unset ?? [],
      remember: detail.remember ?? [],
      guide: detail.guide ?? '',
      fresh: detail.fresh ?? false,
      recorded: Boolean(entry),
    })
  }

  // ------------------------------------------------------------
  // Cloudflare の今の状態を読む関数。サインインしていないときは、記録にある ID だけを使います
  // ------------------------------------------------------------

  const stub = entry => ({ id: entry?.id ?? '' })

  /** 名前で探す種類の、今あるものを返します。 */
  async function findNamed(kind, name) {
    const entry = entryOf(kind, name)
    if (offline) return stub(entry)
    switch (kind) {
      case 'worker': {
        const row = (await reader.pages(100, 'workers', 'list')).find(candidate => candidate.name === name)
        return row && { createdAt: row.created_on ?? row.deployed_on }
      }
      case 'd1': {
        const row = (await reader.rows('d1', 'list', '--name', name)).find(candidate => candidate.name === name)
        return row && { id: row.uuid, createdAt: row.created_at }
      }
      case 'queue': {
        const row = (await reader.rows('queues', 'list', '--name', name)).find(candidate => candidate.queue_name === name)
        return row && { id: row.queue_id, createdAt: row.created_on }
      }
      case 'bucket': {
        const row = (await buckets(name)).find(candidate => candidate.name === name)
        return row && { id: name, createdAt: row.creation_date }
      }
      case 'index': {
        const row = (await reader.rows('vectorize', 'list')).find(candidate => candidate.name === name)
        return row && { createdAt: row.created_on }
      }
      case 'gateway': {
        const row = (await reader.rows('ai-gateway', 'gateways', 'list', '--search', name)).find(candidate => candidate.id === name)
        return row && { createdAt: row.created_at, row }
      }
      case 'widget': {
        const rows = await reader.rows('turnstile', 'widgets', 'list', '--per-page', '1000')
        const row = rows.find(candidate => entry?.id && candidate.sitekey === entry.id) ?? rows.find(candidate => candidate.name === name)
        return row && { id: row.sitekey, createdAt: row.created_on, row }
      }
      case 'address': {
        const rows = [...(await addresses('true')), ...(await addresses('false'))]
        const row = rows.find(candidate => candidate.email === name)
        return row && { id: row.id ?? row.tag, createdAt: row.created }
      }
      case 'spend-policy': {
        const rows = await reader.rows('billing', 'spend-policies', 'list')
        const row = rows.find(candidate => entry?.id && candidate.id === entry.id) ?? rows.find(candidate => candidate.name === name)
        return row && { id: row.id, row }
      }
      case 'budget-alert': {
        const rows = await reader.rows('alerting', 'policies', 'list')
        const row = rows.find(candidate => entry?.id && candidate.id === entry.id) ?? rows.find(candidate => candidate.alert_type === 'billing_budget_alert' && candidate.name === name)
        return row && { id: row.id, createdAt: row.created, row }
      }
      default:
        throw new Error(`調べ方が分からない種類です: ${kind}`)
    }
  }

  const addresses = verified => reader.pages(50, 'email-routing', 'addresses', 'list', '--verified', verified)

  /** R2 を使えるようにしていないアカウントでは、バケットの一覧が失敗します。バケットがないものとして扱います。 */
  async function buckets(name) {
    try {
      return await reader.rows('r2', 'buckets', 'list', '--name-contains', name, '--per-page', '1000')
    } catch (error) {
      if (error instanceof LookupError && /enable R2|10042/i.test(error.message)) return []
      throw error
    }
  }

  /** ゾーンの今の状態を返します。アカウントになければ undefined を返します。 */
  async function zoneOf(name) {
    if (!name) return undefined
    if (offline) return { id: name, name, status: '' }
    return (await reader.rows('zones', 'list', '--name', name)).find(zone => zone.name === name)
  }

  /** ゾーンの、そのフェーズのルールセットを返します。まだなければ undefined を返します。 */
  async function rulesetOf(zone, phase) {
    if (offline) return undefined
    try {
      return contentOf(await reader.read('rulesets', 'entrypoint', 'get', phase, '--zone', zone.id))
    } catch (error) {
      // ルールセットがないときも、このコマンドは失敗します。ほかの理由の失敗と取り違えないように、一覧でも確かめます。
      const rulesets = await reader.rows('rulesets', 'list', '--zone', zone.id, '--per-page', '50')
      if (rulesets.some(ruleset => ruleset.phase === phase && ruleset.kind === 'zone')) throw error
      return undefined
    }
  }

  const recordsNamed = async (zone, name) => (offline ? [] : (await reader.pages(1000, 'dns', 'records', 'list', '--zone', zone.id, '--name', name)).filter(record => record.name === name))

  /** 記録があるゾーンと、今の設定のゾーンです。 */
  const zonesFor = kinds => unique([...entries.filter(entry => kinds.includes(entry.kind)).map(entry => entry.zone), stack.zone])

  // ------------------------------------------------------------
  // 手順ごとに調べる
  // ------------------------------------------------------------

  /** Worker ごとの扱いを、消すと決めた Worker に付いているもの（カスタムドメイン、キューの受け手の登録）と一緒に返します。 */
  async function workersToDelete() {
    const names = namesFor('worker', Object.values(workerNames))
    const rank = name => WORKER_ORDER.indexOf(roleOf(name))
    const found = await Promise.all(
      names
        .toSorted((left, right) => rank(left) - rank(right))
        .map(async name => {
          const live = await findNamed('worker', name)
          const evidence = name === workerNames[roleOf(name)] && deployedBefore(roleOf(name))
          const decision = decide({ entry: entryOf('worker', name), live, complete, evidence, include })
          if (offline || decision.action !== 'delete') return { name, live, decision, references: {} }
          return { name, live, decision, references: contentOf(await reader.read('workers', 'get', name))?.references ?? {} }
        }),
    )
    return found
  }

  /** はじめからあった Worker を、デプロイする前の状態に戻す操作です。ホスト名と定期実行はバージョンに含まれず、cf には外すコマンドがありません。 */
  function restoreWorker(name) {
    const versions = entryOf('worker', name)?.before?.versions ?? []
    return [
      `Worker ${name} は、setup.sh を使う前からありました。次の順に操作して、setup.sh がデプロイする前の状態に戻します。`,
      '  1. https://dash.cloudflare.com/?to=/:account/workers-and-pages でこの Worker の Settings を開き、setup.sh が付けたホスト名（Domains & Routes）と定期実行（Cron Triggers）を外します。',
      ...(['auth', 'api'].includes(roleOf(name)) ? ['     ホスト名を外しても、その証明書は残ります。https://dash.cloudflare.com/?to=/:account/:zone/ssl-tls/edge-certificates で消します。'] : []),
      versions.length > 0
        ? `  2. 次のコマンドで、前のバージョンに戻します: cf workers deployments create --worker ${name} --strategy percentage --versions '${JSON.stringify(versions)}' --bypass-deployment-checks`
        : '  2. 前のソースコードから、デプロイし直します。前のバージョンは、作業の記録にありません。',
      '  この Worker が呼び出している Worker は、戻すまで消せません。残っていれば、戻したあとに destroy.sh をもう一度実行すると消します。',
    ].join('\n')
  }

  const inspectors = {
    async workers() {
      for (const { name, live, decision, references } of await workersToDelete()) {
        const remember = []
        for (const domain of references.domains ?? []) {
          remember.push(['created', 'cert-pack', certificateName(`${domain.zone_name}/${domain.hostname}`, domain.certificate_id), domain.certificate_id ?? ''])
          const zone = await zoneOf(domain.zone_name)
          for (const record of zone ? await recordsNamed(zone, domain.hostname) : []) {
            if (!ADDRESS_TYPES.includes(record.type)) continue
            remember.push(['created', 'dns', `${domain.zone_name}/${record.type} ${record.name} ${record.id}`, record.id])
          }
        }
        add('workers', 'worker', name, decision, {
          createdAt: live?.createdAt,
          remember,
          // キューの受け手になっている Worker は、受け手の登録を外してから消します。
          commands: [
            ...(references.queues ?? []).map(queue => ['queues', 'consumers', 'delete', queue.queue_consumer_id, '--queue-id', queue.queue_id, '--force']),
            ['workers', 'delete', name, '--force'],
          ],
          unset: [`deploy.${roleOf(name)}`],
          guide: decision.action === 'revert' ? restoreWorker(name) : '',
        })
      }
    },

    // Worker のホスト名の DNS レコードと証明書です。
    // カスタムドメインを消しても、証明書は残ります。DNS レコードも、残っていれば消します。
    // 出典: https://developers.cloudflare.com/workers/configuration/routing/custom-domains/
    async hostnames() {
      const workers = await workersToDelete()
      const domains = workers.flatMap(({ decision, references }) => (decision.action === 'delete' ? (references.domains ?? []) : []))
      const attached = new Map(domains.map(domain => [`${domain.zone_name}/${domain.hostname}`, domain.certificate_id ?? '']))
      // 途中で止まった実行や、手で消した Worker の証明書も、ホスト名から探します。
      const configured = [['auth', [stack.authHost, stack.authMtlsHost]], ['api', [stack.apiHost, stack.apiMtlsHost]]].flatMap(([role, hosts]) => (madeWorker(role) && stack.zone ? hosts.filter(Boolean).map(host => `${stack.zone}/${host}`) : []))

      for (const key of unique([...attached.keys(), ...entriesFor('cert-pack').map(hostKeyOf), ...configured])) {
        const [zoneName, host] = splitZone(key)
        const zone = await zoneOf(zoneName)
        if (!zone) continue
        for (const entry of entriesFor('dns').filter(candidate => candidate.zone === zoneName && candidate.name.split(' ')[1] === host)) {
          const live = offline ? stub(entry) : (await recordsNamed(zone, host)).find(record => record.id === entry.id)
          add('hostnames', 'dns', entry.name, decide({ entry, live, complete }), {
            name: entry.name.slice(zoneName.length + 1).split(' ').slice(0, 2).join(' '),
            commands: [['dns', 'records', 'delete', entry.id ?? '', '--zone', zone.id, '--force']],
            fresh: true,
          })
        }
        const recorded = entriesFor('cert-pack').filter(entry => hostKeyOf(entry) === key)
        if (offline) {
          for (const entry of recorded) add('hostnames', 'cert-pack', entry.name, decide({ entry, live: {}, complete }), { name: host, commands: [['ssl', 'certificate-packs', 'delete', '<証明書の ID>', '--zone', zoneName, '--force']] })
          continue
        }
        const packs = await reader.pages(50, 'ssl', 'certificate-packs', 'list', '--zone', zone.id, '--status', 'all')
        // カスタムドメインの証明書は、そのホスト名だけのために作られます。ほかのホスト名にも使う証明書は、利用者のものです。
        const dedicated = packs
          .filter(({ type, hosts = [] }) => type !== 'universal' && hosts.includes(host) && hosts.every(name => name === host || name === zoneName))
          .map(({ id, type, status, certificates = [] }) => {
            const ids = [id, ...certificates.map(certificate => certificate.id)]
            return { id, type, status, entry: recorded.find(entry => ids.some(known => entry.name === certificateName(key, known))), inUse: ids.includes(attached.get(key)) }
          })
        // 自動で作られた証明書を、利用者が消して作り直していることもあります。
        // デプロイで付いた証明書が 1 枚も見つからなければ、残っている証明書がどちらなのかを決められないので、利用者に聞きます。
        // 出典: https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#certificates
        const identified = dedicated.some(({ entry, inUse }) => entry || inUse)
        for (const { id, type, status, entry, inUse } of dedicated) {
          // 自動で作られる証明書の種類は advanced です。ほかの種類の証明書は、利用者が登録したものです。
          if (DELETED_PACKS.includes(status) || (type !== 'advanced' && !entry && !inUse)) continue
          const decision = decide({ entry, live: {}, complete: complete && identified, evidence: inUse, include })
          const remove = ['ssl', 'certificate-packs', 'delete', id, '--zone', zone.id]
          if (decision.reason === KEEP_REASONS.unrecorded) decision.reason += `。不要なら、次のコマンドで消せます: cf ${remove.join(' ')}`
          if (decision.action === 'ask' && complete) decision.reason = 'デプロイで付いた証明書が見つからないので、あとから作り直されたものかもしれません'
          // 同じホスト名の証明書が何枚もあるときに、どれのことを聞いているのかが分かるように、ID も表示します。
          add('hostnames', 'cert-pack', entry?.name ?? certificateName(key, id), decision, { name: decision.action === 'ask' ? `${host} ${id}` : host, commands: [[...remove, '--force']] })
        }
      }
    },

    async mtls() {
      for (const zoneName of zonesFor(['mtls-host', 'client-cert'])) {
        const zone = await zoneOf(zoneName)
        if (!zone) continue

        const listed = offline ? undefined : (contentOf(await reader.read('ssl', 'certificate-authorities', 'hostname-associations', 'get', '--zone', zone.id))?.hostnames ?? [])
        const stackHosts = zoneName === stack.zone ? [stack.authMtlsHost, stack.apiMtlsHost].filter(Boolean) : []
        const hosts = namesFor('mtls-host', stackHosts.map(host => `${zoneName}/${host}`))
          .map(splitZone)
          .filter(([ofZone]) => ofZone === zoneName)
          .map(([, host]) => host)
        const removed = []
        for (const host of hosts) {
          const key = `${zoneName}/${host}`
          const role = host === stack.authMtlsHost ? 'auth' : 'api'
          const live = offline ? {} : listed.includes(host) ? {} : undefined
          const decision = decide({ entry: entryOf('mtls-host', key), live, complete, evidence: !complete && madeWorker(role), include })
          if (decision.action === 'delete') removed.push(host)
          else add('mtls', 'mtls-host', key, decision, { name: host })
        }
        if (removed.length > 0) {
          // この操作は、ホスト名の一覧をまるごと置き換えます。ほかのホスト名は残します。
          const body = JSON.stringify({ hostnames: (listed ?? []).filter(host => !removed.includes(host)) })
          const keys = removed.map(host => `${zoneName}/${host}`)
          add('mtls', 'mtls-host', keys[0], { action: 'delete' }, {
            name: removed.join('、'),
            commands: [['ssl', 'certificate-authorities', 'hostname-associations', 'update', '--zone', zone.id, '--body', offline ? '<残すホスト名の一覧>' : body]],
            forget: keys.map(key => ['mtls-host', key]),
          })
        }

        const stateIds = ['mtls', 'mtls.app'].map(prefix => [state[`${prefix}.certificateId`], prefix]).filter(([id]) => id)
        const keys = localKeys(stateDir)
        const ofZone = entriesFor('client-cert').filter(entry => entry.zone === zoneName)
        if (offline) {
          for (const entry of ofZone) add('mtls', 'client-cert', entry.name, decide({ entry, live: stub(entry) }), { name: entry.id, commands: [['ssl', 'client-certificates', 'delete', entry.id, '--zone', zoneName, '--force']] })
          continue
        }
        const certificates = await reader.pages(50, 'ssl', 'client-certificates', 'list', '--zone', zone.id, '--status', 'all')
        for (const certificate of certificates) {
          // 失効した証明書は、消せずに一覧に残ります。失効していないものだけを対象にします。
          if (/revo/i.test(certificate.status ?? '')) continue
          const key = `${zoneName}/${certificate.id}`
          const prefix = stateIds.find(([id]) => id === certificate.id)?.[1]
          const entry = entryOf('client-cert', key)
          const evidence = Boolean(prefix) || (certificate.certificate !== undefined && keys.includes(certificateKeyOf(certificate.certificate)))
          // ほかの証明書は、ほかの用途で利用者が作ったものです。一覧には出しません。
          if (!entry && !evidence) continue
          add('mtls', 'client-cert', key, decide({ entry, live: { id: certificate.id }, complete, evidence }), {
            name: certificate.id,
            commands: [['ssl', 'client-certificates', 'delete', certificate.id, '--zone', zone.id, '--force']],
            unset: prefix ? [`${prefix}.certificateId`, `${prefix}.expiresOn`] : [],
          })
        }
      }
    },

    async waf() {
      const desired = [...customRules(stack), ...rateLimitRules(stack)]
      for (const zoneName of zonesFor(['rule', 'ruleset'])) {
        const zone = await zoneOf(zoneName)
        if (!zone) continue
        const refs = unique([...entriesFor('rule').filter(entry => entry.zone === zoneName).map(entry => splitZone(entry.name)[1]), ...(zoneName === stack.zone ? desired.map(rule => rule.ref) : [])])
        if (offline) {
          for (const ref of refs) {
            const entry = entryOf('rule', `${zoneName}/${ref}`)
            add('waf', 'rule', `${zoneName}/${ref}`, decide({ entry, live: stub(entry) }), { name: ref, commands: [['rulesets', 'rules', 'delete', '<ルールの ID>', '--ruleset-id', '<ルールセットの ID>', '--zone', zoneName, '--force']] })
          }
          continue
        }
        for (const phase of PHASES) {
          const ruleset = await rulesetOf(zone, phase)
          if (!ruleset) continue
          const remaining = new Set(ruleset.rules ?? [])
          for (const ref of refs) {
            const key = `${zoneName}/${ref}`
            const entry = entryOf('rule', key)
            const description = desired.find(rule => rule.ref === ref)?.description
            // ref が保存されないことがあるので、説明が同じルールも同じものとして扱います（rules.mjs の planRules と同じ決め方です）。
            const rule = (ruleset.rules ?? []).find(candidate => candidate.ref === ref) ?? (ruleset.rules ?? []).find(candidate => description !== undefined && candidate.description === description)
            if (!rule) continue
            // ルールの名前には、この構成の名前が付いています。記録がなくても、setup.sh が作ったものと分かります。
            const decision = decide({ entry: entry && { ...entry, id: undefined }, live: { id: rule.id }, complete, evidence: true })
            const revert = decision.action === 'revert'
            const { id: _id, ...before } = entry?.before ?? {}
            if (decision.action === 'delete') remaining.delete(rule)
            add('waf', 'rule', key, decision, {
              name: rule.description || ref,
              commands: revert
                ? [['rulesets', 'rules', 'update', rule.id, '--ruleset-id', ruleset.id, '--zone', zone.id, '--body', JSON.stringify(before)]]
                : [['rulesets', 'rules', 'delete', rule.id, '--ruleset-id', ruleset.id, '--zone', zone.id, '--force']],
            })
          }
          const key = `${zoneName}/${phase}`
          if (entryOf('ruleset', key)?.origin === 'created' && remaining.size === 0) {
            add('waf', 'ruleset', key, { action: 'delete' }, { name: ruleset.name || phase, commands: [['rulesets', 'delete', ruleset.id, '--zone', zone.id, '--force']], fresh: true })
          }
          const emergency = emergencyRule(stack)
          const stopRule = (ruleset.rules ?? []).find(rule => rule.ref === emergency.ref || rule.description === emergency.description)
          if (stopRule) add('waf', 'rule', `${zoneName}/${emergency.ref}`, { action: 'keep', reason: '受付を止めるために利用者が作ったルールです' }, { name: stopRule.description || emergency.ref })
        }
      }
    },

    async queues() {
      const { auditQueue, auditDeadLetterQueue, controlQueue } = stack.names
      const keys = { [auditQueue]: 'queue.audit', [auditDeadLetterQueue]: 'queue.auditDlq', [controlQueue]: 'queue.control' }
      for (const name of namesFor('queue', Object.keys(keys))) {
        const live = await findNamed('queue', name)
        add('queues', 'queue', name, decide({ entry: entryOf('queue', name), live, complete, include }), {
          createdAt: live?.createdAt,
          commands: [['queues', 'delete', live?.id || '<キューの ID>', '--force']],
          unset: keys[name] ? [keys[name]] : [],
        })
      }
    },

    async r2() {
      const names = namesFor('bucket', [stack.names.auditBucket])
      for (const name of names) {
        const live = await findNamed('bucket', name)
        const decision = decide({ entry: entryOf('bucket', name), live, complete, include })
        const rulesOf = async kind => (offline || !live ? [] : (contentOf(await reader.read('r2', 'buckets', kind, 'get', name))?.rules ?? []))
        const locks = await rulesOf('locks')
        add('r2', 'bucket', name, decision, {
          createdAt: live?.createdAt,
          // 消せないようにするルールがあると、バケットを空にできません。
          commands: [...(offline || locks.length > 0 ? [['r2', 'buckets', 'locks', 'delete', name, '--force']] : []), ['empty', name], ['r2', 'buckets', 'delete', name, '--force']],
          forget: [['bucket', name], ...entriesFor('bucket-rule').filter(entry => entry.name.startsWith(`${name}/`)).map(entry => ['bucket-rule', entry.name])],
          note: decision.action === 'keep' && deployedBefore('audit') ? 'Audit Worker が書いた監査記録も、バケットに残ります' : '',
        })
        if (decision.action !== 'keep') continue

        // はじめからあったバケットは残し、setup.sh が足したルールだけを外します。
        for (const entry of entriesFor('bucket-rule').filter(candidate => candidate.name.startsWith(`${name}/`))) {
          const [, kind, ruleId] = entry.name.split('/')
          const api = kind === 'lock' ? 'locks' : 'lifecycle'
          const rules = await rulesOf(api)
          const rule = rules.find(candidate => candidate.id === ruleId)
          const next = rules.flatMap(candidate => (candidate !== rule ? [candidate] : entry.origin === 'changed' ? [entry.before] : []))
          add('r2', 'bucket-rule', entry.name, decide({ entry, live: rule && {}, complete }), {
            name: `${name} の${kind === 'lock' ? '、監査記録を消せないようにするルール' : '、古い監査記録を消すルール'}`,
            commands: [api === 'locks' && next.length === 0 ? ['r2', 'buckets', 'locks', 'delete', name, '--force'] : ['r2', 'buckets', api, 'replace', name, '--force', '--body', JSON.stringify({ rules: next })]],
            fresh: true,
          })
        }
      }
    },

    async d1() {
      const { authDb, auditDb } = stack.names
      const keys = { [authDb]: ['d1.auth', 'client.*'], [auditDb]: ['d1.audit'] }
      for (const name of namesFor('d1', Object.keys(keys))) {
        const live = await findNamed('d1', name)
        const entry = entryOf('d1', name)
        const decision = decide({ entry, live, complete, include })
        const detail = { createdAt: live?.createdAt, commands: [['d1', 'delete', live?.id || '<データベースの ID>', '--force']], unset: keys[name] ?? [] }
        if (decision.action === 'revert') {
          // はじめからあったデータベースは残し、setup.sh が足したテーブルだけを消します。
          const added = offline ? [] : (await tablesOf(live.id)).filter(table => !(entry.before?.tables ?? []).includes(table))
          if (added.length === 0 && !offline) {
            add('d1', 'd1', name, { action: 'keep', reason: KEEP_REASONS.found }, detail)
            continue
          }
          const sql = ['PRAGMA defer_foreign_keys = on', ...added.map(table => `DROP TABLE IF EXISTS "${table.replaceAll('"', '""')}"`)].join('; ')
          Object.assign(detail, { name: `${name}（setup.sh が足したテーブルを消し、データベースは残します）`, commands: [['d1', 'query', live.id, '--body', JSON.stringify({ sql })]] })
        }
        add('d1', 'd1', name, decision, detail)
      }
    },

    async vectorize() {
      // インデックスの世代を切り替えたあとの、前の世代の名前は、資料を登録した記録から分かります。
      const uploaded = Object.keys(state).map(key => /^vectorize\.(.+)\.sha256$/.exec(key)?.[1])
      for (const name of namesFor('index', [...stack.indexes.map(index => index.vectorize), ...uploaded])) {
        const live = await findNamed('index', name)
        const decision = decide({ entry: entryOf('index', name), live, complete, include })
        const revert = decision.action === 'revert'
        // はじめからあったインデックスは残し、setup.sh が足したベクトルだけを消します。
        const added = revert ? readAddedVectors(addedVectorsFile(stateDir, name)) : undefined
        add('vectorize', 'index', name, decision, {
          name: added ? `${name}（setup.sh が足したベクトル ${added.length} 件を消し、インデックスは残します）` : name,
          createdAt: live?.createdAt,
          commands: [[revert ? 'vectors' : 'index', name]],
          // clearing は、登録済みの資料の削除が途中で止まった記録です。残すと、次の setup.sh が、残したインデックスの中身をすべて消します。
          unset: [`vectorize.${name}.sha256`, `vectorize.${name}.clearing`],
          guide: revert && !added ? `Vectorize のインデックス ${name} は、setup.sh を使う前からあったので残します。setup.sh が足したベクトルの ID を残したファイルがないので、足したベクトルだけを選んで消せません。不要なら、100 件以下ずつ ID を指定して消してください（cf vectorize vectors bulk-delete --index-name ${name} --ids <ID>...）。` : '',
        })
      }
    },

    async 'ai-gateway'() {
      for (const name of namesFor('gateway', [stack.names.aiGateway])) {
        const live = await findNamed('gateway', name)
        const entry = entryOf('gateway', name)
        const decision = decide({ entry, live, complete, include })
        const { row = {} } = live ?? {}
        // 認証は、いちど有効にすると無効に戻せません（cf ai-gateway gateways update の説明による）。
        const body = JSON.stringify({ cache_invalidate_on_update: false, rate_limiting_interval: 0, rate_limiting_limit: 0, ...pick(row, ['cache_invalidate_on_update', 'rate_limiting_interval', 'rate_limiting_limit', 'rate_limiting_technique']), authentication: true, cache_ttl: entry?.before?.cache_ttl ?? 0, collect_logs: entry?.before?.collect_logs ?? false })
        const revert = decision.action === 'revert'
        add('ai-gateway', 'gateway', name, decision, {
          name: revert ? `${name}（キャッシュとログの設定を戻します${entry.before?.authentication ? '' : '。認証は、有効にしたあとで無効に戻せないので、有効のまま残ります'}）` : name,
          createdAt: live?.createdAt,
          commands: revert ? [['ai-gateway', 'gateways', 'update', name, '--body', body]] : [['ai-gateway', 'gateways', 'delete', name, '--force']],
        })
      }
    },

    async turnstile() {
      for (const name of namesFor('widget', [`${stack.prefix}-login`])) {
        const live = await findNamed('widget', name)
        const entry = entryOf('widget', name)
        const decision = decide({ entry, live, complete, include })
        const added = entry?.before?.added ?? ''
        const { row = {} } = live ?? {}
        const revert = decision.action === 'revert'
        const domains = (row.domains ?? []).filter(domain => domain !== added)
        add('turnstile', 'widget', name, decision, {
          name: revert ? `${name}（ホスト名から ${added} を外します）` : name,
          createdAt: live?.createdAt,
          commands: revert
            ? [['turnstile', 'widgets', 'update', live.id, '--body', JSON.stringify({ name: row.name, mode: row.mode, domains })]]
            : [['turnstile', 'widgets', 'delete', live?.id || '<サイトキー>', '--force']],
        })
      }
    },

    async email() {
      const from = stack.alertEmailFrom.split('@')[1] ?? ''
      const inZone = stack.zone && (from === stack.zone || from.endsWith(`.${stack.zone}`))
      for (const key of namesFor('sending-domain', inZone ? [`${stack.zone}/${from}`] : [])) {
        const [zoneName, domain] = splitZone(key)
        const zone = await zoneOf(zoneName)
        if (!zone) continue
        const entry = entryOf('sending-domain', key)
        const row = offline ? undefined : (await reader.rows('email-sending', 'subdomains', 'list', '--zone', zone.id)).find(candidate => candidate.name === domain && candidate.enabled !== false)
        const live = offline ? stub(entry) : row && { id: row.tag, createdAt: row.created }
        const decision = decide({ entry, live, complete, include })
        add('email', 'sending-domain', key, decision, { name: domain, createdAt: live?.createdAt, commands: [['email-sending', 'subdomains', 'delete', live?.id || '<ドメインの ID>', '--zone', zone.id, '--force']] })

        // 送信の登録を取り消しても、DMARC のレコードは残ります。setup.sh が足した記録がないときは、残すことを知らせます。
        // 出典: https://developers.cloudflare.com/email-service/configuration/domains/
        const policy = `_dmarc.${domain}`
        if (decision.action !== 'delete' || complete || entriesFor('dns').some(candidate => candidate.name.includes(` ${policy} `))) continue
        for (const record of await recordsNamed(zone, policy)) {
          add('email', 'dns', `${zoneName}/${record.type} ${policy} ${record.id}`, { action: 'keep', reason: `setup.sh が足したのか、はじめからあったのかを、作業の記録から決められません。不要なら、次のコマンドで消せます: cf dns records delete ${record.id} --zone ${zone.id}` }, { name: `${record.type} ${policy}` })
        }
      }

      const hosts = [...entriesFor('cert-pack').map(entry => splitZone(hostKeyOf(entry))[1]), stack.authHost, stack.authMtlsHost, stack.apiHost, stack.apiMtlsHost]
      for (const entry of entriesFor('dns')) {
        const [type, name] = splitZone(entry.name)[1].split(' ')
        if (hosts.includes(name)) continue
        const zone = await zoneOf(entry.zone)
        if (!zone) continue
        const live = offline ? stub(entry) : (await recordsNamed(zone, name)).find(record => record.id === entry.id)
        const domain = entriesFor('sending-domain').find(candidate => candidate.zone === entry.zone && (name === splitZone(candidate.name)[1] || name.endsWith(`.${splitZone(candidate.name)[1]}`)))
        const decision = decide({ entry, live, complete })
        // はじめから登録されていたドメインのレコードは、Email Service が管理しています。cf では消せないので、案内だけをします。
        const managed = domain?.origin === 'found' && decision.action === 'delete'
        add('email', 'dns', entry.name, managed ? { action: 'revert' } : decision, {
          name: `${type} ${name}`,
          commands: [['dns', 'records', 'delete', entry.id ?? '', '--zone', zone.id, '--force']],
          fresh: true,
          guide: managed ? `送信元のドメイン ${splitZone(domain.name)[1]} は、setup.sh を使う前から登録されていたので残します。setup.sh が足した DNS レコード（${type} ${name}）も、メールの送信に使われているので残します。不要なら、DNS の画面で消してください。` : '',
        })
      }

      for (const email of namesFor('address', [stack.alertEmailTo])) {
        const live = await findNamed('address', email)
        add('email', 'address', email, decide({ entry: entryOf('address', email), live, complete, include }), { createdAt: live?.createdAt, commands: [['email-routing', 'addresses', 'delete', live?.id || '<宛先の ID>', '--force']] })
      }
    },

    async spend() {
      const ours = name => name.startsWith(`${stack.prefix}: `)
      for (const name of namesFor('spend-policy', ['Workers', 'Durable Objects'].map(product => `${stack.prefix}: ${product} の利用額の通知`))) {
        const live = await findNamed('spend-policy', name)
        const entry = entryOf('spend-policy', name)
        const decision = decide({ entry, live, complete, evidence: ours(name) })
        const version = String(live?.row?.version ?? '')
        const { before = {} } = entry ?? {}
        add('spend', 'spend-policy', name, decision, {
          commands:
            decision.action === 'revert'
              ? [['billing', 'spend-policies', 'update', live.id, '--if-match', version, '--name', name, '--product-id', String(before.product_id), '--enabled', String(before.enabled), '--threshold-cents', String(before.threshold_cents), '--action', String(before.action), ...(before.notification_email ? ['--notification-email', before.notification_email] : [])]]
              : [['billing', 'spend-policies', 'delete', live?.id || '<通知の ID>', '--if-match', version || '<バージョン>', '--force']],
        })
      }
      for (const name of namesFor('budget-alert', [`${stack.prefix}: アカウント全体の利用額の通知`])) {
        const live = await findNamed('budget-alert', name)
        const entry = entryOf('budget-alert', name)
        const decision = decide({ entry, live, complete, evidence: ours(name) })
        add('spend', 'budget-alert', name, decision, {
          createdAt: live?.createdAt,
          commands: decision.action === 'revert' ? [['alerting', 'policies', 'update', live.id, '--body', JSON.stringify(entry.before)]] : [['alerting', 'policies', 'delete', live?.id || '<通知の ID>', '--force']],
        })
      }
    },

    async zone() {
      for (const name of namesFor('zone', [stack.zone])) {
        const entry = entryOf('zone', name)
        const zone = await zoneOf(name)
        const live = offline ? stub(entry) : zone && { id: zone.id, createdAt: zone.created_on }
        // ゾーンを消すと、利用者の DNS レコードも消えます。setup.sh が追加した記録がないゾーンは、答えを聞かずに残します。
        const decision = entry || !live ? decide({ entry, live, complete }) : { action: 'keep', reason: complete ? KEEP_REASONS.found : 'setup.sh が追加したのかどうかが、作業の記録から分かりません' }
        add('zone', 'zone', name, decision, { createdAt: live?.createdAt, note: zone?.status ?? '', commands: [['zones', 'delete', '--zone', live?.id || name, '--force']] })
      }
    },
  }

  /** データベースにあるテーブルの名前です。SQLite と D1 が内部で使うテーブルは除きます。 */
  async function tablesOf(databaseId) {
    const [result] = [].concat(contentOf(await reader.read('d1', 'query', databaseId, '--body', JSON.stringify({ sql: "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name" }))))
    return (result?.results ?? []).map(row => row.name).filter(name => !/^(sqlite_|_cf_)/.test(name))
  }

  const steps = Object.keys(inspectors).filter(step => !request.steps || request.steps.includes(step))
  await Promise.all(
    steps.map(async step => {
      try {
        await inspectors[step]()
      } catch (error) {
        if (!(error instanceof LookupError)) throw error
        problems.push({ step, command: `cf ${error.args.join(' ')}`, message: error.message })
      }
    }),
  )

  const order = step => Object.keys(inspectors).indexOf(step)
  const present = new Set(targets.flatMap(target => target.forget.map(entry => keyOf(...entry))))
  return {
    complete,
    // 手順は同時に調べるので、終わった順に入っています。手順の順に並べ直します。
    targets: targets.toSorted((left, right) => order(left.step) - order(right.step)),
    problems: problems.toSorted((left, right) => order(left.step) - order(right.step)),
    // Worker と一緒に消えた DNS レコードや、利用者がダッシュボードで消したものです。すべての手順を、失敗せずに調べたときだけ使えます。
    gone: entries.filter(entry => ['created', 'changed'].includes(entry.origin) && !present.has(keyOf(entry.kind, entry.name))).map(({ kind, name }) => [kind, name]),
    // ほかのアカウントで作ったものは、今回の実行では消せません。
    otherAccounts: recordedAccounts(state)
      .filter(id => id !== scope)
      .map(id => ({ id, count: entriesOf(state, id).filter(entry => entry.origin === 'created' || entry.origin === 'changed').length }))
      .filter(({ count }) => count > 0),
  }
}

const pick = (object, names) => Object.fromEntries(names.filter(name => object[name] !== undefined).map(name => [name, object[name]]))

/** 日時を、日本時間に直さずに、分までの短い形で表します。 */
const shortTime = value => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) ? `${value.slice(0, 10)} ${value.slice(11, 16)} UTC` : value)

/** まとまりごとの一覧を、表示する行にします。消すものは種類ごとに 1 行にまとめ、残すものは理由と一緒に 1 行ずつ出します。 */
export function describe({ targets }, action) {
  const wanted = targets.filter(target => target.action === action)
  if (action === 'delete' || action === 'unknown') {
    return Object.entries(GROUPS).flatMap(([kind, title]) => {
      const names = unique(wanted.filter(target => target.kind === kind).map(target => target.name))
      return names.length === 0 ? [] : [`${title}: ${names.join('、')}`]
    })
  }
  return wanted.map(({ kind, name, reason, createdAt, note, guide }) => {
    const details = [guide && 'コマンドでは戻せないので、あとで操作を案内します', reason, kind !== 'zone' && note, action === 'ask' && createdAt && `作成日時: ${shortTime(createdAt)}`].filter(Boolean)
    return `${GROUPS[kind]}: ${name}${details.length > 0 ? `（${details.join('。')}）` : ''}`
  })
}

/** 消すと失われるデータを、利用者が確かめる前に知らせる文にします。 */
export function losses({ targets }) {
  const names = (kind, isWanted = () => true) => targets.filter(target => target.action === 'delete' && target.kind === kind && isWanted(target.name)).map(target => target.name)
  const audit = [...names('bucket').map(name => `R2 バケット ${name}`), ...names('d1', name => name.endsWith('-audit')).map(name => `D1 データベース ${name}`)]
  const auth = names('d1', name => !name.endsWith('-audit'))
  const state = names('worker', name => name.endsWith('-state'))
  return [
    audit.length > 0 && `監査記録（${audit.join('、')}）。365 日のあいだ消せないようにするルールも外します`,
    auth.length > 0 && `登録した利用者とクライアント、発行したトークンの記録（D1 データベース ${auth.join('、')}）`,
    state.length > 0 && `利用量の記録と、受付を止めている状態（Worker ${state.join('、')} の Durable Objects）`,
    names('index').length > 0 && `資料のベクトル（Vectorize のインデックス ${names('index').join('、')}）`,
    names('gateway').length > 0 && `AI Gateway ${names('gateway').join('、')} のログと設定`,
    names('zone').length > 0 && `ゾーン ${names('zone').join('、')} の DNS レコードと設定`,
  ].filter(Boolean)
}

/** NUL 区切りの出力です。bash の read -d '' で、改行や空白を含む値もそのまま受け取れます。 */
const printFields = fields => process.stdout.write(fields.map(field => `${field}\0`).join(''))

/** 可変長の記録を、項目の数を先頭に付けて出力します。 */
const printRecords = records => printFields(records.flatMap(record => [String(record.length), ...record]))

/** 1 つの対象を消すか、元に戻したあとに、作業の記録を書き直す操作です。 */
const settled = ({ kind, action, forget, unset }) => [
  ...forget.map(entry => ['forget', ...entry]),
  // 元に戻したものは、はじめからあったものとして記録し直します。もう一度実行しても、消さないようにするためです。
  ...(action === 'revert' && kind !== 'bucket-rule' ? forget.map(entry => ['record', 'found', ...entry]) : []),
  ...(unset.length > 0 ? [['unset', ...unset]] : []),
]

async function main() {
  const [command, file, ...rest] = process.argv.slice(2)
  if (command === 'plan') {
    const { stateFile, ...request } = JSON.parse(readFileSync(0, 'utf8'))
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}
    writeFileSync(file, JSON.stringify(await plan({ ...request, state })))
    return
  }
  const found = JSON.parse(readFileSync(file, 'utf8'))
  if (command === 'show') {
    process.stdout.write(describe(found, rest[0]).map(line => `${line}\n`).join(''))
  } else if (command === 'keys') {
    const [step, ...actions] = rest
    printFields(found.targets.filter(target => (step === 'all' || target.step === step) && actions.includes(target.action) && !target.guide).map(target => target.key))
  } else if (command === 'label') {
    const target = found.targets.find(candidate => candidate.key === rest[0])
    process.stdout.write(target ? labelOf(target) : '')
  } else if (command === 'unrecorded') {
    // 消すものを決める手がかりには、先に消すもの（Worker など）の記録も使います。先に記録しておくと、途中で手がかりが消えても、最後まで消せます。
    printFields(found.targets.filter(target => target.action === 'delete' && !target.recorded).flatMap(target => target.forget.flat()))
  } else if (command === 'gone') {
    printFields(found.gone.flat())
  } else if (command === 'guides') {
    process.stdout.write(found.targets.filter(target => target.guide).map(target => `${target.guide}\n`).join(''))
  } else if (command === 'losses') {
    process.stdout.write(losses(found).map(line => `${line}\n`).join(''))
  } else if (command === 'target') {
    const target = found.targets.find(candidate => candidate.key === rest[0])
    if (!target) return
    printRecords([
      ['target', target.action, labelOf(target), target.fresh ? 'fresh' : ''],
      ...target.remember.map(entry => ['record', ...entry]),
      ...target.commands,
      ...(target.guide ? [] : settled(target)),
    ])
  } else if (command === 'guided') {
    printRecords(found.targets.filter(target => target.guide).flatMap(settled))
  } else if (command === 'problems') {
    printRecords(found.problems.filter(problem => rest[0] === 'all' || problem.step === rest[0]).map(({ command: failed, message }) => [failed, message]))
  } else if (command === 'accounts') {
    printRecords(found.otherAccounts.map(({ id, count }) => [id, String(count)]))
  } else {
    throw new Error('使い方は、このファイルの先頭のコメントにあります。')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
