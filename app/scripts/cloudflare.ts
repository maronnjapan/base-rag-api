import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { CONFIG } from '../src/config.ts'

/** 文字列の配列を、同じ順のベクトルの配列に変える関数。 */
export type Embed = (text: string[]) => Promise<number[][]>

/** Cloudflare が認証情報を受け付けなかったことを表すエラー。別の認証情報に替えれば成功する見込みがある。 */
export class AuthError extends Error {}

/** 混雑や通信の切断のように、時間をおけば成功する見込みがあるエラー。 */
export class TemporaryError extends Error {}

const ATTEMPTS = 5

/** 一時的なエラーのときだけ、間隔を 2 倍ずつ延ばしてやり直す。 */
export async function withRetry<T>(run: () => Promise<T>, delayMs = 1000): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (!(error instanceof TemporaryError) || attempt === ATTEMPTS) throw error
      await sleep(delayMs * 2 ** (attempt - 1))
    }
  }
}

/** Workers AI の REST API を、渡した認証情報で呼ぶ関数を作る。 */
export function embedWith(account: string, token: string, delayMs?: number): Embed {
  return text => withRetry(async () => {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${CONFIG.embedding}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    }).catch(error => { throw new TemporaryError(`Workers AI に接続できませんでした: ${error.cause?.message ?? error.message}`) })
    const body = await res.text()
    if (res.status === 429 || res.status >= 500) throw new TemporaryError(`Workers AI returned ${res.status}: ${body}`)
    if (res.status === 401 || res.status === 403) throw new AuthError(body)
    const json = JSON.parse(body)
    if (!res.ok || !json.success) throw new Error(body)
    return json.result.data
  }, delayMs)
}

/**
 * Workers AI の Embedding を REST API で呼ぶ (SPEC §15)。登録用の API を Worker に作らずに済む。
 * SPEC の CF_ACCOUNT_ID と CF_API_TOKEN という名前は使わない。Wrangler が .env からその名前を読み、
 * wrangler login の代わりに自身の認証に使ってしまうため。
 */
export const embed: Embed = async text => {
  const { WORKERS_AI_ACCOUNT_ID: account, WORKERS_AI_API_TOKEN: token } = process.env
  if (!account || !token) throw new Error('Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env')
  return embedWith(account, token)(text)
}

const bin = join(import.meta.dirname, '../../node_modules/wrangler/bin/wrangler.js')

/** Wrangler を実行し、成功したかを返す。Vectorize の操作には wrangler login の認証を使う (SPEC §10)。 */
export function wrangler(args: string[], stdio: 'inherit' | 'ignore' = 'inherit', env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [bin, ...args], { stdio, env: { ...process.env, ...env } }).status === 0
}

/** Wrangler を実行し、標準出力の JSON を返す。JSON を出力しなければ undefined を返す。 */
export function wranglerJson(args: string[]) {
  const { stdout } = spawnSync(process.execPath, [bin, ...args], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
  try {
    return JSON.parse(stdout.slice(stdout.indexOf('{')))
  } catch {
    return undefined
  }
}

/** wrangler login で受け取った認証情報。Workers AI も呼べるので、API トークンを別に作らずに済む。 */
export const signedInToken = (): string | undefined => wranglerJson(['auth', 'token', '--json'])?.token
