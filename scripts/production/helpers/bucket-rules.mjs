// R2 バケットの保持のルール（Bucket Lock）と、削除のルール（ライフサイクル）を組み立てます。
//
// Cloudflare の API は、ルールの一覧をまるごと置き換えます。
// そのため、今あるルールを読み、このスクリプトのルールだけを足すか書き換えた一覧を作ります。ほかのルールは残します。
//
// 使い方: node bucket-rules.mjs <lock|lifecycle> <ルールの ID> <秒数>
//   標準入力: 今の設定（cf r2 buckets locks get か lifecycle get の出力。なければ空）
//   標準出力: {"changed": 書き換えが必要か, "body": 送る本文}
import { readFileSync } from 'node:fs'

const [kind, id, secondsText] = process.argv.slice(2)
const seconds = Number(secondsText)
if (!['lock', 'lifecycle'].includes(kind) || !id || !Number.isSafeInteger(seconds) || seconds <= 0) {
  console.error('使い方: node bucket-rules.mjs <lock|lifecycle> <ルールの ID> <秒数>')
  process.exit(1)
}

/** 置くルールです。どちらも、バケットのすべてのオブジェクトを対象にします。 */
const desired =
  kind === 'lock'
    ? // オブジェクトを、作られてから決めた期間のあいだ、消すことも上書きすることもできないようにします。
      { id, enabled: true, prefix: '', condition: { type: 'Age', maxAgeSeconds: seconds } }
    : // オブジェクトを、作られてから決めた期間がたったら消します。
      { id, enabled: true, conditions: { prefix: '' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: seconds } } }

/** 今あるルールが、置くルールと同じ内容かどうかを返します。API が足す項目は比べません。 */
function matches(rule) {
  if (rule.enabled !== true) return false
  if (kind === 'lock') {
    return (rule.prefix ?? '') === '' && rule.condition?.type === 'Age' && rule.condition?.maxAgeSeconds === seconds
  }
  const condition = rule.deleteObjectsTransition?.condition
  return (rule.conditions?.prefix ?? '') === '' && condition?.type === 'Age' && condition?.maxAge === seconds
}

const input = readFileSync(0, 'utf8').trim()
const current = input === '' ? {} : JSON.parse(input)
const rules = Array.isArray(current?.rules) ? current.rules : []
const found = rules.find(rule => rule.id === id)
const changed = !found || !matches(found)
const merged = found ? rules.map(rule => (rule.id === id ? desired : rule)) : [...rules, desired]
console.log(JSON.stringify({ changed, body: { rules: changed ? merged : rules } }))
