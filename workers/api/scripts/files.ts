import { globSync, lstatSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'

/**
 * `base` の下から、glob に合うファイルを集める。パスは `base` からの相対パスで、`/` で区切る。
 * シンボリックリンクの先にあるファイルは集めない。`base` の外にあるファイルを登録しないためである。`base` には、リンクをたどったあとのパスを渡す。
 */
export function findFiles(base: string, include: string[], exclude: string[]) {
  const abs = (file: string) => join(base, file)
  return globSync(include, { cwd: base, exclude })
    .filter(file => lstatSync(abs(file)).isFile() && realpathSync(abs(file)) === abs(file))
    .map(file => file.split(sep).join('/')).sort()
}
