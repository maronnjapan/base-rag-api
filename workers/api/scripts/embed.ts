import { execFile } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { CONFIG } from '../src/rag/config.ts'

/** 文字列の配列を、同じ順のベクトルの配列に変える関数。 */
export type Embed = (text: string[]) => Promise<number[][]>

/** Workers AI を呼び出せなかったことを表すエラー。別の認証情報に替えれば、成功する見込みがある。 */
export class AccessError extends Error {}

/** 混雑や通信の切断のように、時間をおけば成功する見込みがあるエラー。 */
export class TemporaryError extends Error {}

const ATTEMPTS = 5

/** 一時的なエラーのときだけ、間隔を 2 倍ずつ延ばしてやり直す。 */
async function withRetry<T>(run: () => Promise<T>, delayMs = 1000): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (!(error instanceof TemporaryError) || attempt === ATTEMPTS) throw error
      await sleep(delayMs * 2 ** (attempt - 1))
    }
  }
}

/** Workers AI の REST API を、渡された API トークンで呼び出す（SPEC §15）。 */
export function embedWithToken(account: string, token: string, delayMs?: number): Embed {
  return text => withRetry(async () => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${CONFIG.embedding}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    }).catch(error => { throw new TemporaryError(`Workers AI に接続できませんでした: ${error.cause?.message ?? error.message}`) })
    const body = await response.text()
    if (response.status === 429 || response.status >= 500) throw new TemporaryError(`Workers AI returned ${response.status}: ${body}`)
    if (response.status === 401 || response.status === 403) throw new AccessError(body)
    const json = JSON.parse(body)
    if (!response.ok || !json.success) throw new Error(body)
    return json.result.data
  }, delayMs)
}

/** cf に渡す本文の大きさの上限。Linux は、1 つの引数に 128 KiB までしか受け付けない。 */
const MAX_BODY_BYTES = 100_000

/** `cf ai run` を 1 回実行する。本文は、引数の `--body` でしか渡せない。 */
function runCf(bin: string, cwd: string | undefined, text: string[]): Promise<number[][]> {
  return new Promise((resolve, reject) => {
    execFile(bin, ['ai', 'run', CONFIG.embedding, '--body', JSON.stringify({ text })], { cwd, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      const message = stderr.trim().split('\n').slice(-20).join('\n')
      if (error) return reject(/\b(429|50[0-9]|52[0-9])\b|rate limit|too many requests|timed? ?out|ECONN|EAI_AGAIN|fetch failed/i.test(message) ? new TemporaryError(message) : new AccessError(message || error.message))
      try {
        const response = JSON.parse(stdout)
        resolve(response.data ?? response.result.data)
      } catch {
        reject(new AccessError('cf ai run の出力から、ベクトルを読めませんでした。'))
      }
    }).stdin?.end()
  })
}

/** Workers AI を、サインイン済みの cf コマンドで呼び出す。1 回の本文が上限を超えないように分けて、順に呼び出す。 */
export function embedWithCf(bin: string, cwd?: string): Embed {
  return async texts => {
    const vectors: number[][] = []
    let batch: string[] = []
    let bytes = 0
    const send = async () => {
      if (batch.length) vectors.push(...await withRetry(() => runCf(bin, cwd, batch)))
      batch = []
      bytes = 0
    }
    for (const text of texts) {
      const size = Buffer.byteLength(JSON.stringify(text)) + 1
      if (bytes + size > MAX_BODY_BYTES) await send()
      batch.push(text)
      bytes += size
    }
    await send()
    return vectors
  }
}
