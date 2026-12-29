import { describe, expect, it } from 'vitest'
import { base64Url, createDpopProof, generateDpopKey } from '../src/dpop.ts'

function decodePart(part: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(bytesOf(part)))
}

function bytesOf(part: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
}

describe('DPoP proof', () => {
  it('ヘッダーに、種類、アルゴリズム、公開鍵だけを入れる', async () => {
    const key = await generateDpopKey()

    const proof = await createDpopProof(key, { htm: 'POST', htu: 'https://auth.example.com/token' })

    const parts = proof.split('.')
    expect(parts).toHaveLength(3)
    const header = decodePart(parts[0])
    expect(Object.keys(header).sort()).toEqual(['alg', 'jwk', 'typ'])
    expect(header.typ).toBe('dpop+jwt')
    expect(header.alg).toBe('ES256')
    // 秘密鍵の値（d）や、鍵の用途などの項目は入れない。
    expect(Object.keys(header.jwk as object).sort()).toEqual(['crv', 'kty', 'x', 'y'])
    expect(header.jwk).toMatchObject({ kty: 'EC', crv: 'P-256' })
  })

  it('クレームに、jti、htm、htu、iat を入れる', async () => {
    const key = await generateDpopKey()

    const proof = await createDpopProof(key, { htm: 'POST', htu: 'https://auth.example.com/token' }, Date.parse('2026-12-24T12:00:00.900Z'))

    const claims = decodePart(proof.split('.')[1])
    expect(Object.keys(claims).sort()).toEqual(['htm', 'htu', 'iat', 'jti'])
    expect(claims).toMatchObject({ htm: 'POST', htu: 'https://auth.example.com/token', iat: 1798113600 })
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('署名は、ヘッダーに入れた公開鍵で検証できる', async () => {
    const key = await generateDpopKey()
    const proof = await createDpopProof(key, { htm: 'POST', htu: 'https://rag-api.example.com/rag', accessToken: 'token-1', nonce: 'nonce-1' })
    const [header, payload, signature] = proof.split('.')

    const publicKey = await crypto.subtle.importKey('jwk', decodePart(header).jwk as JsonWebKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    const verify = (input: string) => crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, bytesOf(signature), new TextEncoder().encode(input))

    expect(bytesOf(signature)).toHaveLength(64)
    expect(await verify(`${header}.${payload}`)).toBe(true)
    // 1 文字でも書き換えた内容は、検証を通らない。
    expect(await verify(`${header}.${payload}x`)).toBe(false)
  })

  it('アクセストークンを渡すと、そのハッシュを ath に入れる', async () => {
    const key = await generateDpopKey()

    const proof = await createDpopProof(key, { htm: 'POST', htu: 'https://rag-api.example.com/rag', accessToken: 'eyJhbGciOiJFUzI1NiJ9.payload.signature' })

    const expected = base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('eyJhbGciOiJFUzI1NiJ9.payload.signature')))
    const claims = decodePart(proof.split('.')[1])
    expect(claims.ath).toBe(expected)
    expect(claims.ath).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(claims).not.toHaveProperty('nonce')
  })

  it('nonce を渡すと、クレームに入れる', async () => {
    const key = await generateDpopKey()

    const claims = decodePart((await createDpopProof(key, { htm: 'POST', htu: 'https://auth.example.com/token', nonce: 'server-nonce' })).split('.')[1])

    expect(claims.nonce).toBe('server-nonce')
    expect(claims).not.toHaveProperty('ath')
  })

  it('proof ごとに jti を変える。鍵は、作るたびに変わる', async () => {
    const key = await generateDpopKey()
    const claims = { htm: 'POST', htu: 'https://auth.example.com/token' }

    const first = decodePart((await createDpopProof(key, claims)).split('.')[1])
    const second = decodePart((await createDpopProof(key, claims)).split('.')[1])

    expect(first.jti).not.toBe(second.jti)
    expect((await generateDpopKey()).publicJwk.x).not.toBe(key.publicJwk.x)
  })

  it('base64url は、+ と / を使わず、= を付けない', () => {
    expect(base64Url(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe('-__-')
    expect(base64Url(new Uint8Array([0xff]))).toBe('_w')
  })
})
