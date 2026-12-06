import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { CONFIG } from '../src/config.ts'

/**
 * Workers AI の Embedding を REST API で呼ぶ (SPEC §15)。登録用の API を Worker に作らずに済む。
 * SPEC の CF_ACCOUNT_ID と CF_API_TOKEN という名前は使わない。Wrangler が .env からその名前を読み、
 * wrangler login の代わりに自身の認証に使ってしまうため。
 */
export async function embed(text: string[]): Promise<number[][]> {
  const { WORKERS_AI_ACCOUNT_ID: account, WORKERS_AI_API_TOKEN: token } = process.env
  if (!account || !token) throw new Error('Set WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env')
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${CONFIG.embedding}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  })
  const json = await res.json()
  if (!res.ok || !json.success) throw new Error(JSON.stringify(json))
  return json.result.data
}

const bin = join(import.meta.dirname, '../../node_modules/wrangler/bin/wrangler.js')

/** Wrangler を実行し、成功したかを返す。Vectorize の操作には wrangler login の認証を使う (SPEC §10)。 */
export function wrangler(args: string[], stdio: 'inherit' | 'ignore' = 'inherit') {
  return spawnSync(process.execPath, [bin, ...args], { stdio }).status === 0
}
