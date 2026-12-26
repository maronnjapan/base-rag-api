// 認可サーバーの D1 に、最初のクライアントと利用者を登録します。
//
// 登録には、maronn-oidc が生成した registerClient() と registerUser() をそのまま使います。
// SQL をこのスクリプトに書き写さないので、OP を作り直してテーブルが変わっても、登録の内容は食い違いません。
// D1 への書き込みは `cf d1 query` で送ります。値は SQL に埋め込まず、パラメーターとして渡します。
//
// 使い方（setup.sh が実行します）:
//   node --experimental-transform-types --disable-warning=ExperimentalWarning \
//     --import ./ts-resolve.mjs register.mjs < 依頼の JSON
//
// --experimental-transform-types は、生成されたコードが enum を使っているために必要です。
// 依頼の JSON は標準入力で受け取ります。パスワードを、コマンドの引数に出さないためです。
// 結果は JSON で出力します。シークレットとパスワードは出力しません。
import { spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** アプリに渡す権限です。質問する権限と、3 種類の資料を検索する権限です。 */
const APP_SCOPE = ['openid', 'rag:query', 'rag:docs', 'rag:source', 'rag:tests']
/** 管理用のサーバーに渡す権限です。利用者のログインを伴わないので、openid は入れません。 */
const ADMIN_SCOPE = ['rag:query', 'rag:docs', 'rag:source', 'rag:tests']
/** 定期試験に渡す権限です。Monitor Worker が求める権限（workers/monitor/src/probe.ts）と同じにします。 */
const MONITOR_SCOPE = ['rag:query', 'rag:docs']

const sha256 = text => createHash('sha256').update(text).digest('hex')

/**
 * `?` の位置を、文字列の中のものを除いて返します。
 * 生成された SQL は文字列の中に `?` を書きませんが、書かれていても数え違えないようにしています。
 */
function placeholderPositions(sql) {
  const positions = []
  let quote = ''
  for (let index = 0; index < sql.length; index++) {
    const char = sql[index]
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (char === '?') {
      positions.push(index)
    }
  }
  return positions
}

/**
 * D1 の REST API に送れる形に直します。
 *
 * REST API のパラメーターは文字列の配列です（`cf schema d1 query` で確かめました）。
 * そのため、null は SQL の NULL に書き換え、数値は文字列にして渡します。
 * 数値の列（BIGINT など）に入れた文字列は、SQLite が数値に変換して保存します。
 */
export function toRestStatement(statement) {
  const positions = placeholderPositions(statement.sql)
  if (positions.length !== statement.params.length) throw new Error('SQL の ? の数と、パラメーターの数が合いません。')
  let sql = ''
  let from = 0
  const params = []
  statement.params.forEach((value, index) => {
    if (value === null) {
      sql += `${statement.sql.slice(from, positions[index])}NULL`
      from = positions[index] + 1
    } else {
      params.push(String(value))
    }
  })
  return { sql: sql + statement.sql.slice(from), params }
}

/** `cf d1 query` を使う SqlDatabase（生成された db/database.ts の形）です。 */
export function cfDatabase({ bin, cwd, databaseId, env = process.env, spawn = spawnSync }) {
  function query(statement) {
    const body = JSON.stringify(toRestStatement(statement))
    const result = spawn(bin, ['d1', 'query', databaseId, '--body', body], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
    if (result.error) throw new Error(`cf を実行できませんでした: ${result.error.message}`)
    if (result.status !== 0) throw new Error(`cf d1 query が失敗しました。\n${(result.stderr || result.stdout || '').trim().slice(-2000)}`)
    let parsed
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw new Error('cf d1 query の出力を JSON として読めませんでした。')
    }
    // 結果は、文ごとの結果の配列で返ります。送る文は 1 つなので、先頭を読みます。
    const first = Array.isArray(parsed) ? parsed[0] : parsed
    if (!first || first.success === false) throw new Error('D1 が SQL の実行に失敗したと応答しました。')
    return first
  }
  return {
    async all(statement) {
      return query(statement).results ?? []
    },
    async run(statement) {
      return { changes: query(statement).meta?.changes ?? 0 }
    },
  }
}

/** クライアント証明書（PEM）から、登録する公開鍵（JWK）を作ります。x5c には、証明書の DER を Base64 にしたものを入れます。 */
export function certificateJwkOf(pem) {
  const certificate = new X509Certificate(pem)
  const jwk = certificate.publicKey.export({ format: 'jwk' })
  const alg = jwk.kty === 'RSA' ? 'RS256' : jwk.kty === 'EC' && jwk.crv === 'P-256' ? 'ES256' : undefined
  if (!alg) throw new Error('クライアント証明書の鍵は、RSA か P-256 の楕円曲線にしてください。')
  return { ...jwk, use: 'sig', alg, x5c: [certificate.raw.toString('base64')] }
}

/** 依頼の内容から、registerClient() に渡すクライアントを組み立てます。 */
export function clientRegistrationsOf(request, readSecret) {
  const clients = []
  if (request.app?.certificateFile) {
    // 利用者がログインするアプリのうち、サーバーで動いてクライアント証明書を持てるものです。
    // 証明書でクライアントを認証し、利用者のアクセストークンとリフレッシュトークンを同じ証明書に結び付けます。
    clients.push({
      clientId: request.app.clientId,
      clientName: request.app.clientName,
      clientType: 'confidential',
      redirectUris: request.app.redirectUris,
      grantTypes: ['authorization_code', 'refresh_token'],
      tokenEndpointAuthMethods: ['self_signed_tls_client_auth'],
      scope: APP_SCOPE,
      dpopBoundAccessTokens: false,
      tlsClientCertificateBoundAccessTokens: true,
      keys: { self_signed_tls_client_auth: { keys: [certificateJwkOf(readFileSync(request.app.certificateFile, 'utf8'))] } },
    })
  } else if (request.app) {
    clients.push({
      clientId: request.app.clientId,
      clientName: request.app.clientName,
      clientType: 'public',
      redirectUris: request.app.redirectUris,
      grantTypes: ['authorization_code', 'refresh_token'],
      tokenEndpointAuthMethods: ['none'],
      scope: APP_SCOPE,
      // アクセストークンを、アプリが持つ DPoP の鍵に結び付けます。PKCE は、認可サーバーがすべてのクライアントに求めます。
      dpopBoundAccessTokens: true,
    })
  }
  if (request.admin) {
    clients.push({
      clientId: request.admin.clientId,
      clientName: request.admin.clientName,
      clientType: 'confidential',
      redirectUris: [],
      grantTypes: ['client_credentials'],
      tokenEndpointAuthMethods: ['self_signed_tls_client_auth'],
      // アクセストークンを、クライアント証明書に結び付けます。
      tlsClientCertificateBoundAccessTokens: true,
      scope: ADMIN_SCOPE,
      keys: { self_signed_tls_client_auth: { keys: [certificateJwkOf(readFileSync(request.admin.certificateFile, 'utf8'))] } },
    })
  }
  if (request.monitor) {
    clients.push({
      clientId: request.monitor.clientId,
      clientName: request.monitor.clientName,
      clientType: 'confidential',
      clientSecret: readSecret(request.monitor.secretName),
      redirectUris: [],
      grantTypes: ['client_credentials'],
      tokenEndpointAuthMethods: ['client_secret_basic'],
      dpopBoundAccessTokens: true,
      scope: MONITOR_SCOPE,
    })
  }
  return clients
}

/** 登録の内容を表すハッシュです。前回と同じ内容なら、D1 に書き込まずに済ませます。シークレットは、ハッシュにしてから含めます。 */
export function fingerprintOf(client) {
  const { clientSecret, ...rest } = client
  return sha256(JSON.stringify({ ...rest, clientSecretDigest: clientSecret === undefined ? null : sha256(clientSecret) }))
}

/**
 * クライアントと利用者を登録します。
 *
 * クライアントは、D1 に行があり、内容が前回の登録と同じなら書き込みません。
 * 利用者は、登録済みなら書き込みません。登録し直すと、パスワードが置き換わるためです。
 */
export async function register({ db, clients, user, known = {}, dryRun = false, registerClient, registerUser }) {
  const result = { clients: [], user: null }
  for (const client of clients) {
    const fingerprint = fingerprintOf(client)
    if (dryRun) {
      result.clients.push({ clientId: client.clientId, action: 'planned', fingerprint })
      continue
    }
    const exists = (await db.all({ sql: 'SELECT id FROM clients WHERE id = ? AND is_deleted = FALSE', params: [client.clientId] })).length > 0
    if (exists && known[client.clientId] === fingerprint) {
      result.clients.push({ clientId: client.clientId, action: 'unchanged', fingerprint })
      continue
    }
    await registerClient(db, client)
    result.clients.push({ clientId: client.clientId, action: exists ? 'updated' : 'created', fingerprint })
  }
  if (user) {
    if (dryRun) {
      result.user = { sub: user.sub, action: 'planned' }
    } else {
      const exists = (await db.all({ sql: 'SELECT id FROM users WHERE id = ?', params: [user.sub] })).length > 0
      if (exists && !user.reset) {
        result.user = { sub: user.sub, action: 'kept' }
      } else {
        const { reset: _reset, ...claims } = user
        if (!claims.email) delete claims.email
        await registerUser(db, claims)
        result.user = { sub: user.sub, action: exists ? 'updated' : 'created' }
      }
    }
  }
  return result
}

/** 生成された OP の登録用の関数を読み込みます。 */
export async function loadProviderFunctions(providerDir) {
  const load = file => import(pathToFileURL(join(providerDir, 'db', file)).href)
  const [{ registerClient }, { registerUser }] = await Promise.all([load('clients.ts'), load('users.ts')])
  return { registerClient, registerUser }
}

if (import.meta.main) {
  try {
    const request = JSON.parse(readFileSync(0, 'utf8'))
    const secrets = request.secretsFile && existsSync(request.secretsFile) ? JSON.parse(readFileSync(request.secretsFile, 'utf8')) : {}
    const readSecret = name => {
      if (typeof secrets[name] === 'string' && secrets[name] !== '') return secrets[name]
      // --dry-run では、シークレットをまだ作っていないことがあります。予定を表示するだけなので、仮の値を使います。
      // シークレットがあるときは、--dry-run でも本物を読みます。前回の登録と同じ内容かどうかを、ハッシュで比べるためです。
      if (request.dryRun) return 'dry-run'
      throw new Error(`シークレットの保管ファイルに ${name} がありません。`)
    }
    const clients = clientRegistrationsOf(request, readSecret)
    const db = request.dryRun ? undefined : cfDatabase({ bin: request.cf.bin, cwd: request.cf.cwd, databaseId: request.cf.databaseId })
    const functions = request.dryRun ? {} : await loadProviderFunctions(request.providerDir)
    const result = await register({ db, clients, user: request.user, known: request.known, dryRun: request.dryRun, ...functions })
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
