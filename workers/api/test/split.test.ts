import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classify } from '../scripts/classify.ts'
import { splitCode } from '../scripts/split-code.ts'
import { splitDocs } from '../scripts/split-docs.ts'
import { hasSources, splitFiles } from '../scripts/split.ts'
import type { Hit } from '../src/rag/config.ts'
import { project } from './project.ts'

const kinds = (chunks: Hit[]) => chunks.map(({ metadata }) => [metadata.kind, metadata.path])

describe('資料の種類', () => {
  it.each([
    ['README.md', 'docs'], ['docs/install.mdx', 'docs'], ['src/router.ts', 'source'], ['src/types.d.ts', 'source'],
    ['src/router.test.ts', 'tests'], ['tests/router.ts', 'tests'], ['specs/request.spec.ts', 'tests'],
  ])('既定のルールは、%s を %s に入れる', (path, index) => {
    expect(classify(path)).toBe(index)
  })
})

describe('ファイルの分割', () => {
  it('Markdown は見出しで分割し、コードブロックの中の # を見出しにしない', () => {
    const guide = '# Getting Started\n\nInstall the package.\n\n## Installation\n\n```sh\n# not a heading\npnpm add hono\n```\n\n## Usage\n\nCreate your first application.\n'
    const chunks = splitDocs('guide.md', guide)
    expect(chunks.map(chunk => chunk.split('\n')[0])).toEqual(['# Getting Started', '## Installation', '## Usage'])
    expect(chunks[1]).toContain('# not a heading')
    expect(chunks.join('')).toBe(guide)

    expect(splitDocs('page.mdx', 'Intro\n\n# Title\n\n<Example />\n').map(chunk => chunk.trim())).toEqual(['Intro', '# Title\n\n<Example />'])
    expect(splitDocs('broken.mdx', '# A\n\n<Unclosed\n\n# B\n')).toHaveLength(2)
  })

  it('コードはトップレベルの宣言で分割し、1800 文字を超えるクラスをメンバーごとに分割する', () => {
    const small = splitCode('user.ts', "import { db } from './db'\nexport interface User { id: string }\nexport class UserService {\n  getUser(id: string) { return db.find(id) }\n}\n")
    expect(small).toHaveLength(3)
    expect(small[2]).toMatch(/export class UserService \{\n  getUser/)

    const methods = Array.from({ length: 70 }, (_, i) => `  method${i}() { return "value ${i}" }`).join('\n')
    const large = splitCode('service.tsx', `export class Service {\n${methods}\n}\nexport const View = () => <b>ok</b>`)
    expect(large).toHaveLength(71)
    expect(large[69]).toBe('// Class: Service\n\n  method69() { return "value 69" }')
    expect(large[70]).toContain('<b>ok</b>')
  })

  it('長い部分は 1800 文字以内に分割し、10 KiB を超える metadata は登録の前に見つける', async () => {
    const chunks = await splitFiles(project({ 'long.md': '# Intro\n\n' + '長い説明です。'.repeat(800), 'twice.ts': 'same()\nsame()' }))
    const docs = chunks.filter(({ metadata }) => metadata.kind === 'docs')
    expect(docs.length).toBeGreaterThan(1)
    for (const { metadata } of docs) expect(metadata.text.length).toBeLessThanOrEqual(1800)
    // 同じファイルの同じ本文は同じ ID になり、1 件にまとまる。
    expect(chunks).toHaveLength(docs.length + 1)

    await expect(splitFiles(project({ 'control.md': '\u0001'.repeat(1800) }))).rejects.toThrow('Metadata exceeds 10KiB: control.md')
  })
})

describe('ファイルの収集', () => {
  it('収集元の下にある対象のファイルだけを集め、種類を決める', async () => {
    const config = project({
      'README.md': '# Hono\n\nFast web framework.',
      'docs/guide.mdx': '# Guide\n\n<Example />',
      'src/router.ts': 'export const router = 1',
      'src/router.test.ts': 'test("router", () => {})',
      'tests/e2e.mjs': 'run()',
      'src/app.min.js': 'minified()',
      'src/main.go': 'package main',
      'node_modules/pkg/index.js': 'dependency()',
      'packages/web/dist/out.js': 'built()',
      '.github/PULL_REQUEST_TEMPLATE.md': '# Template',
    })
    symlinkSync(join(config.root, 'src/router.ts'), join(config.root, 'src/link.ts'))

    const chunks = await splitFiles(config)
    expect(kinds(chunks)).toEqual([['docs', 'README.md'], ['docs', 'docs/guide.mdx'], ['tests', 'src/router.test.ts'], ['source', 'src/router.ts'], ['tests', 'tests/e2e.mjs']])
    const text = '# Hono\n\nFast web framework.'
    expect(chunks[0]).toEqual({
      id: createHash('sha256').update(JSON.stringify(['repo', 'README.md', text])).digest('hex'),
      metadata: { repository: 'repo', commit: undefined, kind: 'docs', path: 'README.md', text },
    })

    // ディレクトリのシンボリックリンクを include に書いても、root の外にあるファイルは集めない。
    mkdirSync(join(config.dir, 'outside'))
    writeFileSync(join(config.dir, 'outside/secret.md'), '# Secret')
    symlinkSync(join(config.dir, 'outside'), join(config.root, 'linked'))
    expect(kinds(await splitFiles({ ...config, include: [...config.include, 'linked/**/*.md'] }))).toEqual(kinds(chunks))
  })

  it('Git の履歴ではなく、ディレクトリにある今のファイルを読む', async () => {
    const config = project({ 'src/a.ts': 'export const committed = true' })
    const git = (...args: string[]) => execFileSync('git', ['-C', config.root, ...args], { encoding: 'utf8' })
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'snapshot')
    writeFileSync(join(config.root, 'src/a.ts'), 'export const edited = true')
    writeFileSync(join(config.root, 'src/new.ts'), 'export const untracked = true')

    const chunks = await splitFiles(config)
    expect(chunks.map(({ metadata }) => metadata.text)).toEqual(['export const edited = true', 'export const untracked = true'])
    expect(new Set(chunks.map(({ metadata }) => metadata.commit))).toEqual(new Set([git('rev-parse', 'HEAD').trim()]))

    // Git リポジトリの内側にあるだけのディレクトリには、外側のリポジトリのコミットを付けない。
    const [nested] = await splitFiles({ ...config, root: join(config.root, 'src') })
    expect(nested.metadata).toMatchObject({ repository: 'src', path: 'a.ts', commit: undefined })
  })

  it('include、exclude、classify を変えると、集める場所と拡張子と種類を変えられる', async () => {
    const config = project({
      'README.md': '# Shop',
      'packages/api/handler.py': 'def handler():\n    return 1',
      'packages/api/schema.sql': 'create table orders (id int);',
      'packages/web/page.tsx': 'export const Page = () => <main />',
      'packages/web/legacy/old.tsx': 'export const Old = () => null',
    }, {
      include: ['README.md', 'packages/api/**/*.{py,sql}', 'packages/web/**/*.tsx'],
      exclude: ['**/legacy/**'],
      indexes: { api: 'API を確認する必要があるか？', web: '画面を確認する必要があるか？' },
      classify: path => path.startsWith('packages/api/') ? 'api' : path.startsWith('packages/web/') ? 'web' : undefined,
    })
    expect((await splitFiles(config)).map(({ metadata }) => [metadata.kind, metadata.path, metadata.text])).toEqual([
      ['api', 'packages/api/handler.py', 'def handler():\n    return 1'],
      ['api', 'packages/api/schema.sql', 'create table orders (id int);'],
      ['web', 'packages/web/page.tsx', 'export const Page = () => <main />'],
    ])
  })

  it('登録できる資料がないときは、理由を付けて失敗する', async () => {
    const unknown = project({ 'README.md': '# Shop' }, { classify: () => 'guides' })
    await expect(splitFiles(unknown)).rejects.toThrow('classify returned unknown index "guides": README.md')
    await expect(splitFiles({ ...unknown, include: ['docs/**/*.md'] })).rejects.toThrow('No files match include')
    await expect(splitFiles({ ...unknown, classify: () => undefined })).rejects.toThrow('No text to register')
    await expect(splitFiles({ ...unknown, root: join(unknown.root, 'missing') })).rejects.toThrow('ENOENT')
  })

  it('収集元のディレクトリに、ファイルがあるかを調べる', () => {
    const { root, dir } = project({ 'README.md': '# Shop' })
    mkdirSync(join(dir, 'empty'))
    expect([root, join(dir, 'empty'), join(dir, 'missing'), join(root, 'README.md')].map(hasSources)).toEqual([true, false, false, false])
  })
})
