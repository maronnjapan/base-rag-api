import { createHash } from 'node:crypto'
import { createReadStream, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { DIMENSIONS, type Chunk } from '../src/config.ts'
import type { Cloud } from './cloudflare.ts'
import type { BuiltIndex } from './config.ts'

const embeddingBatch = 16
const uploadBatch = 512

async function* readBatches(file: string) {
  const input = createReadStream(file, 'utf8')
  const lines = createInterface({ input, crlfDelay: Infinity })
  let batch: Chunk[] = []
  try {
    for await (const line of lines) {
      batch.push(JSON.parse(line))
      if (batch.length === embeddingBatch) {
        yield batch
        batch = []
      }
    }
    if (batch.length) yield batch
  } finally {
    lines.close()
    input.destroy()
  }
}

async function upload(cloud: Cloud, index: BuiltIndex, directory: string) {
  const file = join(directory, `${index.name}.vectors.ndjson`)
  const witnesses: string[] = []
  let pending: string[] = []
  let lastId = ''
  function flush() {
    writeFileSync(file, pending.join('\n') + '\n', { mode: 0o600 })
    cloud.upsert(index.indexName, file, pending.length)
    witnesses.push(lastId)
    pending = []
  }
  for await (const batch of readBatches(index.file)) {
    const embeddings = await cloud.embed(batch.map(c => `${c.path}\n${c.text}`))
    for (const [position, metadata] of batch.entries()) {
      lastId = createHash('sha256').update(JSON.stringify([index.namespace, metadata.path, metadata.text])).digest('hex')
      pending.push(JSON.stringify({ id: lastId, namespace: index.namespace, values: embeddings[position], metadata }))
    }
    if (pending.length >= uploadBatch) flush()
  }
  if (pending.length) flush()
  return witnesses
}

// Wrangler enqueues one mutation per upload file. Check one snapshot-specific ID
// from each mutation before publishing the Worker that points at this namespace.
async function waitForIndex(cloud: Cloud, name: string, ids: string[]) {
  const missing = new Set(ids)
  const deadline = Date.now() + 10 * 60_000
  while (missing.size) {
    const pending = [...missing]
    for (let i = 0; i < pending.length; i += 20) {
      for (const id of await cloud.visible(name, pending.slice(i, i + 20))) missing.delete(id)
    }
    if (!missing.size) return
    if (Date.now() >= deadline) throw new Error(`${name}: Vectorize is still processing uploads; rerun setup to finish`)
    await delay(3000)
  }
}

export async function ingest(cloud: Cloud, indexes: BuiltIndex[], directory: string) {
  const existing = new Map(cloud.list().map(index => [index.name, index]))
  for (const { indexName } of indexes) {
    const found = existing.get(indexName)
    if (found && (found.config.dimensions !== DIMENSIONS || found.config.metric !== 'cosine')) {
      throw new Error(`${indexName}: expected ${DIMENSIONS} dimensions and cosine metric`)
    }
  }
  const uploads = []
  for (const index of indexes) {
    if (!existing.has(index.indexName)) cloud.create(index.indexName)
    console.log(`${index.indexName}: ${index.count} チャンクを登録`)
    uploads.push({ name: index.indexName, ids: await upload(cloud, index, directory) })
  }
  for (const { name, ids } of uploads) await waitForIndex(cloud, name, ids)
}
