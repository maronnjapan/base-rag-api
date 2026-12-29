// cf コマンドで、Cloudflare の今の状態を読みます。設定を変えるコマンドは実行しません。
import { spawn } from 'node:child_process'

/** cf の問い合わせの失敗です。どのコマンドが失敗したのかを、案内に使います。 */
export class LookupError extends Error {
  constructor(args, detail) {
    super(detail)
    this.args = args
  }
}

/** 応答から、中身だけを取り出します。cf は、中身だけを出力することも、result に入れて出力することもあります。 */
export const contentOf = value => (value && typeof value === 'object' && value.result !== undefined && value.success !== undefined ? value.result : value)

/** 一覧を、配列で取り出します。一覧を返す API は、配列をそのまま返すものと、項目に入れて返すものがあります。 */
export function rowsOf(value) {
  if (Array.isArray(value)) return value
  return [value?.result, value?.items, value?.buckets, value?.rules].find(Array.isArray) ?? []
}

/**
 * 問い合わせの関数を作ります。
 *
 * 同じ問い合わせは 1 回だけ行います。同時に実行する cf は limit 個までにします。
 */
export function cfReader({ bin, cwd, limit = 4, env = process.env }) {
  const answers = new Map()
  const waiting = []
  let running = 0

  function next() {
    if (running >= limit || waiting.length === 0) return
    running += 1
    waiting.shift()()
  }

  function run(args) {
    return new Promise((resolve, reject) => {
      waiting.push(() => {
        const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
        const output = { stdout: '', stderr: '' }
        for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', chunk => (output[name] += chunk))
        const finish = settle => {
          running -= 1
          settle()
          next()
        }
        child.on('error', error => finish(() => reject(new LookupError(args, `cf を実行できませんでした: ${error.message}`))))
        child.on('close', status =>
          finish(() => {
            if (status !== 0) return reject(new LookupError(args, output.stderr.trim().split('\n').slice(-20).join('\n')))
            try {
              resolve(output.stdout.trim() === '' ? undefined : JSON.parse(output.stdout))
            } catch {
              reject(new LookupError(args, 'cf の出力を JSON として読めませんでした。'))
            }
          }),
        )
      })
      next()
    })
  }

  /** 1 回の問い合わせの結果を返します。 */
  function read(...args) {
    const key = JSON.stringify(args)
    if (!answers.has(key)) answers.set(key, run(args))
    return answers.get(key)
  }

  /** 何ページかに分かれた一覧を、最後のページまで読みます。 */
  async function pages(perPage, ...args) {
    const rows = []
    for (let page = 1, previous; ; page += 1) {
      const value = await read(...args, '--page', String(page), '--per-page', String(perPage))
      const found = rowsOf(value)
      const text = JSON.stringify(value)
      // 前のページと同じ内容が返るときは、ページの指定が働いていません。
      if (text === previous) return rows
      previous = text
      rows.push(...found)
      if (found.length < perPage) return rows
    }
  }

  return { read, rows: async (...args) => rowsOf(await read(...args)), pages }
}
