import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fitMetadata, splitFile } from '../scripts/chunks.ts'
import { projectSchema, workerConfig, type BuiltIndex } from '../scripts/config.ts'
import { buildCorpus } from '../scripts/corpus.ts'
import type { Chunk } from '../src/config.ts'

function read(index: BuiltIndex): Chunk[] {
  return readFileSync(index.file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

test('a Git snapshot populates default and custom indexes, including colocated tests and exact paths', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'rag-corpus-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const repo = join(temp, 'sample')
  const out = join(temp, 'out')
  mkdirSync(out)
  for (const dir of ['lib', 'test', 'docs', 'vendor', 'nested/(auth)', 'nested/auth']) mkdirSync(join(repo, dir), { recursive: true })
  const files = {
    'lib/main.tsx': 'export interface Props { name: string }\nexport const View = ({name}: Props) => <b>{name}</b>',
    'lib/main.spec.tsx': 'it("renders", () => render(<View name="A" />))',
    'test/interop.mjs': 'test("import", () => run())',
    'nested/thing.cts': 'export const other = 1',
    'nested/(auth)/login.md': '# Group route',
    'nested/auth/login.md': '# Static route',
    'docs/guide.mdx': '# Start\n\n<Example />\n\n```sh\n# inside a fence\n```\n\n## Options\n\n| a | b |\n|---|---|\n| 1 | 2 |',
    'docs/space name.md': 'An introduction\n\nTitle\n=====\n\ntext',
    'vendor/ignored.ts': 'const vendor = true',
    'lib/app.min.js': 'const minified = true',
    'lib/main.go': 'package main',
  }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content)
  symlinkSync(join(temp, 'outside.ts'), join(repo, 'lib/link.ts'))
  writeFileSync(join(temp, 'outside.ts'), 'const outside = true')
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args])
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'snapshot')
  writeFileSync(join(repo, 'lib/main.tsx'), 'const dirty = true')
  writeFileSync(join(repo, 'lib/untracked.ts'), 'const untracked = true')

  const project = projectSchema.parse({
    worker: 'example', repository: repo,
    indexes: [
      { name: 'source', kind: 'source' }, { name: 'tests', kind: 'tests' }, { name: 'docs', kind: 'docs' },
      { name: 'public-ui', kind: 'source', paths: ['./lib/'] },
      { name: 'readme', kind: 'docs', paths: ['docs/space name.md'] },
      { name: 'group-route', kind: 'docs', paths: ['nested/(auth)'] },
    ],
  })
  const { commit, indexes } = await buildCorpus(project, out)
  const [source, tests, docs, ui, readme, group] = indexes
  const paths = (index: BuiltIndex) => [...new Set(read(index).map(c => c.path))]
  assert.deepEqual(paths(source), ['lib/main.tsx', 'nested/thing.cts'])
  assert.deepEqual(paths(tests), ['lib/main.spec.tsx', 'test/interop.mjs'])
  assert.deepEqual(paths(docs), ['docs/guide.mdx', 'docs/space name.md', 'nested/(auth)/login.md', 'nested/auth/login.md'])
  assert.deepEqual(paths(ui), ['lib/main.tsx'])
  assert.deepEqual(paths(readme), ['docs/space name.md'])
  assert.deepEqual(paths(group), ['nested/(auth)/login.md'])
  assert.equal(read(ui).length, 2)
  assert.match(read(ui)[1].text, /export const View/)
  assert.ok(read(ui).every(c => c.commit === commit && c.kind === 'source' && c.repository === 'sample'))
  assert.equal(read(docs).filter(c => c.path.endsWith('.mdx')).length, 2)
  assert.match(read(docs)[0].text, /# inside a fence/)
  const template = resolve(import.meta.dirname, '../..')
  const entry = join(template, 'app/src/worker.ts')
  const wrangler = workerConfig(project, indexes, template)
  const runDir = join(template, '.rag', 'run-fixture')
  assert.equal(resolve(template, wrangler.main), entry)
  assert.equal(resolve(runDir, workerConfig(project, indexes, runDir).main), entry)
  assert.deepEqual(wrangler.vectorize[3], { binding: 'IDX_PUBLIC_UI', index_name: 'example-public-ui', remote: true })
  assert.equal(wrangler.vars.RAG_INDEXES[3].namespace, ui.namespace)

  const next = join(temp, 'next')
  mkdirSync(next)
  project.indexes[0].paths = ['nested']
  const updated = await buildCorpus(project, next)
  assert.notEqual(updated.indexes[0].namespace, source.namespace)
  assert.equal(updated.indexes[1].namespace, tests.namespace)
})

test('large classes split at members, large sections stay bounded, metadata fits as UTF-8 JSON', async () => {
  const methods = Array.from({ length: 70 }, (_, i) => `  method${i}() { return "value ${i}" }`).join('\n')
  const declarations = await splitFile('example.ts', `export class Service {\n${methods}\n}`, false)
  assert.ok([...declarations].some(s => s.includes('// Class: Service') && s.includes('method69()')))
  assert.ok([...declarations].every(s => !(s.includes('method0()') && s.includes('method1()'))))
  const parts = await splitFile('example.md', '# Intro\n\n' + '長い説明です。'.repeat(800), true)
  assert.ok(parts.size > 1)
  assert.ok([...parts].every(s => s.length <= 1800))
  const original = { repository: 'repo', commit: 'rev', kind: 'docs', path: '長い.md', text: '\u0001'.repeat(1800) }
  const fitted = [...fitMetadata(original)]
  assert.equal(fitted.map(p => p.text).join(''), original.text)
  assert.ok(fitted.every(p => Buffer.byteLength(JSON.stringify(p)) <= 10240))
})

test('configuration rejects ambiguous bindings and non-repository paths', () => {
  const base = { worker: 'sample', repository: '.' }
  const index = { name: 'api', kind: 'source' }
  for (const indexes of [[], [index, index], [{ ...index, name: 'a'.repeat(64) }],
    ...['..', '../x', '/', '/etc', 'C:\\src'].map(p => [{ ...index, paths: [p] }])]) {
    assert.equal(projectSchema.safeParse({ ...base, indexes }).success, false)
  }
})
