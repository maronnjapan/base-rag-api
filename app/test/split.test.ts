import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { classify } from '../scripts/classify.ts'
import { splitCode } from '../scripts/split-code.ts'
import { splitDocs } from '../scripts/split-docs.ts'
import { splitFiles } from '../scripts/split.ts'
import { project } from './project.ts'

test('classify は SPEC §11 の分類例どおりに Index を決める', () => {
  const examples = {
    'README.md': 'docs', 'docs/install.mdx': 'docs', 'src/router.ts': 'source', 'src/types.d.ts': 'source',
    'src/router.test.ts': 'tests', 'tests/router.ts': 'tests', 'specs/request.spec.ts': 'tests',
  }
  for (const [path, index] of Object.entries(examples)) assert.equal(classify(path), index, path)
})

test('splitDocs は Markdown AST の見出しで分割し、コードブロック内の # を見出しにしない', () => {
  const guide = '# Getting Started\n\nInstall the package.\n\n## Installation\n\n```sh\n# not a heading\npnpm add hono\n```\n\n## Usage\n\nCreate your first application.\n'
  const chunks = splitDocs('guide.md', guide)
  assert.deepEqual(chunks.map(chunk => chunk.split('\n')[0]), ['# Getting Started', '## Installation', '## Usage'])
  assert.match(chunks[1], /# not a heading/)
  assert.equal(chunks.join(''), guide)

  assert.deepEqual(splitDocs('page.mdx', 'Intro\n\n# Title\n\n<Example />\n').map(chunk => chunk.trim()), ['Intro', '# Title\n\n<Example />'])
  assert.equal(splitDocs('broken.mdx', '# A\n\n<Unclosed\n\n# B\n').length, 2)
})

test('splitCode はトップレベルの宣言で分割し、1800 文字を超えるクラスをメンバー単位にする', () => {
  const small = splitCode('user.ts', "import { db } from './db'\nexport interface User { id: string }\nexport class UserService {\n  getUser(id: string) { return db.find(id) }\n}\n")
  assert.equal(small.length, 3)
  assert.match(small[2], /export class UserService \{\n  getUser/)

  const methods = Array.from({ length: 70 }, (_, i) => `  method${i}() { return "value ${i}" }`).join('\n')
  const large = splitCode('service.tsx', `export class Service {\n${methods}\n}\nexport const View = () => <b>ok</b>`)
  assert.equal(large.length, 71)
  assert.equal(large[69], '// Class: Service\n\n  method69() { return "value 69" }')
  assert.match(large[70], /<b>ok<\/b>/)
})

test('splitFiles は指定ディレクトリ配下の対象ファイルを集め、種類ごとの Index に振り分ける', async t => {
  const config = project(t, {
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
  assert.deepEqual(chunks.map(({ metadata }) => [metadata.kind, metadata.path]), [
    ['docs', 'README.md'], ['docs', 'docs/guide.mdx'], ['tests', 'src/router.test.ts'], ['source', 'src/router.ts'], ['tests', 'tests/e2e.mjs'],
  ])
  const text = '# Hono\n\nFast web framework.'
  assert.deepEqual(chunks[0], {
    id: createHash('sha256').update(JSON.stringify(['repo', 'README.md', text])).digest('hex'),
    metadata: { repository: 'repo', commit: undefined, kind: 'docs', path: 'README.md', text },
  })

  // ディレクトリのシンボリックリンクを include で名指ししても、root の外にあるファイルは集めない。
  mkdirSync(join(config.dir, 'outside'))
  writeFileSync(join(config.dir, 'outside/secret.md'), '# Secret')
  symlinkSync(join(config.dir, 'outside'), join(config.root, 'linked'))
  const named = await splitFiles({ ...config, include: [...config.include, 'linked/**/*.md'] })
  assert.deepEqual(named.map(({ metadata }) => metadata.path), chunks.map(({ metadata }) => metadata.path))
})

test('splitFiles は Git の履歴ではなくディレクトリ上の現在のファイルを読む', async t => {
  const config = project(t, { 'src/a.ts': 'export const committed = true' })
  const git = (...args: string[]) => execFileSync('git', ['-C', config.root, ...args], { encoding: 'utf8' })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'snapshot')
  writeFileSync(join(config.root, 'src/a.ts'), 'export const edited = true')
  writeFileSync(join(config.root, 'src/new.ts'), 'export const untracked = true')

  const chunks = await splitFiles(config)
  assert.deepEqual(chunks.map(({ metadata }) => metadata.text), ['export const edited = true', 'export const untracked = true'])
  assert.ok(chunks.every(({ metadata }) => metadata.commit === git('rev-parse', 'HEAD').trim()))

  // Git リポジトリの内側にあるだけのディレクトリには、外側のリポジトリの commit を付けない。
  const [nested] = await splitFiles({ ...config, root: join(config.root, 'src') })
  assert.deepEqual([nested.metadata.repository, nested.metadata.path, nested.metadata.commit], ['src', 'a.ts', undefined])
})

test('include・exclude・classify を変えると、収集する場所・拡張子・保存先を変えられる', async t => {
  const config = project(t, {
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
  assert.deepEqual((await splitFiles(config)).map(({ metadata }) => [metadata.kind, metadata.path, metadata.text]), [
    ['api', 'packages/api/handler.py', 'def handler():\n    return 1'],
    ['api', 'packages/api/schema.sql', 'create table orders (id int);'],
    ['web', 'packages/web/page.tsx', 'export const Page = () => <main />'],
  ])

  const unknown = project(t, { 'README.md': '# Shop' }, { classify: () => 'guides' })
  await assert.rejects(splitFiles(unknown), /unknown index "guides": README\.md/)
  await assert.rejects(splitFiles({ ...unknown, include: ['docs/**/*.md'] }), /No files match include/)
  await assert.rejects(splitFiles({ ...unknown, root: join(unknown.root, 'missing') }), /ENOENT/)
})

test('長いセクションは 1800 文字以内に追加分割し、10KiB を超える metadata は登録前に検出する', async t => {
  const long = project(t, { 'long.md': '# Intro\n\n' + '長い説明です。'.repeat(800), 'twice.ts': 'same()\nsame()' })
  const chunks = await splitFiles(long)
  const docs = chunks.filter(({ metadata }) => metadata.kind === 'docs')
  assert.ok(docs.length > 1)
  assert.ok(docs.every(({ metadata }) => metadata.text.length <= 1800))
  assert.equal(chunks.length, docs.length + 1, '同じファイル内の同じ本文は同じ ID になり、1 件にまとまる')

  const huge = project(t, { 'control.md': '\u0001'.repeat(1800) })
  await assert.rejects(splitFiles(huge), /Metadata exceeds 10KiB: control\.md/)
})
