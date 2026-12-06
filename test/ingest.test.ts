import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DIMENSIONS, embeddingVectors } from '../src/config.ts'
import type { Cloud } from '../scripts/cloudflare.ts'
import type { BuiltIndex } from '../scripts/config.ts'
import { ingest } from '../scripts/ingest.ts'

test('ingestion reuses compatible indexes, batches embeddings/upserts and waits for the new namespace', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rag-ingest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'manuals.chunks.ndjson')
  const index: BuiltIndex = {
    name: 'manuals', indexName: 'demo-manuals', description: 'manuals', binding: 'IDX_MANUALS',
    file, count: 513, namespace: 'new-snapshot',
  }
  writeFileSync(file, Array.from({ length: index.count }, (_, i) =>
    JSON.stringify({ repository: 'demo', commit: 'abc', kind: 'manuals', path: 'setup.md', text: `section ${i}` }),
  ).join('\n'))
  const empty = { ...index, name: 'empty', indexName: 'demo-empty', file: join(dir, 'empty'), count: 0 }
  writeFileSync(empty.file, '')
  const sent: number[] = []
  const witnesses: string[] = []
  const created: string[] = []
  const seen = new Set<string>()
  const vector = Array(DIMENSIONS).fill(0.24)
  const cloud: Cloud = {
    list: () => [{ name: index.indexName, config: { dimensions: DIMENSIONS, metric: 'cosine' } }],
    create(name) { created.push(name) },
    async embed(text) {
      assert.ok(text.length <= 16)
      assert.ok(text.every(input => input.startsWith('setup.md\nsection ')))
      return text.map(() => vector)
    },
    upsert(name, path, count) {
      assert.equal(name, index.indexName)
      const rows = readFileSync(path, 'utf8').trim().split('\n').map(s => JSON.parse(s))
      assert.equal(rows.length, count)
      sent.push(count)
      for (const row of rows) {
        assert.equal(row.namespace, index.namespace)
        assert.equal(row.metadata.commit, 'abc')
        assert.equal(row.values.length, 1024)
        assert.match(row.id, /^[a-f0-9]{64}$/)
        seen.add(row.id)
      }
      witnesses.push(rows.at(-1).id)
    },
    async visible(name, ids) {
      assert.equal(name, index.indexName)
      assert.deepEqual(ids, witnesses)
      return ids
    },
    deploy() { assert.fail('publishing belongs to setup') },
  }
  await ingest(cloud, [index, empty], dir)
  assert.deepEqual(sent, [512, 1])
  assert.equal(seen.size, 513)
  assert.deepEqual(created, [empty.indexName])

  cloud.list = () => [{ name: index.indexName, config: { dimensions: 768, metric: 'cosine' } }]
  await assert.rejects(ingest(cloud, [empty, index], dir), /1024 dimensions/)
  assert.equal(created.length, 1)
  for (const invalid of [{ data: [] }, { data: [[1]] }, { data: [Array(1024).fill(NaN)] }]) {
    assert.throws(() => embeddingVectors(invalid, 1))
  }
})
