import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/** 収集元のディレクトリに、ファイルが 1 つ以上あるか。 */
export const hasSources = (root: string) =>
  Boolean(statSync(root, { throwIfNoEntry: false })?.isDirectory() && readdirSync(root).length)

/** Git リポジトリの最新のコミットだけを、収集元のディレクトリとして取得する。取得できたかを返す。 */
export function cloneSources(repository: string, root: string) {
  // 途中で失敗した取得を、収集元のディレクトリと取り違えないように、別の名前で取得してから置き換える。
  const temporary = `${root}.clone-${process.pid}`
  mkdirSync(dirname(root), { recursive: true })
  const cloned = spawnSync('git', ['clone', '--depth', '1', '--', repository, temporary], { stdio: 'inherit' }).status === 0
  if (cloned) {
    if (statSync(root, { throwIfNoEntry: false })) rmdirSync(root)
    renameSync(temporary, root)
  } else {
    rmSync(temporary, { recursive: true, force: true })
  }
  return cloned
}
