import { join } from 'node:path'
import ragConfig from '../../../rag.config.ts'
import { resolveConfig, type Config } from './config.ts'

const ROOT = join(import.meta.dirname, '../../..')

/** リポジトリ直下の `rag.config.ts` を読む。テストでは、収集元と NDJSON の出力先を環境変数で変えられる。 */
export function loadConfig({ RAG_PRODUCTION_SOURCE_DIR: source, RAG_PRODUCTION_DATA_DIR: data } = process.env): Config {
  const config = resolveConfig(ragConfig, ROOT)
  return {
    ...config,
    root: source || config.root,
    indexes: config.indexes.map(index => (data ? { ...index, file: join(data, `${index.name}.ndjson`) } : index)),
  }
}
