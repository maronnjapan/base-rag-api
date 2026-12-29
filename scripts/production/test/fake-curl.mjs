#!/usr/bin/env node
// テスト用の、偽の curl コマンドです。どこにも接続しません。
//
// 構築スクリプトが送るリクエストに、決めた状態コードと本文を返します。
//   verify の手順:  公開した URL の応答
//   secrets の手順: TypeSafe AI と Anthropic の API が返す、モデルの一覧。rejected という語を含むキーには、401 を返します
// FAKE_CURL_MODE で、返し方を変えます。
//   ok（既定）: 構築が済んだときの応答
//   down:       どのホストにも接続できない
//   no-waf:     WAF のルールが効いていない（Worker の 404 が返る）
//   slow-waf:   はじめの 2 回だけ、WAF のルールが効いていない
//   no-answer:  クライアント証明書を付けた質問に、API が 503 を返す
// 受け取った引数は、FAKE_CURL_LOG のファイルへ 1 行の JSON で書き足します。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const valueOf = name => {
  const index = args.indexOf(name)
  return index < 0 ? undefined : args[index + 1]
}
const mode = process.env.FAKE_CURL_MODE || 'ok'
const method = valueOf('--request') ?? 'GET'
const output = valueOf('--output')
const url = new URL(args.at(-1))
const withCertificate = args.includes('--cert') && args.includes('--key')

const logFile = process.env.FAKE_CURL_LOG
const before = logFile && existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
if (logFile) appendFileSync(logFile, `${JSON.stringify(args)}\n`)

if (mode === 'down') {
  process.stderr.write(`curl: (6) Could not resolve host: ${url.hostname}\n`)
  process.exit(6)
}

const label = url.hostname.split('.')[0]
const slow = mode === 'slow-waf' && before.split('not-registered-path').length - 1 < 2
const blocked = mode === 'no-waf' || slow ? 404 : 403
// トークンと API キーは、引数ではなくファイルで渡されます。
const headerFile = args.find(arg => arg.startsWith('@'))?.slice(1)
const headerText = headerFile === undefined ? '' : readFileSync(headerFile, 'utf8')
const authorized = headerText === 'Authorization: Bearer fake-token'
let status = 404
let body = ''

/** モデルの一覧を返す API の状態コードです。キーの渡し方が違うときと、受け付けないキーには、401 を返します。 */
const modelsStatus = headers => (headers.test(headerText) && !headerText.includes('rejected') ? 200 : 401)

if (url.hostname === 'api.typesafe.ai' && url.pathname === '/v1/models') {
  status = modelsStatus(/^Authorization: Bearer \S+\n$/)
} else if (url.hostname === 'api.anthropic.com' && url.pathname === '/v1/models') {
  status = modelsStatus(/^x-api-key: \S+\nanthropic-version: 2023-06-01\n$/)
} else if (label === 'auth' && method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
  status = 200
  body = JSON.stringify({ issuer: url.origin })
} else if (label === 'auth' && method === 'GET' && url.pathname === '/.well-known/jwks.json') {
  status = 200
  body = process.env.RAG_AUTH_JWKS || '{"keys":[]}'
} else if (label === 'auth') {
  status = blocked
} else if (label === 'rag-api' && method === 'POST' && url.pathname === '/rag') {
  status = 401
} else if (label === 'rag-api') {
  status = blocked
} else if (label === 'rag-api-mtls' && withCertificate && headerText === 'Authorization: Bearer narrow-token') {
  // 本物の API と同じように、検索できる資料の種類が 1 つもないトークンを断ります。
  status = 403
} else if (label === 'rag-api-mtls' && withCertificate && authorized) {
  status = mode === 'no-answer' ? 503 : 200
  body = JSON.stringify({ answer: 'インストールして使います。[1]', sources: [{ path: 'docs/0.md' }] })
} else if (label === 'rag-api-mtls') {
  status = withCertificate ? 401 : blocked
} else if (label === 'auth-mtls' && method === 'POST' && url.pathname === '/token') {
  status = withCertificate ? 200 : blocked
  const scopes = (args.find(arg => arg.startsWith('scope=')) ?? '').slice('scope='.length).split(' ')
  const canSearch = scopes.includes('rag:query') && scopes.some(scope => scope.startsWith('rag:') && scope !== 'rag:query')
  body = withCertificate ? JSON.stringify({ access_token: canSearch ? 'fake-token' : 'narrow-token', token_type: 'Bearer' }) : ''
}

if (output) writeFileSync(output, body)
process.stdout.write(String(status))
