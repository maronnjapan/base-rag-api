import { env } from 'cloudflare:workers'
import type { AuthEnv } from '../src/env.ts'
import { handle } from '../src/index.ts'
import type { AppDependencies } from '../src/app.tsx'
import { d1Database } from '../src/oidc-provider/db/instance.js'
import { SCHEMA_SQL } from '../src/oidc-provider/db/schema.js'
import { computeJwkThumbprint } from '../src/oidc-provider/features/dpop/jwk.js'

export const ISSUER = env.ISSUER
export const API_AUDIENCE = env.API_AUDIENCE
export const database = d1Database(env.DB)

/** OP のテーブルを作る。コメントを除き、文ごとに実行する。 */
export async function applySchema(): Promise<void> {
  const statements = SCHEMA_SQL.replace(/^\s*--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean)
  for (const statement of statements) await env.DB.prepare(statement).run()
}

export function envWith(overrides: Partial<AuthEnv> = {}): AuthEnv {
  return { ...env, ...overrides }
}

export function call(input: string, init?: RequestInit & { cf?: unknown }, overrides?: Partial<AuthEnv>, dependencies?: AppDependencies): Promise<Response> {
  return handle(new Request(new URL(input, ISSUER), init), envWith(overrides), undefined, dependencies ?? (overrides ? {} : undefined))
}

export function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return btoa(String.fromCharCode(...array)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function encodeJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)))
}

export function decodeJwt(jwt: string): { header: Record<string, unknown>; payload: Record<string, any> } {
  const [header, payload] = jwt.split('.').slice(0, 2).map(part => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0)))))
  return { header, payload }
}

export interface DpopKey {
  privateKey: CryptoKey
  publicJwk: JsonWebKey
  thumbprint: string
}

export async function newDpopKey(): Promise<DpopKey> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const publicJwk = { kty, crv, x, y }
  return { privateKey: pair.privateKey, publicJwk, thumbprint: await computeJwkThumbprint(publicJwk as never) }
}

export async function dpopProof(key: DpopKey, claims: { htm: string; htu: string; nonce?: string; ath?: string; iat?: number; jti?: string }): Promise<string> {
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: key.publicJwk }
  const payload = { jti: crypto.randomUUID(), iat: Math.floor(Date.now() / 1000), ...claims }
  const signingInput = `${encodeJson(header)}.${encodeJson(payload)}`
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(signingInput))
  return `${signingInput}.${base64Url(signature)}`
}

/** ブラウザーの代わりに Cookie を覚える。 */
export class CookieJar {
  private cookies = new Map<string, string>()

  store(response: Response): void {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';')
      const index = pair.indexOf('=')
      const name = pair.slice(0, index).trim()
      const value = pair.slice(index + 1).trim()
      if (/max-age=0/i.test(cookie) || value === '') this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  }
}

/** HTML のフォームから、hidden の入力欄の名前と値を読む。 */
export function hiddenFields(html: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) fields[match[1]] = match[2].replace(/&amp;/g, '&')
  return fields
}

export function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`
}
