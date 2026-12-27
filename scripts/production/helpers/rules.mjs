// ゾーンに置く WAF のカスタムルールと、レート制限ルールを組み立てます。
//
// ゾーンは Free プランを前提にしています。
// カスタムルールは 5 件まで、正規表現は使えず、レート制限ルールは 1 件までです。
// そのため、カスタムルールは 4 件にまとめ、残りの 1 件は緊急停止に使えるように空けておきます。
// 出典: https://developers.cloudflare.com/waf/custom-rules/ と https://developers.cloudflare.com/waf/rate-limiting-rules/
//
//   node rules.mjs desired <custom|ratelimit|emergency>   標準入力: stack-info.mjs の JSON。置くルールを出力します
//   node rules.mjs plan <custom|ratelimit>                標準入力: {"stack": ..., "existing": 今のルールセットか null}
//                                                         足すルールと書き換えるルールを出力します

/** 認可サーバーが応答するパスです。これ以外のパスは、WAF が拒否します。 */
const AUTH_PATHS = [
  '/authorize',
  '/login',
  '/consent',
  '/token',
  '/revoke',
  '/par',
  '/userinfo',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-authorization-server',
  '/.well-known/jwks.json',
]
/**
 * クライアント証明書を求めるホストで、認可サーバーが POST に応答するパスです。
 * クライアントが直接呼ぶエンドポイントだけを置きます。認可コードフローのクライアントも証明書を使えるように、PAR と UserInfo も入れています。
 */
const AUTH_MTLS_POST_PATHS = ['/token', '/revoke', '/par', '/userinfo']
/** 同じホストで、GET にも応答するパスです。 */
const AUTH_MTLS_GET_PATH = '/userinfo'
/**
 * 1 つの IP アドレスからの回数を数えるパスです。この構成が応答するすべてのパスを数えます。
 * Free プランの式で使える項目はパスだけで、ホスト名を書けません。そのため、対象はパスの一覧で決めます。
 */
const RATE_LIMITED_PATHS = [...AUTH_PATHS, '/rag']

/** Free プランのゾーンに置けるカスタムルールの数です。 */
export const FREE_CUSTOM_RULE_LIMIT = 5

const quote = value => `"${value}"`
const setOf = values => `{${values.map(quote).join(' ')}}`

/** ルールを見分ける名前（ref）です。もう一度実行したときに、この名前で同じルールを探して書き換えます。 */
function refOf(stack, name) {
  return `${stack.prefix.replace(/[^A-Za-z0-9]/g, '_')}_${name}`
}

/** カスタムルールです。mTLS を使わない構成では、クライアント証明書を求めるホストのルールを作りません。 */
export function customRules(stack) {
  const rules = []
  const block = (name, description, expression) => rules.push({ ref: refOf(stack, name), description, expression, action: 'block', enabled: true })

  if (stack.mtls) {
    block(
      'api_paths',
      `${stack.prefix}: API は POST /rag だけを受け付ける`,
      `(http.host in ${setOf([stack.apiHost, stack.apiMtlsHost])} and not (http.request.uri.path eq "/rag" and (http.request.method eq "POST" or (http.host eq ${quote(stack.apiHost)} and http.request.method eq "OPTIONS"))))`,
    )
  } else {
    block(
      'api_paths',
      `${stack.prefix}: API は POST /rag だけを受け付ける`,
      `(http.host eq ${quote(stack.apiHost)} and not (http.request.uri.path eq "/rag" and http.request.method in ${setOf(['POST', 'OPTIONS'])}))`,
    )
  }
  block(
    'auth_paths',
    `${stack.prefix}: 認可サーバーは決めたパスとメソッドだけを受け付ける`,
    `(http.host eq ${quote(stack.authHost)} and (not http.request.uri.path in ${setOf(AUTH_PATHS)} or not http.request.method in ${setOf(['GET', 'POST', 'OPTIONS'])}))`,
  )
  if (stack.mtls) {
    block(
      'auth_mtls_paths',
      `${stack.prefix}: 証明書を求める認可サーバーは決めたパスとメソッドだけを受け付ける`,
      `(http.host eq ${quote(stack.authMtlsHost)} and not ((http.request.method eq "POST" and http.request.uri.path in ${setOf(AUTH_MTLS_POST_PATHS)}) or (http.request.method eq "GET" and http.request.uri.path eq ${quote(AUTH_MTLS_GET_PATH)})))`,
    )
    // 失効した証明書でも cert_verified は true になるので、cert_revoked も確かめます。
    block(
      'mtls_certificate',
      `${stack.prefix}: 証明書を求めるホストは有効なクライアント証明書だけを受け付ける`,
      `(http.host in ${setOf([stack.authMtlsHost, stack.apiMtlsHost])} and (not cf.tls_client_auth.cert_verified or cf.tls_client_auth.cert_revoked))`,
    )
  }
  return rules
}

/** レート制限ルールです。同じ IP アドレスから 10 秒に 50 回を超えたら、10 秒のあいだ拒否します。 */
export function rateLimitRules(stack) {
  return [
    {
      ref: refOf(stack, 'rate_limit'),
      description: `${stack.prefix}: 同じ IP アドレスから 10 秒に 50 回を超えたら 10 秒拒否する`,
      expression: `(http.request.uri.path in ${setOf(RATE_LIMITED_PATHS)})`,
      action: 'block',
      ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 50, mitigation_timeout: 10 },
      enabled: true,
    },
  ]
}

/** 緊急停止のルールです。ふだんは作りません。空けておいた 1 件に、運用担当者が足します。 */
export function emergencyRule(stack) {
  const hosts = [stack.apiHost, stack.apiMtlsHost, stack.authHost, stack.authMtlsHost].filter(Boolean)
  return {
    ref: refOf(stack, 'emergency_stop'),
    description: `${stack.prefix}: 緊急停止（すべてのリクエストを拒否する）`,
    expression: `(http.host in ${setOf(hosts)})`,
    action: 'block',
    enabled: true,
  }
}

function sameRule(existing, desired) {
  if (existing.expression !== desired.expression || existing.action !== desired.action) return false
  if ((existing.description ?? '') !== desired.description || (existing.enabled ?? true) !== desired.enabled) return false
  if (!desired.ratelimit) return true
  const current = existing.ratelimit ?? {}
  const sameList = JSON.stringify([...(current.characteristics ?? [])].sort()) === JSON.stringify([...desired.ratelimit.characteristics].sort())
  return sameList && ['period', 'requests_per_period', 'mitigation_timeout'].every(key => current[key] === desired.ratelimit[key])
}

/**
 * 今のルールセットと比べて、足すルール、書き換えるルール、そのままのルールに分けます。ほかのルールには触れません。
 *
 * 同じルールは、ref で探します。Cloudflare が ref を保存しなかったときのために、説明（description）が同じルールも同じものとして扱います。
 * 説明の先頭には構成の名前が付くので、ほかのルールと重なりません。
 */
export function planRules(desired, existing) {
  const current = existing?.rules ?? []
  const plan = { rulesetId: existing?.id ?? '', create: [], update: [], unchanged: [], others: 0, total: 0 }
  const matched = new Set()
  for (const rule of desired) {
    const found = current.find(candidate => candidate.ref === rule.ref) ?? current.find(candidate => candidate.description === rule.description)
    if (found) matched.add(found)
    if (!found) plan.create.push(rule)
    else if (sameRule(found, rule)) plan.unchanged.push(rule.ref)
    else plan.update.push({ id: found.id, rule })
  }
  plan.others = current.filter(rule => !matched.has(rule)).length
  plan.total = current.length + plan.create.length
  return plan
}

function readStdin() {
  return new Promise(resolve => {
    let text = ''
    process.stdin.setEncoding('utf8').on('data', chunk => { text += chunk }).on('end', () => resolve(text))
  })
}

if (import.meta.main) {
  const [command, kind] = process.argv.slice(2)
  const input = JSON.parse(await readStdin())
  const rulesOf = stack => (kind === 'ratelimit' ? rateLimitRules(stack) : customRules(stack))
  if (command === 'desired' && kind === 'emergency') console.log(JSON.stringify(emergencyRule(input)))
  else if (command === 'desired') console.log(JSON.stringify(rulesOf(input)))
  else if (command === 'plan') console.log(JSON.stringify(planRules(rulesOf(input.stack), input.existing)))
  else {
    console.error('使い方は、このファイルの先頭のコメントにあります。')
    process.exit(1)
  }
}
