import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { classify } from '../scripts/classify.ts'
import { resolveConfig, type RagConfig } from '../scripts/config.ts'

/** 一時ディレクトリの repo/ にファイルを置き、同梱の rag.config.ts と同じ内容の設定を返す。 */
export function project(t: TestContext, files: Record<string, string>, overrides: Partial<RagConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, 'repo', path)), { recursive: true })
    writeFileSync(join(dir, 'repo', path), content)
  }
  return resolveConfig({
    name: 'oss',
    root: 'repo',
    include: ['**/*.{md,mdx,ts,tsx,js,jsx,mts,cts,mjs,cjs}'],
    exclude: ['**/{node_modules,dist,build,vendor}/**', '**/*.min.js'],
    indexes: { docs: '文書を確認する必要があるか？', source: '実装を確認する必要があるか？', tests: 'テストを確認する必要があるか？' },
    classify,
    llm: { mode: 'auto', cloudflare: '@cf/openai/gpt-oss-20b', claude: 'claude-sonnet-4-6' },
    ...overrides,
  }, dir)
}
