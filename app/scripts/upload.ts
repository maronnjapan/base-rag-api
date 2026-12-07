import { statSync } from 'node:fs'
import { wrangler } from './cloudflare.ts'
import { loadConfig } from './config.ts'

// Vectorize への登録 (SPEC §17)。空の NDJSON は登録しない。
for (const { vectorize, file } of (await loadConfig()).indexes) {
  if (!statSync(file, { throwIfNoEntry: false })?.size) continue
  if (!wrangler(['vectorize', 'upsert', vectorize, `--file=${file}`])) process.exit(1)
}
