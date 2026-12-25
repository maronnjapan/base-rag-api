// シークレットの保管ファイル（secrets.json）と、作業の記録（state.json）を読み書きします。
//
// どちらも、所有者だけが読めるフォルダー（700）の中の、所有者だけが読めるファイル（600）です。
// シークレットの値は、画面にもコマンドの引数にも出しません。値を渡すときは標準入力を使います。
//
//   node store.mjs secret-ensure <secrets.json> <名前> <random|jwks>  なければ作ります。created か kept を出力します
//   node store.mjs secret-set <secrets.json> <名前>                   標準入力の値を入れます。created、updated、kept のどれかを出力します
//   node store.mjs secret-has <secrets.json> <名前>                   あれば終了コード 0、なければ 1 を返します
//   node store.mjs secret-digest <secrets.json> <名前>...             値をまとめたハッシュを出力します（変更の検出用）
//   node store.mjs public-jwks <secrets.json>                         署名鍵の公開鍵（JWK Set）を出力します
//   node store.mjs deploy-file <secrets.json> <出力先> <名前>...      cf deploy --secrets-file に渡す JSON を書きます
//   node store.mjs state-get <state.json> <キー>                      記録した値を出力します
//   node store.mjs state-set <state.json> <キー> <値>                 値を記録します
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { generateSigningJwks, publicJwksOf } from './signing-keys.mjs'

/** 署名鍵を入れるシークレットの名前です。 */
const SIGNING_JWKS = 'OIDC_SIGNING_JWKS'

class StoreError extends Error {}

function readJson(file) {
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // 下で、読めなかったことを知らせます。
  }
  throw new StoreError(`${file} を JSON として読めません。壊れているときは、控えから戻してください。`)
}

/** 所有者だけが読めるファイルとして書きます。途中で止まっても書きかけが残らないように、別の名前で書いてから置き換えます。 */
function writePrivate(file, text) {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = `${file}.tmp-${process.pid}`
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, file)
  chmodSync(file, 0o600)
}

function writeJson(file, value) {
  writePrivate(file, JSON.stringify(value, null, 2) + '\n')
}

function readStdin() {
  return readFileSync(0, 'utf8').replace(/\r?\n$/, '')
}

async function generate(kind) {
  if (kind === 'random') return randomBytes(32).toString('base64url')
  if (kind === 'jwks') return JSON.stringify(await generateSigningJwks())
  throw new StoreError(`作り方が分からないシークレットの種類です: ${kind}`)
}

const commands = {
  async 'secret-ensure'([file, name, kind]) {
    const secrets = readJson(file)
    if (typeof secrets[name] === 'string' && secrets[name] !== '') return console.log('kept')
    secrets[name] = await generate(kind)
    writeJson(file, secrets)
    console.log('created')
  },
  'secret-set'([file, name]) {
    const value = readStdin()
    if (value === '') throw new StoreError(`${name} に入れる値が空です。`)
    const secrets = readJson(file)
    const before = secrets[name]
    if (before === value) return console.log('kept')
    secrets[name] = value
    writeJson(file, secrets)
    console.log(before === undefined ? 'created' : 'updated')
  },
  'secret-has'([file, name]) {
    const value = readJson(file)[name]
    process.exitCode = typeof value === 'string' && value !== '' ? 0 : 1
  },
  'secret-digest'([file, ...names]) {
    const secrets = readJson(file)
    const hash = createHash('sha256')
    for (const name of [...names].sort()) hash.update(`${name}\0${secrets[name] ?? ''}\0`)
    console.log(hash.digest('hex'))
  },
  'public-jwks'([file]) {
    const value = readJson(file)[SIGNING_JWKS]
    if (!value) throw new StoreError(`${SIGNING_JWKS} がまだありません。`)
    console.log(JSON.stringify(publicJwksOf(JSON.parse(value))))
  },
  'deploy-file'([file, output, ...names]) {
    const secrets = readJson(file)
    const missing = names.filter(name => typeof secrets[name] !== 'string' || secrets[name] === '')
    if (missing.length > 0) throw new StoreError(`保管ファイルにないシークレットがあります: ${missing.join(', ')}`)
    // JSON で書きます。KEY=value の書式では、値の中の $VAR が環境変数で置き換えられるためです。
    writePrivate(output, JSON.stringify(Object.fromEntries(names.map(name => [name, secrets[name]]))))
  },
  'state-get'([file, key]) {
    const value = readJson(file)[key]
    if (value !== undefined && value !== null) process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))
  },
  'state-set'([file, key, value]) {
    const state = readJson(file)
    state[key] = value
    writeJson(file, state)
  },
}

const [command, ...rest] = process.argv.slice(2)
try {
  if (!Object.hasOwn(commands, command)) throw new StoreError('使い方は、このファイルの先頭のコメントにあります。')
  await commands[command](rest)
} catch (error) {
  if (!(error instanceof StoreError)) throw error
  console.error(error.message)
  process.exit(1)
}
