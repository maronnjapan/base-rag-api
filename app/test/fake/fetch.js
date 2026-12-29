// テスト用の偽の fetch。どこにも接続しない。NODE_OPTIONS の --import で、setup.ts より先に読み込む。
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

globalThis.fetch = async (url, init = {}) => {
  const { hostname, pathname } = new URL(url), headers = new Headers(init.headers)
  const token = headers.get('Authorization')?.replace('Bearer ', '') ?? headers.get('x-api-key')
  appendFileSync(join(process.env.FAKE_DIR, 'fetch.log'), `${hostname}${pathname}\n`)
  if (hostname === 'ai-gateway.vercel.sh') return new Response('{}', { status: token === 'vercel-good-key' ? 200 : 401 })
  if (hostname === 'api.anthropic.com') return new Response('{}', { status: token === 'anthropic-good-key' ? 200 : 401 })
  if (hostname === 'api.cloudflare.com') {
    if (!['oauth-token', 'manual-token'].includes(token)) return Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 403 })
    return Response.json({ success: true, result: { data: JSON.parse(init.body).text.map(() => Array(1024).fill(0.5)) } })
  }
  if (hostname === 'sample-rag.example.workers.dev') return Response.json({ answer: 'インストールして使います。[1]', sources: [{ path: 'README.md' }] })
  throw new Error(`偽の fetch が知らない URL: ${url}`)
}
