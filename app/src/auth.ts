import { timingSafeEqual } from 'hono/utils/buffer'
import type { Env } from './config.ts'

/**
 * API の実行を許可するかを判定する関数。許可するなら undefined、拒否するならクライアントへ返す Response を返す。
 * メソッド・URL・全ヘッダーを持つ Request と env を受け取るので、DPoP のような送信者制約付きトークンの
 * 検証にも置き換えられる。使う関数は worker.ts の createApp() に渡す。
 */
export type Authorize = (request: Request, env: Env) => Promise<Response | undefined>

/** 既定の判定。Authorization ヘッダーが `Bearer <RAG_API_KEY>` と一致すれば許可する (SPEC §27)。 */
export const apiKey: Authorize = async (request, env) => {
  const sent = request.headers.get('Authorization') ?? ''
  if (env.RAG_API_KEY && await timingSafeEqual(sent, `Bearer ${env.RAG_API_KEY}`)) return
  return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
}
