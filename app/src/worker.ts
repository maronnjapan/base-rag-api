import { Hono } from 'hono'
import { timingSafeEqual } from 'hono/utils/buffer'
import type { Env } from './config.ts'
import { rag } from './rag.ts'

const app = new Hono<{ Bindings: Env }>()
app.post('/rag', async c => {
  const key = c.env.RAG_API_KEY
  if (!key || !await timingSafeEqual(c.req.header('Authorization') ?? '', `Bearer ${key}`)) {
    c.header('WWW-Authenticate', 'Bearer')
    return c.json({ error: 'Unauthorized' }, 401)
  }
  const body: unknown = await c.req.json().catch(() => null)
  const query = body && typeof body === 'object' && 'query' in body ? body.query : undefined
  if (typeof query !== 'string' || !query.trim() || query.length > 4000) {
    return c.json({ error: 'query must be a nonempty string of at most 4000 characters' }, 400)
  }
  return c.json(await rag(c.env, query.trim()))
})
app.onError((_error, c) => c.json({ error: 'RAG request failed' }, 500))
export default app
