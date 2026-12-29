#!/usr/bin/env node
// テスト用の、偽の curl コマンドです。どこにも接続しません。
//
// 構築スクリプトの verify の手順が送るリクエストに、決めた状態コードと本文を返します。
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
// トークンは、引数ではなくファイルで渡されます。
const headerFile = args.find(arg => arg.startsWith('@'))?.slice(1)
const authorized = headerFile !== undefined && readFileSync(headerFile, 'utf8') === 'Authorization: Bearer fake-token'
let status = 404
let body = ''

if (label === 'auth' && method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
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
} else if (label === 'rag-api-mtls' && withCertificate && authorized) {
  status = mode === 'no-answer' ? 503 : 200
  body = JSON.stringify({ answer: 'インストールして使います。[1]', sources: [{ path: 'docs/0.md' }] })
} else if (label === 'rag-api-mtls') {
  status = withCertificate ? 401 : blocked
} else if (label === 'auth-mtls' && method === 'POST' && url.pathname === '/token') {
  status = withCertificate ? 200 : blocked
  body = withCertificate ? JSON.stringify({ access_token: 'fake-token', token_type: 'Bearer' }) : ''
}

if (output) writeFileSync(output, body)
process.stdout.write(String(status))
