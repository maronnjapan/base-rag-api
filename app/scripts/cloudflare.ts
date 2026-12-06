import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { DIMENSIONS, EMBEDDING_MODEL, embeddingVectors } from '../src/config.ts'

type CloudIndex = { name: string; config: { dimensions?: number; metric?: string } }

export function connect(account: string, token: string, root: string, configPath: string) {
  const cli = join(root, 'node_modules/wrangler/bin/wrangler.js')
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token }
  function wrangler(args: string[], json: boolean) {
    const result = execFileSync(process.execPath, [cli, ...args, '--config', configPath], {
      env: json ? { ...env, CI: 'true' } : env, cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      stdio: json ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    })
    return json ? JSON.parse(result) : undefined
  }
  async function post(path: string, body: unknown) {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
    })
    if (!response.ok) throw new Error(`Cloudflare ${path}: HTTP ${response.status}`)
    const json = await response.json()
    if (json.success !== true) throw new Error(`Cloudflare ${path} failed (${json.errors?.[0]?.code ?? 'unknown'})`)
    return json.result
  }
  return {
    list(): CloudIndex[] { return wrangler(['vectorize', 'list', '--json'], true) },
    create(name: string) {
      wrangler(['vectorize', 'create', name, '--dimensions', String(DIMENSIONS), '--metric', 'cosine', '--json'], true)
    },
    async embed(text: string[]) {
      return embeddingVectors(await post(`/ai/run/${EMBEDDING_MODEL}`, { text }), text.length)
    },
    upsert(name: string, file: string, count: number) {
      const result = wrangler(['vectorize', 'upsert', name, '--file', file, '--batch-size', String(count), '--json'], true)
      if (result.count !== count) throw new Error(`${name}: enqueued ${result.count} of ${count} vectors`)
    },
    async visible(name: string, ids: string[]): Promise<string[]> {
      const vectors = await post(`/vectorize/v2/indexes/${name}/get_by_ids`, { ids })
      return vectors.map((v: { id: string }) => v.id)
    },
    deploy(secretsFile: string) {
      wrangler(['deploy', '--secrets-file', secretsFile], false)
    },
  }
}
export type Cloud = ReturnType<typeof connect>
