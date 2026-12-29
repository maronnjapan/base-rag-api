// production.env（KEY='value' の行を並べた設定ファイル）を読み書きします。
//
// このファイルは、シェルの source でも読める書式です。
// ただし、このスクリプトはシェルで実行せずに 1 行ずつ読みます。ファイルに書かれたコマンドが実行されないようにするためです。
//
//   node settings.mjs load <ファイル>             設定を「名前 NUL 値 NUL」の並びで出力します
//   node settings.mjs set <ファイル> <名前> <値>   1 件を書き換えます。なければ末尾に足します
//   node settings.mjs get <ファイル> <名前>        ファイルに書かれた値を出力します。行がなければ終了コード 1 を返します
//   node settings.mjs unset <ファイル> <名前>...   指定した設定の行を消します
//   node settings.mjs origin <ファイル>            setup.sh が作ったファイルなら setup、ほかのファイルなら other を出力します
//   node settings.mjs is-empty <ファイル>          setup.sh が書いた先頭の説明のほかに何も残っていなければ、終了コード 0 を返します
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

/** 読み込む設定の名前です。ほかの名前の行は、読み飛ばして知らせます。 */
const ALLOWED_NAME = /^(RAG_[A-Z0-9_]+|CLOUDFLARE_ACCOUNT_ID)$/
/** シークレットとパスワードを渡す名前です。ファイルには書かせず、環境変数だけで受け取ります。 */
const SECRET_NAME = /^(RAG_SECRET_[A-Z0-9_]+|RAG_FIRST_USER_PASSWORD)$/
const isSetting = name => ALLOWED_NAME.test(name) && !SECRET_NAME.test(name)
const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/

const HEADER = [
  '# 本番の構成の設定です。リポジトリの直下の setup.sh が読み書きします。',
  '# このファイルは Git に入れません。項目の説明は scripts/production/production.env.example にあります。',
  '# API トークンやパスワードは、このファイルに書きません。',
  '',
].join('\n')

class SettingsError extends Error {}

function problem(file, lineNumber, message) {
  return new SettingsError(`${file} の ${lineNumber} 行目を読めません。${message}`)
}

/** `=` の右側を、シェルの引用符の決まりに沿って 1 つの値にします。変数の展開とコマンドの実行は受け付けません。 */
function parseValue(text, file, lineNumber) {
  let value = ''
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === "'") {
      const end = text.indexOf("'", index + 1)
      if (end === -1) throw problem(file, lineNumber, '単一引用符が閉じていません。')
      value += text.slice(index + 1, end)
      index = end + 1
    } else if (char === '"') {
      index += 1
      for (;;) {
        if (index >= text.length) throw problem(file, lineNumber, '二重引用符が閉じていません。')
        const inner = text[index]
        if (inner === '"') {
          index += 1
          break
        }
        if (inner === '\\' && '"\\$`'.includes(text[index + 1] ?? '')) {
          value += text[index + 1]
          index += 2
        } else if (inner === '$' || inner === '`') {
          throw problem(file, lineNumber, '変数の展開とコマンドの実行は使えません。値を単一引用符で囲んでください。')
        } else {
          value += inner
          index += 1
        }
      }
    } else if (char === '\\') {
      if (index + 1 >= text.length) throw problem(file, lineNumber, '行末の \\ は使えません。')
      value += text[index + 1]
      index += 2
    } else if (/\s/.test(char)) {
      const rest = text.slice(index).trim()
      if (rest === '' || rest.startsWith('#')) break
      throw problem(file, lineNumber, '値の途中に空白があります。値を単一引用符で囲んでください。')
    } else if ('$`;&|<>()'.includes(char)) {
      throw problem(file, lineNumber, `引用符の外で ${char} は使えません。値を単一引用符で囲んでください。`)
    } else {
      value += char
      index += 1
    }
  }
  return value
}

/** ファイルを読み、設定の名前と値を、書かれた順に返します。同じ名前が 2 回あれば、後ろの行の値になります。 */
export function parseSettings(text, file = 'production.env') {
  const settings = new Map()
  const ignored = []
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(#.*)?$/.test(line)) return
    const match = ASSIGNMENT.exec(line)
    if (!match) throw problem(file, index + 1, "「名前='値'」の形で書いてください。")
    const [, name, rest] = match
    const value = parseValue(rest, file, index + 1)
    if (isSetting(name)) settings.set(name, value)
    else ignored.push(name)
  })
  return { settings, ignored }
}

/** 値を単一引用符で囲みます。値の中の単一引用符は、いったん引用を閉じてから書きます。 */
export function quoteValue(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** 1 件の設定を書き換えた、ファイルの新しい内容を返します。 */
export function withSetting(text, name, value) {
  if (/[\r\n\0]/.test(value)) throw new SettingsError(`${name} の値に改行を入れることはできません。`)
  const line = `${name}=${quoteValue(value)}`
  const lines = text === '' ? HEADER.split('\n') : text.split('\n')
  let found = -1
  lines.forEach((current, index) => {
    if (ASSIGNMENT.exec(current)?.[1] === name) found = index
  })
  if (found >= 0) {
    lines[found] = line
  } else {
    // 末尾の空行の前に足して、ファイルの最後が改行で終わるようにします。
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    lines.push(line, '')
  }
  return lines.join('\n')
}

/** 指定した設定の行を消した、ファイルの新しい内容を返します。ほかの行は変えません。 */
export function withoutSettings(text, names) {
  return text
    .split('\n')
    .filter(line => !names.includes(ASSIGNMENT.exec(line)?.[1]))
    .join('\n')
}

/** setup.sh が作ったファイルかどうかを返します。setup.sh は、作ったファイルの先頭に説明の行を書きます。 */
export function isMadeBySetup(text) {
  return text.startsWith(HEADER.split('\n')[0])
}

/** setup.sh が書いた説明の行と空行のほかに、何も残っていないかどうかを返します。 */
export function isEmptySettings(text) {
  const header = HEADER.split('\n')
  return text.split('\n').every(line => line.trim() === '' || header.includes(line))
}

/** ファイルを書き換えます。途中で止まっても書きかけが残らないように、別の名前で書いてから置き換えます。 */
export function replaceFile(file, text) {
  const temporary = `${file}.tmp-${process.pid}`
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, file)
  chmodSync(file, 0o600)
}

function main() {
  const [command, file, name, value] = process.argv.slice(2)
  if (command === 'load' && file) {
    if (!existsSync(file)) return
    const { settings, ignored } = parseSettings(readFileSync(file, 'utf8'), file)
    for (const ignoredName of ignored) {
      const secret = SECRET_NAME.test(ignoredName) || /TOKEN|SECRET|PASSWORD/.test(ignoredName)
      const advice = secret ? 'トークン、シークレット、パスワードは、このファイルに書かずに環境変数で渡してください。' : 'このスクリプトが読むのは、RAG_ で始まる名前と CLOUDFLARE_ACCOUNT_ID だけです。'
      console.error(`注意: ${file} の ${ignoredName} は読み飛ばしました。${advice}`)
    }
    for (const [settingName, settingValue] of settings) process.stdout.write(`${settingName}\0${settingValue}\0`)
    return
  }
  if (command === 'set' && file && name && value !== undefined) {
    if (!isSetting(name)) throw new SettingsError(`${name} は、このファイルに書ける名前ではありません。`)
    const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
    replaceFile(file, withSetting(current, name, value))
    return
  }
  if (command === 'get' && file && name) {
    const found = existsSync(file) ? parseSettings(readFileSync(file, 'utf8'), file).settings.get(name) : undefined
    if (found === undefined) process.exitCode = 1
    else process.stdout.write(found)
    return
  }
  if (command === 'unset' && file && name) {
    if (existsSync(file)) replaceFile(file, withoutSettings(readFileSync(file, 'utf8'), process.argv.slice(4)))
    return
  }
  if (command === 'origin' && file) {
    process.stdout.write(existsSync(file) && isMadeBySetup(readFileSync(file, 'utf8')) ? 'setup' : 'other')
    return
  }
  if (command === 'is-empty' && file) {
    process.exitCode = existsSync(file) && isEmptySettings(readFileSync(file, 'utf8')) ? 0 : 1
    return
  }
  throw new SettingsError('使い方は、このファイルの先頭のコメントにあります。')
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error
    console.error(error.message)
    process.exit(1)
  }
}
