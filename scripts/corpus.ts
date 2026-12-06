import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import picomatch from 'picomatch'
import { bindingFor, type BuiltIndex, type Project } from './config.ts'
import { fitMetadata, splitFile } from './chunks.ts'

function matcher(patterns: string[], treePaths: Set<string>) {
  if (patterns.includes('.')) return () => true
  // Prefer an existing literal path, including framework directories such as app/(auth) or [id].
  const literal = patterns.filter(p => treePaths.has(p))
  const globs = patterns.filter(p => !treePaths.has(p) && /[*?[{]/.test(p))
  const matches = picomatch(globs.flatMap(p => [p, `${p}/**`]), { dot: true, nonegate: true })
  return (path: string) => literal.some(p => path === p || path.startsWith(p + '/')) || matches(path)
}

const codeFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i
const docFile = /\.mdx?$/i
const ignore = /(?:^|\/)(?:\.git|node_modules|dist|build|vendor|coverage|\.next|\.wrangler)\//i
const generated = /(?:\.min\.[cm]?[jt]s|\.generated\.[cm]?[jt]sx?)$/i

export async function buildCorpus(project: Project, directory: string) {
  const git = (args: string[]) => execFileSync('git', ['-C', project.repository, ...args], { maxBuffer: 256 * 1024 * 1024 })
  const root = git(['rev-parse', '--show-toplevel']).toString().trimEnd()
  const repository = basename(root)
  const commit = git(['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim()
  const entries = git(['ls-tree', '-rtz', '--full-tree', commit]).toString().split('\0').filter(Boolean)
  const treePaths = new Set(entries.map(entry => entry.slice(entry.indexOf('\t') + 1)))
  const states = project.indexes.map(index => {
    const file = join(directory, `${index.name}.chunks.ndjson`)
    return {
      index, file, hash: createHash('sha256'), count: 0,
      include: matcher(index.paths, treePaths), exclude: matcher(index.exclude, treePaths),
      fd: openSync(file, 'wx', 0o600),
    }
  })
  try {
    for (const entry of entries) {
      // Read committed regular blobs. Both metadata and text refer to exactly the same revision.
      const match = /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry)
      if (!match) continue
      const [, oid, path] = match
      const docs = docFile.test(path)
      if ((!docs && !codeFile.test(path)) || ignore.test(path) || generated.test(path)) continue
      const targets = states.filter(s => (s.index.kind === 'docs') === docs && s.include(path) && !s.exclude(path))
      if (!targets.length) continue
      const blob = git(['cat-file', 'blob', oid])
      if (blob.includes(0) || !isUtf8(blob)) continue
      try {
        const parts = await splitFile(path, blob.toString(), docs)
        for (const state of targets) {
          for (const text of parts) {
            for (const chunk of fitMetadata({ repository, commit, kind: state.index.kind, path, text })) {
              const line = JSON.stringify(chunk) + '\n'
              writeFileSync(state.fd, line)
              state.hash.update(line)
              state.count++
            }
          }
        }
      } catch (error) {
        throw new Error(`${path}: ${error instanceof Error ? error.message : error}`, { cause: error })
      }
    }
  } finally {
    for (const { fd } of states) closeSync(fd)
  }
  const indexes: BuiltIndex[] = states.map(({ index, file, count, hash }) => ({
    name: index.name,
    binding: bindingFor(index.name),
    indexName: `${project.worker}-${index.name}`,
    namespace: hash.digest('hex').slice(0, 32),
    description: index.description,
    file, count,
  }))
  return { commit, indexes }
}
