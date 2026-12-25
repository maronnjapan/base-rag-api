import { LEDGERS, type LedgerName } from './contracts.ts'

/**
 * 利用者と認可を、記録に残せる仮名に変える。Auth Worker と API Worker が同じ鍵で同じ関数を使うので、同じ利用者は同じ仮名になる。
 *
 * 鍵は Secret の `PSEUDONYM_KEY` である。鍵を変えると、同じ利用者の仮名と台帳が変わる。
 * 変えるときは、仮名の先頭の版（`v1`）も上げ、台帳の残高を移してから切り替える。
 */
const VERSION = 'v1'

async function hmac(key: string, message: string): Promise<Uint8Array> {
  if (!key) throw new Error('PSEUDONYM_KEY is not set')
  const cryptoKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message)))
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** 利用者 ID（アクセストークンの `sub`）の仮名。記録に残してよい。 */
export async function actorRefOf(key: string, subject: string): Promise<string> {
  return `${VERSION}_${hex(await hmac(key, `actor:${subject}`)).slice(0, 32)}`
}

/** 利用者 ID から、予算を引き当てる台帳を決める。同じ利用者は、いつも同じ台帳になる。 */
export async function ledgerOf(key: string, subject: string): Promise<LedgerName> {
  const digest = await hmac(key, `ledger:${subject}`)
  return LEDGERS[digest[0] % LEDGERS.length]
}

/** 鍵付きハッシュ（16 進）。再送の判定に使う値を、元の値が分からない形で台帳に渡すのに使う。 */
export async function keyedHash(key: string, ...parts: string[]): Promise<string> {
  return hex(await hmac(key, parts.map(part => `${part.length}:${part}`).join('|')))
}

/** 認可（アクセストークンの `jti`）の仮名。`jti` は推測できない値なので、鍵を使わないハッシュにする。 */
export async function grantRefOf(tokenId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tokenId)))
  return `g_${hex(digest).slice(0, 16)}`
}
