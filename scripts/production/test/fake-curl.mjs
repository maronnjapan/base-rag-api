#!/usr/bin/env node
// テスト用の、偽の curl コマンドです。どこにも接続しません。
//
// 構築スクリプトの verify の手順が送るリクエストに、決めた状態コードと本文を返します。
// FAKE_CURL_MODE で、返し方を変えます。
//   ok（既定）: 構築が済んだときの応答
//   down:       どのホストにも接続できない
//   no-waf:     WAF のルールが効いていない（Worker の 404 が返る）
import { writeFileSync } from 'node:fs'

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

if (mode === 'down') {
  process.stderr.write(`curl: (6) Could not resolve host: ${url.hostname}\n`)
  process.exit(6)
}

const label = url.hostname.split('.')[0]
const blocked = mode === 'no-waf' ? 404 : 403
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
} else if (label === 'api' && method === 'POST' && url.pathname === '/rag') {
  status = 401
} else if (label === 'api') {
  status = blocked
} else if (label === 'api-mtls') {
  status = withCertificate ? 401 : blocked
} else if (label === 'auth-mtls' && method === 'POST' && url.pathname === '/token') {
  status = withCertificate ? 200 : blocked
  body = withCertificate ? JSON.stringify({ access_token: 'fake-token', token_type: 'Bearer' }) : ''
}

if (output) writeFileSync(output, body)
process.stdout.write(String(status))
