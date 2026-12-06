import { relative, resolve, isAbsolute } from 'node:path'
import { z } from 'zod'
import type { IndexBinding, IndexKind, SearchIndex } from '../src/config.ts'

const testPaths = ['**/{__tests__,__snapshots__,test,tests,spec,specs}/**', '**/*.{test,spec}.*']
const descriptions = {
  source: '関数、型、依存関係と内部実装',
  tests: 'テストでの期待値、境界条件と例外時の挙動',
  docs: 'README、導入手順、利用方法と公開仕様',
}

export function defaultsFor(name: string, kind: IndexKind) {
  return {
    name, kind, description: `${name} — ${descriptions[kind]}`,
    paths: kind === 'tests' ? [...testPaths] : ['.'],
    exclude: kind === 'source' ? [...testPaths] : [],
  }
}

export const kindSchema = z.enum(['source', 'tests', 'docs'])
export const modeSchema = z.enum(['auto', 'cloudflare', 'claude'])
export const nameSchema = z.string().regex(/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/, 'Use lowercase letters, digits and internal hyphens')
const pathRule = z.string().trim().min(1)
  .refine(path => !isAbsolute(path) && !/^[A-Za-z]:|\\|\0/.test(path) && !path.split('/').includes('..'), 'Use paths relative to the repository root')
  .transform(path => path.replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.')

const indexSchema = z.object({
  name: nameSchema,
  kind: kindSchema,
  description: z.string().trim().min(1).optional(),
  paths: z.array(pathRule).min(1).optional(),
  exclude: z.array(pathRule).optional(),
}).strict().transform(index => {
  const defaults = defaultsFor(index.name, index.kind)
  return {
    ...index,
    description: index.description ?? defaults.description,
    paths: index.paths ?? defaults.paths,
    exclude: index.exclude ?? defaults.exclude,
  }
})

export const projectSchema = z.object({
  repository: z.string().trim().min(1),
  worker: nameSchema,
  indexes: z.array(indexSchema).min(1),
  mode: modeSchema.default('auto'),
  cloudflareModel: z.string().min(1).default('@cf/openai/gpt-oss-20b'),
  claudeModel: z.string().min(1).default('claude-sonnet-4-6'),
}).strict().superRefine((project, ctx) => {
  const seen = new Set<string>()
  for (const { name } of project.indexes) {
    if (seen.has(name)) ctx.addIssue({ code: 'custom', message: `Duplicate index: ${name}` })
    if (`${project.worker}-${name}`.length > 63) {
      ctx.addIssue({ code: 'custom', message: `Vectorize index name exceeds 63 characters: ${project.worker}-${name}` })
    }
    seen.add(name)
  }
})
export type Project = z.output<typeof projectSchema>
export type IndexConfig = Project['indexes'][number]
export type BuiltIndex = SearchIndex & { indexName: string; file: string; count: number }

export function workerConfig(project: Project, indexes: BuiltIndex[], configDir: string) {
  return {
    name: project.worker,
    main: relative(configDir, resolve(import.meta.dirname, '../src/worker.ts')),
    compatibility_date: '2026-12-01',
    compatibility_flags: ['nodejs_compat'],
    workers_dev: true,
    ai: { binding: 'AI', remote: true },
    vectorize: indexes.map(i => ({ binding: i.binding, index_name: i.indexName, remote: true })),
    vars: {
      RAG_INDEXES: indexes.map(({ name, binding, namespace, description }) => ({ name, binding, namespace, description })),
      LLM_MODE: project.mode,
      CF_LLM_MODEL: project.cloudflareModel,
      CLAUDE_MODEL: project.claudeModel,
    },
  }
}

export function bindingFor(name: string): IndexBinding {
  return `IDX_${name.replaceAll('-', '_').toUpperCase()}`
}
