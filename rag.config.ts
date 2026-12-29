import { classify } from './app/scripts/classify.ts'
import { defineConfig } from './app/scripts/config.ts'

// プロジェクトごとに変える設定はこのファイルにまとめる。各項目の説明は README を参照。
export default defineConfig({
  // Worker は oss-rag、Vectorize Index は oss-docs・oss-source・oss-tests になる。
  name: 'oss',

  // 収集元のディレクトリと、このディレクトリがまだ無いときに setup.sh が取得する Git リポジトリ。
  root: 'repositories/hono',
  repository: 'https://github.com/honojs/hono.git',

  // 収集するファイルと、収集しないファイル (root からの glob)。
  include: ['**/*.{md,mdx,ts,tsx,js,jsx,mts,cts,mjs,cjs}'],
  exclude: ['**/{node_modules,dist,build,vendor}/**', '**/*.min.js'],

  // Index 名と、その Index を検索する必要があるかを Jev が判定するための問い。
  indexes: {
    docs: '公開API、導入、設定、利用方法、文書化された仕様を確認する必要があるか？',
    source: '内部実装、依存関係、処理順序、データ構造、エラー原因を確認する必要があるか？',
    tests: '実際の挙動、境界条件、例外、回帰テスト、期待結果を確認する必要があるか？',
  },

  // ファイルパスから保存先の Index 名を決める関数。対象のディレクトリ構成に合わせて差し替える。
  classify,

  // 回答生成モデル。mode は auto (Jev の難易度判定で切り替え)・cloudflare・claude のいずれか。
  llm: { mode: 'auto', cloudflare: '@cf/openai/gpt-oss-20b', claude: 'claude-sonnet-4-6' },
})
