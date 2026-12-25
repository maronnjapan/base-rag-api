// 認可サーバーの署名鍵を、止めずに入れ替えます。rotate-signing-key.sh が実行します。
//
// 入れ替えは 3 つの段階に分けます。段階ごとに、Worker をデプロイし直します。
//
//   node signing-rotation.mjs status   <secrets.json> <state.json>   鍵の一覧と、入れ替えの段階を出力します
//   node signing-rotation.mjs add      <secrets.json> <state.json>   新しい鍵を作って、末尾に足します
//   node signing-rotation.mjs promote  <secrets.json> <state.json>   足した鍵を先頭に移します
//   node signing-rotation.mjs retire   <secrets.json> <state.json>   前の鍵を外します
//   node signing-rotation.mjs deployed <secrets.json> <state.json>   今の段階のデプロイが済んだことを記録します
//
// 鍵の並びには意味があります。alg ごとに、いちばん前にある鍵が署名に使われ、後ろの鍵は公開されるだけです
// （workers/auth/src/oidc-provider/core/signing-key.ts）。
//
//   add     のあと: 署名は前の鍵のままです。API Worker と JWKS に、新しい公開鍵が配られます
//   promote のあと: 署名が新しい鍵に替わります。前の鍵で署名したトークンは、期限が切れるまで検証できます
//   retire  のあと: 前の鍵が、API Worker と JWKS から外れます
//
// 順を飛ばすと、発行したトークンを API Worker が検証できなくなります。そのため、次の 2 つを確かめます。
//   - promote は、add のデプロイが済んでから行う（API Worker が、新しい公開鍵を持っている）
//   - retire は、promote のデプロイから 10 分以上たってから行う（前の鍵で署名したトークンの期限が切れている）
//
// 秘密鍵は、画面にもコマンドの引数にも出しません。出力するのは、kid、alg、役割だけです。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { generateSigningJwks } from './signing-keys.mjs'

/** 署名鍵を入れるシークレットの名前です。 */
const SIGNING_JWKS = 'OIDC_SIGNING_JWKS'
/** 入れ替えの段階を書く、作業の記録のキーです。 */
const STATE_KEY = 'signingRotation'
/**
 * promote のデプロイから retire までに空ける時間です。
 * アクセストークンと ID トークンの有効期間は 5 分（workers/auth/src/app.tsx の ACCESS_TOKEN_SECONDS）なので、その 2 倍を待ちます。
 */
export const RETIRE_WAIT_MS = 10 * 60 * 1000

export class RotationError extends Error {}

/** alg ごとに、いちばん前にある鍵の kid を返します。この鍵が、署名に使われます。 */
function signingKids(keys) {
  const first = new Map()
  for (const key of keys) if (!first.has(key.alg)) first.set(key.alg, key.kid)
  return new Set(first.values())
}

/** 鍵の一覧を、公開してよい項目だけで返します。 */
export function describeKeys(jwks) {
  const signing = signingKids(jwks.keys)
  return jwks.keys.map(key => ({ kid: key.kid, alg: key.alg, role: signing.has(key.kid) ? 'signing' : 'published' }))
}

function requireKeys(jwks) {
  if (!Array.isArray(jwks?.keys) || jwks.keys.length === 0) throw new RotationError('署名鍵がまだありません。先に setup.sh を実行してください。')
  for (const key of jwks.keys) if (!key.kid || !key.alg) throw new RotationError('署名鍵に kid か alg がありません。')
}

/** 新しい鍵を末尾に足します。署名には、まだ前の鍵が使われます。 */
export function addKeys(jwks, rotation, generated) {
  requireKeys(jwks)
  if (rotation) throw new RotationError(`入れ替えの途中です（段階: ${rotation.phase}）。先に、続きの段階を実行してください。`)
  const known = new Set(jwks.keys.map(key => key.kid))
  if (generated.keys.some(key => known.has(key.kid))) throw new RotationError('作った鍵の kid が、今の鍵と重なりました。もう一度実行してください。')
  return {
    jwks: { keys: [...jwks.keys, ...generated.keys] },
    rotation: { phase: 'added', newKids: generated.keys.map(key => key.kid), oldKids: jwks.keys.map(key => key.kid) },
  }
}

/** 足した鍵を先頭に移します。新しいトークンは、新しい鍵で署名されます。 */
export function promoteKeys(jwks, rotation, { force = false } = {}) {
  requireKeys(jwks)
  if (rotation?.phase !== 'added') throw new RotationError('先に add を実行してください。')
  if (!rotation.deployedAt && !force) {
    throw new RotationError('add のあとのデプロイが、まだ済んでいません。API Worker に新しい公開鍵が届く前に署名鍵を替えると、発行したトークンを検証できなくなります。')
  }
  const fresh = jwks.keys.filter(key => rotation.newKids.includes(key.kid))
  if (fresh.length !== rotation.newKids.length) throw new RotationError('足した鍵が、保管ファイルに見つかりません。')
  const previous = jwks.keys.filter(key => !rotation.newKids.includes(key.kid))
  return { jwks: { keys: [...fresh, ...previous] }, rotation: { newKids: rotation.newKids, oldKids: rotation.oldKids, phase: 'promoted' } }
}

/** 前の鍵を外します。 */
export function retireKeys(jwks, rotation, { force = false, now = Date.now() } = {}) {
  requireKeys(jwks)
  if (rotation?.phase !== 'promoted') throw new RotationError('先に promote を実行してください。')
  if (!force) {
    if (!rotation.deployedAt) throw new RotationError('promote のあとのデプロイが、まだ済んでいません。')
    const waited = now - Date.parse(rotation.deployedAt)
    if (!(waited >= RETIRE_WAIT_MS)) {
      const minutes = Math.ceil((RETIRE_WAIT_MS - waited) / 60000)
      throw new RotationError(`前の鍵で署名したトークンが、まだ使われているかもしれません。あと ${minutes} 分待ってから、もう一度実行してください。`)
    }
  }
  const kept = jwks.keys.filter(key => !rotation.oldKids.includes(key.kid))
  // OpenID Connect は RS256 の鍵を必ず求めるので、外したあとに残っているかを確かめます。
  if (!kept.some(key => key.alg === 'RS256')) throw new RotationError('前の鍵を外すと、RS256 の鍵がなくなります。保管ファイルを確かめてください。')
  return { jwks: { keys: kept }, rotation: null }
}

/** 今の段階のデプロイが済んだことを記録します。 */
export function markDeployed(rotation, now = Date.now()) {
  if (!rotation) return null
  return { ...rotation, deployedAt: new Date(now).toISOString() }
}

function readJson(file) {
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // 下で、読めなかったことを知らせます。
  }
  throw new RotationError(`${file} を JSON として読めません。`)
}

/** 所有者だけが読めるファイルとして書きます。途中で止まっても書きかけが残らないように、別の名前で書いてから置き換えます。 */
function writePrivateJson(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.tmp-${process.pid}`
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(temporary, file)
  chmodSync(file, 0o600)
}

async function main() {
  const args = process.argv.slice(2)
  const force = args.includes('--force')
  const [command, secretsFile, stateFile] = args.filter(arg => arg !== '--force')
  if (!['status', 'add', 'promote', 'retire', 'deployed'].includes(command) || !secretsFile || !stateFile) {
    throw new RotationError('使い方: node signing-rotation.mjs <status|add|promote|retire|deployed> <secrets.json> <state.json> [--force]')
  }
  const secrets = readJson(secretsFile)
  const state = readJson(stateFile)
  if (typeof secrets[SIGNING_JWKS] !== 'string' || secrets[SIGNING_JWKS] === '') throw new RotationError('署名鍵がまだありません。先に setup.sh を実行してください。')
  const jwks = JSON.parse(secrets[SIGNING_JWKS])
  const rotation = state[STATE_KEY] ?? null
  const report = (keys, current) => console.log(JSON.stringify({ phase: current?.phase ?? 'idle', deployedAt: current?.deployedAt ?? null, keys: describeKeys(keys) }))

  if (command === 'status') {
    requireKeys(jwks)
    report(jwks, rotation)
    return
  }
  if (command === 'deployed') {
    const marked = markDeployed(rotation)
    if (marked) {
      state[STATE_KEY] = marked
      writePrivateJson(stateFile, state)
    }
    report(jwks, marked)
    return
  }

  let next
  if (command === 'add') next = addKeys(jwks, rotation, await generateSigningJwks())
  else if (command === 'promote') next = promoteKeys(jwks, rotation, { force })
  else next = retireKeys(jwks, rotation, { force })

  // 先に鍵を書き、あとで段階を書きます。途中で止まっても、鍵が失われないようにするためです。
  secrets[SIGNING_JWKS] = JSON.stringify(next.jwks)
  writePrivateJson(secretsFile, secrets)
  if (next.rotation) state[STATE_KEY] = next.rotation
  else delete state[STATE_KEY]
  writePrivateJson(stateFile, state)
  report(next.jwks, next.rotation)
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    if (!(error instanceof RotationError)) throw error
    console.error(error.message)
    process.exit(1)
  }
}
