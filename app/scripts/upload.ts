import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { wrangler } from './cloudflare.ts'
import { loadConfig, type Config } from './config.ts'

/** どのアカウントの、どの Index に、どの内容を送ったかの記録。内容が同じファイルを送り直さないために使う。 */
const recordFile = (config: Config) => join(dirname(config.indexes[0].file), 'uploaded.json')

/**
 * Vectorize への登録 (SPEC §17)。空の NDJSON は登録しない。すべて成功したかを返す。
 * unlessUploaded にアカウント ID を渡すと、そのアカウントに同じ内容を送った Index を飛ばす。
 */
export function uploadIndexes(config: Config, unlessUploaded?: string) {
  const record = recordFile(config)
  const uploaded: Record<string, string> = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : {}
  for (const { name, vectorize, file } of config.indexes) {
    if (!statSync(file, { throwIfNoEntry: false })?.size) continue
    const key = `${unlessUploaded}/${vectorize}`, digest = createHash('sha256').update(readFileSync(file)).digest('hex')
    if (unlessUploaded && uploaded[key] === digest) {
      console.log(`${name}: 前回と同じ内容なので、送りませんでした`)
      continue
    }
    if (!wrangler(['vectorize', 'upsert', vectorize, `--file=${file}`])) return false
    uploaded[key] = digest
    if (unlessUploaded) writeFileSync(record, JSON.stringify(uploaded))
  }
  return true
}

/** Index を作り直したときに、送った記録を消す。 */
export function forgetUpload(config: Config, account: string, vectorize: string) {
  const record = recordFile(config)
  if (!existsSync(record)) return
  const { [`${account}/${vectorize}`]: _, ...rest } = JSON.parse(readFileSync(record, 'utf8'))
  writeFileSync(record, JSON.stringify(rest))
}

if (import.meta.main && !uploadIndexes(await loadConfig())) process.exit(1)
