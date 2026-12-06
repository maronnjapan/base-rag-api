import { basename, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { defaultsFor, kindSchema, modeSchema, nameSchema, projectSchema, type Project } from './config.ts'

export function terminal() {
  let muted = false
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stderr.write(chunk)
      done()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: true })
  const stop = new AbortController()
  rl.on('SIGINT', () => stop.abort())
  rl.on('close', () => stop.abort())
  return {
    async ask(label: string, fallback = '') {
      const suffix = fallback ? ` [${fallback}]` : ''
      return (await rl.question(`${label}${suffix}: `, { signal: stop.signal })).trim() || fallback
    },
    async secret(label: string) {
      process.stderr.write(`${label}: `)
      muted = true
      try {
        return (await rl.question('', { signal: stop.signal })).trim()
      } finally {
        muted = false
        process.stderr.write('\n')
      }
    },
    close() { rl.close() },
  }
}

export type Terminal = ReturnType<typeof terminal>

export async function configure(ui: Terminal, root: string, from: string, saved?: Project) {
  const folder = await ui.ask('索引を作るローカル Git リポジトリ', saved ? resolve(root, saved.repository) : from)
  const repo = resolve(from, folder)
  const slug = basename(repo).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const workerDefault = slug && /^[a-z]/.test(slug) ? `${slug.slice(0, 40)}-rag` : 'project-rag'
  const worker = nameSchema.parse(await ui.ask('Cloudflare Worker 名', saved?.worker ?? workerDefault))
  const names = (await ui.ask('インデックス名（カンマ区切り、追加・削除・改名可）',
    saved?.indexes.map(i => i.name).join(',') ?? 'source,tests,docs')).split(',').map(s => nameSchema.parse(s.trim()))
  const indexes = []
  console.log('対象・除外にはリポジトリ相対のディレクトリ、ファイル、glob を指定できます。複数は ; で区切ります。')
  for (const name of names) {
    const previous = saved?.indexes.find(i => i.name === name)
    const kind = kindSchema.parse(await ui.ask(`[${name}] 資料の種類 (source/tests/docs)`,
      previous?.kind ?? (name === 'tests' || name === 'docs' ? name : 'source')))
    const defaults = previous?.kind === kind ? previous : defaultsFor(name, kind)
    const include = await ui.ask(`[${name}] 対象パス`, defaults.paths.join(';'))
    const exclude = await ui.ask(`[${name}] 除外パス（- で除外なし）`, defaults.exclude.join(';') || '-')
    const description = await ui.ask(`[${name}] 検索先を決めるための説明`, defaults.description)
    indexes.push({
      name, kind, paths: include.split(';'), exclude: exclude === '-' ? [] : exclude.split(';'), description,
    })
  }
  const mode = modeSchema.parse(await ui.ask('回答モデルの選択 (auto/cloudflare/claude)', saved?.mode ?? 'auto'))
  return projectSchema.parse({
    repository: relative(root, repo) || '.', worker, indexes, mode,
    cloudflareModel: saved?.cloudflareModel, claudeModel: saved?.claudeModel,
  })
}
