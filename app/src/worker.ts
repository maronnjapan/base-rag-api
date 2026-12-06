import { Hono } from 'hono'
import { apiKey, type Authorize } from './auth.ts'
import type { Env } from './config.ts'
import { rag } from './rag.ts'

/** 認証付き JSON API (SPEC §27)。API の実行可否は、渡された authorize が判定する。 */
export function createApp(authorize: Authorize) {
  const app = new Hono<{ Bindings: Env }>()
  app.post('/rag', async c => {
    const verdict = await authorize(c.req.raw, c.env)
    if (verdict !== true) return verdict
    const body: unknown = await c.req.json().catch(() => null)
    const query = body && typeof body === 'object' && 'query' in body ? body.query : undefined
    if (typeof query !== 'string' || !query.trim() || query.length > 4000) return c.json({ error: 'Invalid query' }, 400)
    return c.json(await rag(c.env, query))
  })
  app.onError((error, c) => {
    console.error(error)
    return c.json({ error: 'RAG request failed' }, 500)
  })
  return app
}

// 判定方法を変えるときは、apiKey を別の Authorize 関数に差し替える。
export default createApp(apiKey)
