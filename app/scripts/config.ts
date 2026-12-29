import { join, resolve } from 'node:path'

/** rag.config.ts に書くプロジェクトごとの設定。K は Index 名。 */
export type RagConfig<K extends string = string> = {
  /** プロジェクト名。Worker は `<name>-rag`、Vectorize Index は `<name>-<Index 名>` になる。 */
  name: string
  /** 収集元のディレクトリ。絶対パスか、rag.config.ts があるディレクトリからの相対パス。 */
  root: string
  /** 収集元のディレクトリがまだ無いときに、setup.sh が取得する Git リポジトリの URL。ファイルを自分で置くなら省く。 */
  repository?: string
  /** 収集するファイル。root からの glob で、ディレクトリ・個別のファイル・拡張子を指定する。 */
  include: string[]
  /** 収集しないファイル。root からの glob。 */
  exclude: string[]
  /** Index 名と、その Index を検索する必要があるかを Jev が判定するための問い。 */
  indexes: Record<K, string>
  /** ファイルの相対パスから保存先の Index 名を決める。undefined を返したファイルは登録しない。 */
  classify: (path: string) => K | undefined
  /** 回答生成モデル。mode が auto なら Jev の難易度判定で切り替え、cloudflare・claude なら固定する。 */
  llm: { mode: 'auto' | 'cloudflare' | 'claude'; cloudflare: string; claude: string }
}

export const defineConfig = <K extends string>(config: RagConfig<K>) => config

/** 設定から、各 Index のバインディング名・Vectorize Index 名・NDJSON の出力先を決める。dir は相対パスの基準。 */
export function resolveConfig(config: RagConfig, dir: string) {
  const indexes = Object.entries(config.indexes).map(([name, instructions]) => ({
    name,
    instructions,
    binding: name.toUpperCase().replaceAll('-', '_'),
    vectorize: `${config.name}-${name}`,
    file: join(dir, 'data', `${name}.ndjson`),
  }))
  return { ...config, dir, root: resolve(dir, config.root), indexes }
}
export type Config = ReturnType<typeof resolveConfig>

/** プロジェクト直下の rag.config.ts を読む。 */
export async function loadConfig() {
  const { default: config } = await import('../../rag.config.ts')
  return resolveConfig(config, join(import.meta.dirname, '../..'))
}

/** wrangler.jsonc の内容 (SPEC §10・§33)。accountId を渡すと、使えるアカウントが複数あっても Wrangler が迷わない。 */
export function wranglerConfig(config: Config, accountId?: string) {
  return {
    name: `${config.name}-rag`,
    ...(accountId && { account_id: accountId }),
    main: 'app/src/worker.ts',
    compatibility_date: '2026-12-06',
    compatibility_flags: ['nodejs_compat'],
    ai: { binding: 'AI', remote: true },
    vectorize: config.indexes.map(index => ({ binding: index.binding, index_name: index.vectorize, remote: true })),
    vars: {
      CF_LLM_MODEL: config.llm.cloudflare,
      CLAUDE_MODEL: config.llm.claude,
      LLM_MODE: config.llm.mode,
      RAG_INDEXES: config.indexes.map(({ name, binding, instructions }) => ({ name, binding, instructions })),
    },
  }
}
