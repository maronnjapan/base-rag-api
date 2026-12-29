import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

/** `変数名=値` を並べたファイルを読む。ファイルが無ければ空のオブジェクトを返す。 */
export const readEnvFile = (file: string): Record<string, string | undefined> =>
  existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}

/** ファイルの 1 つの変数だけを書き換える。無い変数は末尾に足す。所有者だけが読めるようにする。 */
export function writeEnvValue(file: string, name: string, value: string) {
  const line = `${name}=${/^[\w.\-+/=:@]*$/.test(value) ? value : `'${value}'`}`
  const lines = existsSync(file) ? readFileSync(file, 'utf8').replace(/\n+$/, '').split('\n').filter((text, i) => i || text) : []
  const at = lines.findLastIndex(text => text.trimStart().startsWith(`${name}=`))
  if (at < 0) lines.push(line)
  else lines[at] = line
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
  chmodSync(file, 0o600)
}
