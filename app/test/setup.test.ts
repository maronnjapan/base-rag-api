import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { embedWith } from '../scripts/cloudflare.ts'
import { readEnvFile, writeEnvValue } from '../scripts/env-file.ts'
import { buildIndexes } from '../scripts/index.ts'
import { project } from './project.ts'
import { hasTerminal, runInTerminal } from './terminal.ts'

const root = join(import.meta.dirname, '../..')

/** このリポジトリの setup.sh を、偽の Wrangler と偽の fetch で動かせる一時ディレクトリに写す。 */
function workspace(t: TestContext, state: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-setup-')), fake = join(dir, 'fake')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const copy = join(dir, 'copy'), bin = join(dir, 'bin'), sample = join(dir, 'sample')
  for (const path of [copy, bin, fake, sample, join(copy, 'node_modules/wrangler/bin')]) mkdirSync(path, { recursive: true })
  for (const path of ['setup.sh', 'package.json', 'app/scripts', 'app/src']) cpSync(join(root, path), join(copy, path), { recursive: true })
  for (const name of readdirSync(join(root, 'node_modules'))) if (name !== 'wrangler') symlinkSync(join(root, 'node_modules', name), join(copy, 'node_modules', name))
  cpSync(join(root, 'app/test/fake/wrangler.js'), join(copy, 'node_modules/wrangler/bin/wrangler.js'))
  writeFileSync(join(copy, 'node_modules/wrangler/package.json'), '{"type":"module"}')
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho "pnpm $*"\n', { mode: 0o755 })
  // 利用者が、rag.config.ts の root に収集元のディレクトリを書く操作。
  const setRoot = (path: string) => writeFileSync(join(copy, 'rag.config.ts'), readFileSync(join(root, 'rag.config.ts'), 'utf8')
    .replace("name: 'oss'", "name: 'sample'").replace("'repositories/hono'", JSON.stringify(path)))
  setRoot(sample)
  writeFileSync(join(sample, 'README.md'), '# Sample\n\nInstall it.')
  writeFileSync(join(sample, 'index.ts'), Array.from({ length: 20 }, (_, i) => `export const value${i} = ${i}`).join('\n'))
  writeFileSync(join(fake, 'state.json'), JSON.stringify(state))
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLOUDFLARE_|CF_|WORKERS_AI_|AI_GATEWAY_|ANTHROPIC_|NODE_|RAG_)/.test(name)))
  const env = { ...inherited, PATH: `${bin}:${process.env.PATH}`, FAKE_DIR: fake, NODE_OPTIONS: `--import=${join(root, 'app/test/fake/fetch.js')}`, RAG_SETUP_WAIT_SECONDS: '0' }
  const lines = (name: string) => existsSync(join(fake, name)) ? readFileSync(join(fake, name), 'utf8').split('\n').filter(Boolean) : []
  return { copy, sample, setRoot, env, lines, state: () => JSON.parse(readFileSync(join(fake, 'state.json'), 'utf8')), clear: () => ['wrangler.log', 'fetch.log'].forEach(name => rmSync(join(fake, name), { force: true })) }
}

const KEYS = { AI_GATEWAY_API_KEY: 'vercel-good-key', ANTHROPIC_API_KEY: 'anthropic-good-key' }

test('setup.sh は、端末で必要な値を受け取りながら、資料の登録からデプロイと応答の確認まで進む', { skip: !hasTerminal && 'util-linux の script がない' }, async t => {
  const { copy, sample, setRoot, env, lines, state, clear } = workspace(t)
  // 収集元のディレクトリを指定していない状態から始める。案内のあとに root を書くと、続きへ進む。
  setRoot('not-found')
  const { status, output, unanswered } = await runInTerminal(['./setup.sh'], {
    cwd: copy, env, answers: [[/ファイルがありません[\s\S]*root に[\s\S]*Enter キーを押してください/, () => { setRoot(sample); return '' }], [/AI_GATEWAY_API_KEY（/, 'vercel-bad-key'], [/受け付けられませんでした[\s\S]*AI_GATEWAY_API_KEY（/, KEYS.AI_GATEWAY_API_KEY], [/ANTHROPIC_API_KEY（/, KEYS.ANTHROPIC_API_KEY]],
  })
  assert.equal(status, 0, output)
  assert.deepEqual(unanswered, [])
  assert.match(output, /pnpm install --frozen-lockfile/)
  assert.ok(output.includes(`収集元: ${sample}`) && !existsSync(join(copy, 'not-found')))
  assert.match(output, /Vercel AI Gateway の API キー[\s\S]*開くページ: https:\/\/vercel\.com\//)
  assert.match(output, /回答: インストールして使います/)
  assert.match(output, /API の URL: https:\/\/sample-rag\.example\.workers\.dev\/rag/)

  const { indexes, upserts, deploys } = state()
  assert.deepEqual(indexes, ['sample-docs', 'sample-source', 'sample-tests'])
  assert.deepEqual(upserts, [['sample-docs', 1], ['sample-source', 20]])
  assert.deepEqual(deploys.map(({ secrets, mode }: { secrets: string[]; mode: number }) => [secrets, mode]), [[['AI_GATEWAY_API_KEY', 'ANTHROPIC_API_KEY', 'RAG_API_KEY'], 0o600]])
  // シークレットを書いた一時ファイルは残さず、値を画面と Wrangler の引数に出さない。
  assert.ok(!existsSync(deploys[0].file))
  const saved = readEnvFile(join(copy, '.dev.vars'))
  assert.equal(saved.AI_GATEWAY_API_KEY, KEYS.AI_GATEWAY_API_KEY)
  assert.equal(statSync(join(copy, '.dev.vars')).mode & 0o777, 0o600)
  for (const value of ['vercel-bad-key', ...Object.values(saved), 'oauth-token']) assert.ok(!output.includes(value!) && !lines('wrangler.log').join('\n').includes(value!), '秘密の値が表示されている')
  assert.equal(JSON.parse(readFileSync(join(copy, 'wrangler.jsonc'), 'utf8')).account_id, 'a'.repeat(32))
  assert.ok(!existsSync(join(copy, 'data/source.ndjson.partial')))

  // 再実行では、質問せずに終わる。Index、Embedding、ベクトルの送信はやり直さない。
  clear()
  const again = await runInTerminal(['./setup.sh'], { cwd: copy, env, answers: [] })
  assert.equal(again.status, 0, again.output)
  assert.ok(!lines('wrangler.log').some(line => /^(login|vectorize (create|upsert))/.test(line)))
  assert.ok(!lines('fetch.log').some(line => line.startsWith('api.cloudflare.com')))
  assert.deepEqual(readEnvFile(join(copy, '.dev.vars')), saved)
})

test('setup.sh は、端末でないときに足りない値を示して止まり、環境変数で渡すと最後まで進む', async t => {
  const { copy, sample, setRoot, env, state } = workspace(t, { signedIn: true })
  const run = (extra = {}, ...args: string[]) => spawnSync('./setup.sh', args, { cwd: copy, env: { ...env, ...extra }, encoding: 'utf8', input: '' })
  setRoot('not-found')
  const unspecified = run(KEYS)
  assert.equal(unspecified.status, 1)
  assert.match(unspecified.stderr, /収集元のディレクトリにファイルがありません: .*not-found\n.*rag\.config\.ts の root/)
  setRoot(sample)
  const missing = run()
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /AI_GATEWAY_API_KEY がないか、使えません/)
  const local = run(KEYS, '--no-deploy')
  assert.equal(local.status, 0, local.stdout + local.stderr)
  assert.equal(state().deploys.length, 0)
  const done = run(KEYS)
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.equal(state().deploys.length, 1)
})

test('サインインの認証情報で Workers AI を呼べないときは、API トークンの入力を求める', { skip: !hasTerminal && 'util-linux の script がない' }, async t => {
  const { copy, env } = workspace(t, { signedIn: true, tokenWorks: false })
  const { status, output } = await runInTerminal(['./setup.sh', '--no-deploy'], { cwd: copy, env: { ...env, ...KEYS }, answers: [[/Workers AI の API トークン（/, 'manual-token']] })
  assert.equal(status, 0, output)
  assert.match(output, /Use REST API/)
  assert.equal(readEnvFile(join(copy, '.env')).WORKERS_AI_API_TOKEN, 'manual-token')
})

test('embedWith は、混雑と通信の失敗をやり直し、認証の失敗はやり直さない', async t => {
  const responses = [() => { throw new TypeError('fetch failed') }, () => new Response('busy', { status: 429 }), () => new Response('<html>', { status: 502 }), () => Response.json({ success: true, result: { data: [[1]] } })]
  const fetch = t.mock.method(globalThis, 'fetch', async () => (responses.shift() ?? (() => new Response('{}', { status: 403 })))())
  assert.deepEqual(await embedWith('account', 'token', 0)(['text']), [[1]])
  assert.equal(fetch.mock.callCount(), 4)
  await assert.rejects(embedWith('account', 'token', 0)(['text']))
  assert.equal(fetch.mock.callCount(), 5)
})

test('buildIndexes の reuse は、中断した続きから計算し、変わったチャンクだけを Embedding する', async t => {
  const source = (count: number) => Array.from({ length: count }, (_, i) => `export const value${i} = ${i}`).join('\n')
  const config = project(t, { 'src/values.ts': source(40) })
  t.mock.method(console, 'log', () => {})
  const sent: number[] = []
  let failFrom = 3
  const embed = async (text: string[]) => {
    if (sent.length + 1 >= failFrom) throw new Error('stopped')
    sent.push(text.length)
    return text.map(() => Array(1024).fill(0.5))
  }
  await assert.rejects(buildIndexes(config, { embed, reuse: true }), /stopped/)
  failFrom = Infinity
  await buildIndexes(config, { embed, reuse: true })
  assert.deepEqual(sent, [16, 16, 8])

  writeFileSync(join(config.root, 'src/values.ts'), source(41))
  await buildIndexes(config, { embed, reuse: true })
  assert.deepEqual(sent, [16, 16, 8, 1])
  assert.equal(readFileSync(config.indexes[1].file, 'utf8').split('\n').filter(Boolean).length, 41)
  // 別のモデルのベクトルは使い回さない。
  const models = join(dirname(config.indexes[1].file), 'models.json')
  writeFileSync(models, JSON.stringify({ source: 'another-model' }))
  await buildIndexes(config, { embed, reuse: true })
  assert.deepEqual(sent.splice(4), [16, 16, 9])
  // reuse を付けないときは、すべて計算し直す。
  await buildIndexes(config, { embed })
  assert.deepEqual(sent.splice(4), [16, 16, 9])
})

test('writeEnvValue は、ほかの行を残して 1 つの変数だけを書き換える', t => {
  const { dir } = project(t, {}), file = join(dir, '.dev.vars')
  writeFileSync(file, '# メモ\nA=1\nB=old\n')
  writeEnvValue(file, 'B', 'a#b $c')
  writeEnvValue(file, 'C', 'new')
  assert.equal(readFileSync(file, 'utf8'), "# メモ\nA=1\nB='a#b $c'\nC=new\n")
  assert.deepEqual({ ...readEnvFile(file) }, { A: '1', B: 'a#b $c', C: 'new' })
})
