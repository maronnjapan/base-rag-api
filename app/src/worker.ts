import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { apiKey, type Authorize } from './auth.ts'
import type { Env } from './config.ts'
import { rag } from './rag.ts'

/** 認証付き JSON API (SPEC §27)。API の実行可否は、渡された authorize が判定する。本文の stream が true のときは SSE で応答する。 */
export function createApp(authorize: Authorize) {
  const app = new Hono<{ Bindings: Env }>()
  app.post('/rag', async c => {
    const verdict = await authorize(c.req.raw, c.env)
    if (verdict !== true) return verdict
    const body: unknown = await c.req.json().catch(() => null)
    const { query, stream }: { query?: unknown; stream?: unknown } = body && typeof body === 'object' ? body : {}
    if (typeof query !== 'string' || !query.trim() || query.length > 4000) return c.json({ error: 'Invalid query' }, 400)
    if (stream !== true) return c.json(await rag(c.env, query))
    // 応答を返し始めたあとは HTTP ステータスを変えられないので、失敗は error イベントで伝える。
    return streamSSE(c, async sse => {
      const send = (event: string, data: object) => sse.writeSSE({ event, data: JSON.stringify(data) })
      try {
        const result = await rag(c.env, query, text => send('delta', { text }))
        await send('result', result)
      } catch (error) {
        console.error(error)
        await send('error', { error: 'RAG request failed' })
      }
    })
  })
  app.onError((error, c) => {
    console.error(error)
    return c.json({ error: 'RAG request failed' }, 500)
  })
  return app
}

// 判定方法を変えるときは、apiKey を別の Authorize 関数に差し替える。
export default createApp(apiKey)
