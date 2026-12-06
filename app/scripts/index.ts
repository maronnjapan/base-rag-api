import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { embed } from './cloudflare.ts'
import { loadConfig, type Config } from './config.ts'
import { splitFiles } from './split.ts'

/** チャンク分割 → Embedding → Index ごとの NDJSON 出力 (SPEC §16)。 */
export async function buildIndexes(config: Config) {
  const chunks = await splitFiles(config)
  for (const index of config.indexes) {
    const group = chunks.filter(chunk => chunk.metadata.kind === index.name), lines: string[] = []
    for (let i = 0; i < group.length; i += 16) {
      const batch = group.slice(i, i + 16)
      const values = await embed(batch.map(({ metadata }) => `${metadata.path}\n${metadata.text}`))
      lines.push(...batch.map((chunk, j) => JSON.stringify({ ...chunk, values: values[j] }) + '\n'))
    }
    // Index の Embedding がすべて終わってから書くので、途中で失敗しても書きかけのファイルは残らない。
    mkdirSync(dirname(index.file), { recursive: true })
    writeFileSync(index.file, lines.join(''))
    console.log(`${index.name}: ${group.length} chunks`)
  }
}

if (import.meta.main) await buildIndexes(await loadConfig())
