import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { connect } from './cloudflare.ts'
import { projectSchema, workerConfig } from './config.ts'
import { buildCorpus } from './corpus.ts'
import { ingest } from './ingest.ts'
import { configure, terminal, type Terminal } from './prompts.ts'

function save(path: string, value: string) {
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function loadProject(path: string) {
  return projectSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

async function credential(ui: Terminal | undefined, name: string, hidden = true) {
  const supplied = process.env[name]?.trim()
  if (supplied) return supplied
  if (ui) {
    const value = hidden ? await ui.secret(name) : await ui.ask(name)
    if (value) return value
  }
  throw new Error(`${name} is required`)
}

async function applicationKey(ui: Terminal | undefined, path: string) {
  const supplied = process.env.RAG_API_KEY?.trim() || await ui?.secret('RAG_API_KEY（空欄で保存済みキーを使用、初回は自動生成）')
  if (supplied) {
    if (!/^[A-Za-z0-9._~+/-]+=*$/.test(supplied)) throw new Error('RAG_API_KEY must be a Bearer token')
    return supplied
  }
  try {
    writeFileSync(path, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  return readFileSync(path, 'utf8').trim()
}

async function main() {
  const { values } = parseArgs({
    options: { plan: { type: 'boolean' }, config: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  })
  if (values.help) {
    console.log('Usage: ./setup.sh [--plan] [--config path/to/rag.config.json]')
    return
  }
  const root = resolve(import.meta.dirname, '..')
  const from = process.env.RAG_INVOKED_FROM ?? process.cwd()
  const configFile = values.config ? resolve(from, values.config) : join(root, 'rag.config.json')
  const saved = existsSync(configFile) ? loadProject(configFile) : undefined
  const ui = process.stdin.isTTY && process.stderr.isTTY ? terminal() : undefined
  const scratch = join(root, '.rag')
  mkdirSync(scratch, { mode: 0o700, recursive: true })
  const runDir = mkdtempSync(join(scratch, 'run-'))
  try {
    if (values.config && !saved) throw new Error(`Configuration not found: ${configFile}`)
    const project = values.config || !ui ? saved : await configure(ui, root, from, saved)
    if (!project) throw new Error('対話端末で ./setup.sh を実行するか、--config で設定ファイルを指定してください。')
    const corpus = await buildCorpus({ ...project, repository: resolve(dirname(configFile), project.repository) }, runDir)
    console.log(`対象の Git コミット: ${corpus.commit}`)
    for (const i of corpus.indexes) console.log(`  ${i.indexName}: ${i.count} チャンク`)
    if (!corpus.indexes.some(i => i.count)) throw new Error('対象チャンクが 0 件です。コミット済みファイル、種類、対象パスを確認してください。')
    if (!values.config) save(configFile, JSON.stringify(project, null, 2) + '\n')
    const render = (dir: string) => JSON.stringify(workerConfig(project, corpus.indexes, dir, root), null, 2) + '\n'
    const localConfig = join(root, 'wrangler.jsonc')
    if (values.plan) {
      save(localConfig, render(root))
      console.log('ローカル検証完了。生成した wrangler.jsonc でバンドルを検証できます。')
      return
    }

    const account = await credential(ui, 'CLOUDFLARE_ACCOUNT_ID', false)
    if (!/^[0-9a-f]{32}$/i.test(account)) throw new Error('CLOUDFLARE_ACCOUNT_ID must contain 32 hexadecimal characters')
    const token = await credential(ui, 'CLOUDFLARE_API_TOKEN')
    const projectDir = join(scratch, account, project.worker)
    mkdirSync(projectDir, { recursive: true, mode: 0o700 })
    const keyPath = join(projectDir, 'api-key')
    const secrets: Record<string, string> = { AI_GATEWAY_API_KEY: await credential(ui, 'AI_GATEWAY_API_KEY') }
    if (project.mode !== 'cloudflare') secrets.ANTHROPIC_API_KEY = await credential(ui, 'ANTHROPIC_API_KEY')
    secrets.RAG_API_KEY = await applicationKey(ui, keyPath)
    ui?.close()

    const deployConfig = join(runDir, 'wrangler.jsonc')
    const secretsFile = join(runDir, 'secrets.json')
    save(deployConfig, render(runDir))
    const cloud = connect(account, token, root, deployConfig)
    await ingest(cloud, corpus.indexes, runDir)
    save(secretsFile, JSON.stringify(secrets))
    console.log(`Vectorize への反映を確認しました。${project.worker} をデプロイします。`)
    cloud.deploy(secretsFile)
    save(keyPath, secrets.RAG_API_KEY + '\n')
    save(localConfig, render(root))
    console.log(`デプロイ完了。上記 Worker URL の /rag に POST してください。Bearer キーの保存先: ${keyPath}`)
  } finally {
    ui?.close()
    rmSync(runDir, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
