// setup.sh が手元に作ったファイルを決めて、消します。destroy.sh が使います。
//
//   node local-files.mjs plan <結果を書くファイル>    標準入力: 調べる内容の JSON（localPlan の request）
//   node local-files.mjs show <ファイル> <まとまり>   delete、revert、keep、ask のどれかの一覧を、文章で出力します
//   node local-files.mjs names <ファイル>             消すものと元に戻すものの動作と名前を、NUL 区切りで出力します
//   node local-files.mjs apply <ファイル>             一覧のとおりに消します。1 件ごとの動作、名前、エラーを、NUL 区切りで出力します
//
// 対象ごとの動作（action）
//   delete   setup.sh が作ったので、消します
//   revert   利用者のファイルに setup.sh が書いた内容だけを、書く前の状態に戻します
//   keep     setup.sh が作ったものではないので、残します
//   ask      setup.sh が作ったのかを記録から決められないので、利用者に聞きます
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { entriesOf, isComplete } from './made.mjs'
import { isEmptySettings, isMadeBySetup, parseSettings, replaceFile, withoutSettings, withSetting } from './settings.mjs'

/** 手元のものの記録の範囲です。 */
const LOCAL = 'local'

/** setup.sh が、利用者に聞かずに求めて書く設定です。記録がなくても、setup.sh が書いたものだと分かります。 */
const GENERATED_SETTINGS = ['RAG_AUTH_JWKS', 'RAG_TURNSTILE_SITE_KEY']

/** setup.sh と rotate-signing-key.sh が、.production/ に作るファイルの名前です。ほかの名前のファイルは残します。 */
const STATE_FILES = [/^(secrets|state)\.json(\.tmp-\d+)?$/, /^secrets\.json\.before-/, /^(admin|app)-client\.(key|csr|pem)(\.\d{8}T\d{6}Z)?$/, /^added-vectors-.+\.json(\.tmp-\d+)?$/, /^tmp$/]

const NOT_RECORDED = 'setup.sh が作ったという記録がありません'
const FOUND = 'setup.sh を使う前からありました'

const listDir = dir => (existsSync(dir) ? readdirSync(dir).toSorted() : [])
const isDirectory = path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true

/** pnpm が node_modules を作るフォルダーです。リポジトリの直下と、pnpm-workspace.yaml の packages に書いてあるフォルダーです。 */
export function packageDirs(root) {
  const file = join(root, 'pnpm-workspace.yaml')
  const [, list = ''] = (existsSync(file) && /^packages:\n((?: *- .*\n)+)/m.exec(readFileSync(file, 'utf8'))) || []
  const patterns = [...list.matchAll(/^ *- *["']?(.+?)["']? *$/gm)].map(([, pattern]) => pattern)
  const dirs = patterns.flatMap(pattern => {
    if (!pattern.endsWith('/*')) return [resolve(root, pattern)]
    const parent = resolve(root, pattern.slice(0, -2))
    return listDir(parent).map(name => join(parent, name))
  })
  return [...new Set([resolve(root), ...dirs])]
}

/**
 * 手元で消すもの、元に戻すもの、残すものを決めます。
 *
 * request
 *   root        リポジトリの直下のパス
 *   envFile     production.env のパス
 *   stateDir    .production のパス
 *   state       state.json の内容
 *   stack       stack-info.mjs の結果
 *   unrecorded  setup.sh が作ったのかを決められないファイルの扱い。ask（聞く）、delete（消す）、keep（残す）
 *   installedDependencies  今回の実行で、destroy.sh が依存パッケージを入れたかどうか
 */
export function localPlan({ root, envFile, stateDir, state = {}, stack, unrecorded = 'ask', installedDependencies = false }) {
  const complete = isComplete(state, LOCAL)
  const entries = entriesOf(state, LOCAL)
  const labelOf = path => {
    const inside = relative(root, path)
    return inside === '' || inside.startsWith('..') || isAbsolute(inside) ? path : inside
  }
  const items = []
  const add = (action, id, title, paths, detail = {}) => {
    if (paths.length > 0) items.push({ action, id, title, paths, labels: paths.map(labelOf), ...detail })
  }
  /** 記録がないファイルの扱いです。記録がそろっていれば、setup.sh が作ったものではありません。 */
  const unknownAction = complete ? 'keep' : unrecorded
  const unknownReason = complete ? FOUND : NOT_RECORDED

  const settings = settingsItem({ envFile, state, complete, unrecorded })
  if (settings) add(settings.action, 'env', '設定ファイル', [envFile], settings)

  const recorded = kind => entries.filter(entry => entry.kind === kind && entry.origin === 'created').map(entry => resolve(root, entry.name))
  const dataPaths = recorded('data').filter(existsSync)
  const dataFiles = dataPaths.filter(path => !isDirectory(path))
  // フォルダーは、setup.sh が作ったファイルのほかに何も入っていないときだけ消します。
  const dataFolders = dataPaths.filter(path => isDirectory(path) && readdirSync(path).every(name => dataFiles.includes(join(path, name))))
  add('delete', 'data', '資料のデータ', [...dataFiles, ...dataFolders])
  const otherData = (stack?.indexes ?? []).map(index => resolve(root, index.file)).filter(file => existsSync(file) && !dataFiles.includes(file))
  add(unknownAction, 'other-data', '資料のデータ', otherData, { reason: unknownReason })

  // ビルドの出力は、setup.sh がデプロイのたびに書き換えます。作業の記録があれば、今の内容は setup.sh が書いたものです。
  const workers = listDir(join(root, 'workers')).map(name => join(root, 'workers', name))
  if (Object.keys(state).length > 0) {
    add('delete', 'build', 'ビルドの出力', workers.flatMap(dir => ['output', 'types'].map(name => join(dir, '.cloudflare', name))).filter(existsSync))
  }

  const modules = packageDirs(root).map(dir => join(dir, 'node_modules')).filter(existsSync)
  const installed = installedDependencies || recorded('deps').length > 0
  add(installed ? 'delete' : unknownAction, 'deps', '依存パッケージ', modules, installed ? {} : { reason: unknownReason })

  const names = listDir(stateDir)
  const isOurs = name => STATE_FILES.some(pattern => pattern.test(name))
  add('delete', 'state', 'シークレットと作業の記録', names.filter(isOurs).map(name => join(stateDir, name)))
  add('keep', 'other-state', 'ほかのファイル', names.filter(name => !isOurs(name)).map(name => join(stateDir, name)), { reason: NOT_RECORDED })
  return { root, stateDir, items }
}

/** production.env をどう扱うかを決めます。setup.sh が書いた設定だけが対象で、利用者が書いた設定は残します。 */
function settingsItem({ envFile, state, complete, unrecorded }) {
  if (!existsSync(envFile)) return undefined
  const text = readFileSync(envFile, 'utf8')
  const inFile = [...parseSettings(text, envFile).settings.keys()]
  const entries = entriesOf(state, LOCAL)
  const settings = entries.filter(entry => entry.kind === 'setting' && inFile.includes(entry.name))
  const changed = settings.filter(entry => entry.origin === 'changed' && typeof entry.before === 'string')
  const created = settings.filter(entry => entry.origin === 'created').map(entry => entry.name)
  // 記録がそろっていなくても、setup.sh だけが書く設定は分かります。
  const generated = complete ? [] : GENERATED_SETTINGS.filter(name => inFile.includes(name) && !settings.some(entry => entry.name === name))
  const unset = [...created, ...generated]
  const restore = changed.map(({ name, before }) => ({ name, value: before }))
  const result = restore.reduce((current, { name, value }) => withSetting(current, name, value), withoutSettings(text, unset))

  const madeBySetup = entries.some(entry => entry.kind === 'env-file' && entry.origin === 'created') || (!complete && isMadeBySetup(text))
  if (madeBySetup && isEmptySettings(result)) return { action: 'delete' }

  // 前のバージョンの setup.sh が作ったファイルでは、どの行を setup.sh が書いたのかが分かりません。
  const undecided = !complete && isMadeBySetup(text)
  if (undecided && unrecorded === 'delete') return { action: 'delete' }
  const rest = inFile.filter(name => !unset.includes(name))
  const edit = { unset, restore, rest }
  if (undecided && unrecorded === 'ask') return { action: 'ask', ...edit, reason: 'setup.sh の質問に答えた設定と、あなたが書き足した設定を区別できません' }
  if (unset.length + restore.length === 0) return { action: 'keep', reason: complete ? FOUND : NOT_RECORDED }
  return { action: 'revert', ...edit }
}

/** パスの並びを、長くなりすぎない文にします。 */
const shownPaths = labels => (labels.length > 6 ? `${labels.slice(0, 5).join('、')}、ほか ${labels.length - 5} 件` : labels.join('、'))

/** 1 件を指す文です。 */
const nameOf = item => (item.action === 'revert' ? `${item.labels[0]} に setup.sh が書いた設定` : `${item.title}（${shownPaths(item.labels)}）`)

/** 一覧を、表示する行にします。 */
export function describeLocal({ items }, action) {
  return items
    .filter(item => item.action === action)
    .flatMap(item => {
      const name = shownPaths(item.labels)
      if (action === 'delete') return [`${item.title}: ${name}`]
      if (action !== 'revert') return [`${item.title}: ${name}${item.reason ? `（${item.reason}）` : ''}`]
      return [
        item.unset.length > 0 && `${item.title} ${name}: setup.sh が書いた ${item.unset.join('、')} の行を消します`,
        item.restore.length > 0 && `${item.title} ${name}: ${item.restore.map(({ name: setting }) => setting).join('、')} を、setup.sh が変える前の値に戻します`,
        item.rest.length > 0 && `${item.title} ${name}: ほかの設定（${item.rest.join('、')}）は、そのまま残します`,
      ].filter(Boolean)
    })
}

/** 作業の記録は、ほかのものをすべて消してから消します。途中で失敗したときに、もう一度実行できるようにするためです。 */
const isRecord = path => /[\\/]state\.json$/.test(path)

/** 1 件を消すか、元に戻します。空になったフォルダーも消します。 */
function applyItem(plan, item) {
  if (item.action === 'revert') {
    const [file] = item.paths
    const text = withoutSettings(readFileSync(file, 'utf8'), item.unset)
    replaceFile(file, item.restore.reduce((current, { name, value }) => withSetting(current, name, value), text))
    return
  }
  const folders = item.id === 'data' ? item.paths.filter(isDirectory) : []
  for (const path of item.paths.filter(candidate => !folders.includes(candidate) && !isRecord(candidate))) rmSync(path, { recursive: true, force: true })
  for (const path of item.paths.filter(isRecord)) rmSync(path, { force: true })
  for (const folder of [...folders, ...emptied(plan, item)]) {
    if (isDirectory(folder) && readdirSync(folder).length === 0) rmdirSync(folder)
  }
}

/** 中身を消したあとに、空なら消すフォルダーです。 */
function emptied(plan, item) {
  if (item.id === 'state') return [plan.stateDir]
  if (item.id === 'build' || item.id === 'other-data') return [...new Set(item.paths.map(dirname))].filter(folder => folder !== plan.root)
  return []
}

const isTarget = item => item.action === 'delete' || item.action === 'revert'

/** 計画のとおりに消し、結果を返します。1 件でも失敗したら、作業の記録は残します。 */
export function applyLocal(plan) {
  const results = []
  const ordered = plan.items.filter(isTarget).toSorted((left, right) => Number(left.id === 'state') - Number(right.id === 'state'))
  for (const item of ordered) {
    const name = nameOf(item)
    if (item.id === 'state' && results.some(result => result.message)) {
      results.push({ action: item.action, name, message: 'ほかのファイルを消せなかったので、作業の記録を残しました。' })
      continue
    }
    try {
      applyItem(plan, item)
      results.push({ action: item.action, name, message: '' })
    } catch (error) {
      results.push({ action: item.action, name, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return results
}

function main() {
  const [command, file, action] = process.argv.slice(2)
  if (command === 'plan') {
    const { stateFile, ...request } = JSON.parse(readFileSync(0, 'utf8'))
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}
    writeFileSync(file, JSON.stringify(localPlan({ ...request, state })))
  } else if (command === 'show') {
    process.stdout.write(describeLocal(JSON.parse(readFileSync(file, 'utf8')), action).map(line => `${line}\n`).join(''))
  } else if (command === 'names') {
    const { items } = JSON.parse(readFileSync(file, 'utf8'))
    process.stdout.write(items.filter(isTarget).map(item => `${item.action}\0${nameOf(item)}\0`).join(''))
  } else if (command === 'apply') {
    const results = applyLocal(JSON.parse(readFileSync(file, 'utf8')))
    process.stdout.write(results.map(({ action: done, name, message }) => `${done}\0${name}\0${message}\0`).join(''))
  } else {
    throw new Error('使い方は、このファイルの先頭のコメントにあります。')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
