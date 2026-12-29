// setup.sh が作ったもの、変えたもの、はじめからあったものの記録を扱います。
//
// destroy.sh は、この記録を使って、setup.sh が作ったものを消し、変えたものを元に戻します。
// setup.sh が作っていないものは消しません。
//
// 記録は、作業の記録（state.json）の made に入ります。ファイルの読み書きは store.mjs が行います。
//
//   made: {
//     "local":              { "complete": true, "entries": { "<種類>:<名前>": { ... } } },
//     "<アカウントの ID>":  { "complete": true, "entries": { "<種類>:<名前>": { ... } } }
//   }
//
// 手元のものは local に、Cloudflare のものはアカウントの ID ごとに分けて記録します。
// complete は、setup.sh の最初の実行から記録がそろっているかどうかです。
// そろっていないときは、見つけたものが、はじめからあったのか、前の setup.sh が作ったのかを決められません。
//
// 1 件の記録の項目
//   kind、name  種類と名前。ゾーンの中に作るものは、名前の先頭にゾーンの名前を付けます（例: rule の "example.com/rag_api_paths"）
//   origin      created: setup.sh が作った
//               changed: はじめからあったものを、setup.sh が変えた。変える前の値を before に入れます
//               found:   はじめからあり、setup.sh は変えていない
//               kept:    destroy.sh の質問に、利用者が残すと答えた
//   id          Cloudflare が付けた ID
//   zone        ゾーンの中に作るものの、ゾーンの名前
//   at          はじめて記録した日時

export const ORIGINS = ['created', 'changed', 'found', 'kept']

/** 手元のものの種類です。Cloudflare のアカウントとは関係がないので、分けて記録します。 */
const LOCAL_KINDS = new Set(['tool', 'signin', 'deps', 'env-file', 'setting', 'data'])

/** ゾーンの中に作るものの種類です。名前の先頭に付いているゾーンの名前を、zone にも記録します。 */
const ZONE_KINDS = new Set(['zone', 'ruleset', 'rule', 'mtls-host', 'client-cert', 'cert-pack', 'sending-domain', 'dns'])

const LOCAL = 'local'

/** 記録を入れる範囲の名前を返します。 */
export function scopeOf(kind, account) {
  if (LOCAL_KINDS.has(kind)) return LOCAL
  if (!account) throw new Error(`${kind} を記録するには、アカウントの ID が必要です。`)
  return account
}

export const keyOf = (kind, name) => `${kind}:${name}`

/** その範囲の記録を、配列で返します。 */
export function entriesOf(state, scope) {
  return Object.values(state.made?.[scope]?.entries ?? {})
}

/** アカウントの ID のうち、Cloudflare のものの記録が残っているものを返します。 */
export function recordedAccounts(state) {
  return Object.keys(state.made ?? {}).filter(scope => scope !== LOCAL && entriesOf(state, scope).length > 0)
}

/** 記録が、setup.sh の最初の実行からそろっているかどうかを返します。 */
export function isComplete(state, scope) {
  return state.made?.[scope]?.complete === true
}

/** 記録を始めます。すでに始まっているときは、何も変えません。 */
export function beginMade(state, scope, complete) {
  if (state.made?.[scope]) return state
  return { ...state, made: { ...state.made, [scope]: { complete, entries: {} } } }
}

export function madeOf(state, account, kind, name) {
  return state.made?.[scopeOf(kind, account)]?.entries?.[keyOf(kind, name)]
}

/** 今の記録と、新しく分かったことから、残す記録を決めます。残さないときは undefined を返します。 */
function nextEntry(current, { origin, kind, name, id, before }, complete, now) {
  const zone = ZONE_KINDS.has(kind) ? name.split('/')[0] : ''
  const fresh = { kind, name, origin, ...(id && { id }), ...(zone && { zone }), ...(before !== undefined && { before }), at: now }
  if (origin === 'created') return current?.origin === 'created' ? { ...fresh, at: current.at } : fresh
  if (origin === 'kept') return fresh

  // 記録したものと ID が違うときは、記録したものが消され、別のものが同じ名前で作られています。
  const replaced = Boolean(current?.id && id && current.id !== id)
  if (current && !replaced) {
    const known = { ...current, ...(!current.id && id && { id }) }
    const unchanged = current.origin === 'found' || current.origin === 'kept'
    // 変える前の値は、最初に変えたときのものを残します。
    return origin === 'changed' && unchanged ? { ...known, origin, before } : known
  }
  return complete ? fresh : undefined
}

/**
 * 1 件を記録した、新しい state を返します。記録が変わらないときは、渡された state をそのまま返します。
 *
 * setup.sh が作ったという記録は、あとの実行で見つけただけのものとして書き換えません。
 */
export function recordMade(state, account, entry, now = new Date().toISOString()) {
  if (!ORIGINS.includes(entry.origin)) throw new Error(`記録の種類が分かりません: ${entry.origin}`)
  const scope = scopeOf(entry.kind, account)
  const key = keyOf(entry.kind, entry.name)
  const section = state.made?.[scope] ?? { complete: false, entries: {} }
  const current = section.entries[key]
  const next = nextEntry(current, entry, section.complete === true, now)
  if (JSON.stringify(next) === JSON.stringify(current)) return state
  const entries = { ...section.entries, [key]: next }
  if (next === undefined) delete entries[key]
  return { ...state, made: { ...state.made, [scope]: { ...section, entries } } }
}

/** 1 件の記録を消した、新しい state を返します。 */
export function forgetMade(state, account, kind, name) {
  const scope = scopeOf(kind, account)
  const key = keyOf(kind, name)
  if (!state.made?.[scope]?.entries?.[key]) return state
  const entries = { ...state.made[scope].entries }
  delete entries[key]
  return { ...state, made: { ...state.made, [scope]: { ...state.made[scope], entries } } }
}
