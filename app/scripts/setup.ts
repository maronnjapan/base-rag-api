import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG } from '../src/config.ts'
import { wrangler } from './cloudflare.ts'
import { loadConfig, wranglerConfig } from './config.ts'

// rag.config.ts から wrangler.jsonc を生成し、まだ無い Vectorize Index を作成する (SPEC §10)。
const config = await loadConfig()
writeFileSync(join(config.dir, 'wrangler.jsonc'), JSON.stringify(wranglerConfig(config), null, 2) + '\n')
for (const { vectorize } of config.indexes) {
  const ready = wrangler(['vectorize', 'get', vectorize], 'ignore') ||
    wrangler(['vectorize', 'create', vectorize, `--dimensions=${CONFIG.dimensions}`, '--metric=cosine'])
  if (!ready) process.exit(1)
}
