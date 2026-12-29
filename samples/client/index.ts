/**
 * API の動作を確かめるための、サンプルのクライアント。リポジトリの直下で実行する。
 *
 *   pnpm sample '質問'            回答を JSON で 1 回で受け取る
 *   pnpm sample '質問' --stream   回答の文を、出力された順に受け取る（SSE）
 *
 * 送り先のホスト名とクライアント ID は、production.env の設定から決まる。
 */
import { once } from 'node:events'
import { createServer } from 'node:http'
import * as client from 'openid-client'
import { RAG_SCOPES } from '../../workers/shared/contracts.ts'
import { stackOf } from '../../workers/shared/stack.ts'

const [query, option] = process.argv.slice(2)
const { zone, issuer, apiAudience, prefix } = stackOf()
if (!query || !zone) throw new Error("setup.sh で構築を済ませてから、質問を書いて実行してください。例: pnpm sample '質問'")
const clientId = process.env.RAG_APP_CLIENT_ID || `${prefix}-app`
/** ログインのあとに戻る URL。production.env の RAG_APP_REDIRECT_URIS にも、同じ値を書いて登録しておく。 */
const redirectUri = 'http://127.0.0.1:8080/callback'

const config = await client.discovery(new URL(issuer), clientId, undefined, client.None())
config.timeout = 60 // 秒。既定の 30 秒では、API が回答を返す期限（45 秒）より先に打ち切られる。

// DPoP の鍵を作る。このあとのリクエストに DPoP を渡すと、この鍵で署名した DPoP ヘッダーが付く。
const DPoP = client.getDPoPHandle(config, await client.randomDPoPKeyPair())

// 1. 利用者がブラウザーでログインし、このプログラムが認可コードを受け取る。
const pkceCodeVerifier = client.randomPKCECodeVerifier()
const loginUrl = client.buildAuthorizationUrl(config, {
  redirect_uri: redirectUri,
  scope: ['openid', ...RAG_SCOPES].join(' '),
  audience: apiAudience,
  code_challenge: await client.calculatePKCECodeChallenge(pkceCodeVerifier),
  code_challenge_method: 'S256',
})
const server = createServer().listen(8080, '127.0.0.1')
console.log(`次の URL をブラウザーで開いて、ログインしてください。\n${loginUrl}\n`)
const [callback, page] = await once(server, 'request')
page.setHeader('Content-Type', 'text/plain; charset=utf-8').end('端末に戻ってください。')
server.close()

// 2. 認可コードを、DPoP の鍵に結び付いたアクセストークンに交換する。
const token = await client.authorizationCodeGrant(config, new URL(callback.url, redirectUri), { pkceCodeVerifier }, undefined, { DPoP })

// 3. アクセストークンを付けて、API に質問を送る。
const response = await client.fetchProtectedResource(
  config,
  token.access_token,
  new URL('/rag', apiAudience),
  'POST',
  JSON.stringify({ query, stream: option === '--stream' }),
  new Headers({ 'Content-Type': 'application/json' }),
  { DPoP },
)
console.log(`HTTP ${response.status}`)
for await (const chunk of response.body!) process.stdout.write(chunk)
