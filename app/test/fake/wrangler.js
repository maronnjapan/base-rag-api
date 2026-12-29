// テスト用の偽の Wrangler。Cloudflare には接続しない。
// 受け取った引数を FAKE_DIR の wrangler.log に、状態を state.json に書く。シークレットは名前だけを残す。
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2), dir = process.env.FAKE_DIR, stateFile = join(dir, 'state.json')
const state = { signedIn: false, tokenWorks: true, accounts: [{ id: 'a'.repeat(32), name: 'テスト用のアカウント' }], indexes: [], upserts: [], deploys: [], ...(existsSync(stateFile) && JSON.parse(readFileSync(stateFile, 'utf8'))) }
const save = () => writeFileSync(stateFile, JSON.stringify(state))
appendFileSync(join(dir, 'wrangler.log'), `${args.join(' ')}\n`)

const [first, second, third] = args, command = `${first} ${second}`
if (first === 'whoami') {
  console.log(JSON.stringify(state.signedIn ? { loggedIn: true, accounts: state.accounts } : { loggedIn: false }))
  process.exit(state.signedIn ? 0 : 1)
}
if (first === 'login') {
  state.signedIn = true
  save()
} else if (command === 'auth token') {
  console.log(JSON.stringify({ type: 'oauth', token: state.tokenWorks ? 'oauth-token' : 'weak-token' }))
} else if (command === 'vectorize get') {
  process.exit(state.indexes.includes(third) ? 0 : 1)
} else if (command === 'vectorize create') {
  state.indexes.push(third)
  save()
} else if (command === 'vectorize upsert') {
  state.upserts.push([third, readFileSync(args[3].slice('--file='.length), 'utf8').split('\n').filter(Boolean).length])
  save()
} else if (first === 'deploy') {
  const file = args[args.indexOf('--secrets-file') + 1]
  state.deploys.push({ secrets: Object.keys(JSON.parse(readFileSync(file, 'utf8'))), mode: statSync(file).mode & 0o777, file })
  save()
  appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, `${JSON.stringify({ type: 'deploy', targets: ['https://sample-rag.example.workers.dev'] })}\n`)
} else {
  console.error(`偽の Wrangler が知らないコマンド: ${args.join(' ')}`)
  process.exit(64)
}
