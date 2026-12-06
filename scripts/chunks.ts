import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters'
import { remark } from 'remark'
import gfm from 'remark-gfm'
import mdx from 'remark-mdx'
import ts from 'typescript'
import type { Chunk } from '../src/config.ts'

const chunkSize = 1800
const splitter = new RecursiveCharacterTextSplitter({ chunkSize, chunkOverlap: 200 })
const markdown = remark().use(gfm)
const markdownJsx = remark().use(gfm).use(mdx)

function documentSections(path: string, text: string) {
  const tree = (/\.mdx$/i.test(path) ? markdownJsx : markdown).parse(text)
  const headings = tree.children.flatMap(node => node.type === 'heading' ? [node.position!.start.offset!] : [])
  const starts = [...new Set([0, ...headings])]
  return starts.map((start, i) => text.slice(start, starts[i + 1] ?? text.length))
}

function codeSections(path: string, text: string) {
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const sections: string[] = []
  for (const node of ast.statements) {
    if (ts.isClassDeclaration(node) && node.getFullWidth() > chunkSize && node.members.length) {
      sections.push(text.slice(node.getFullStart(), node.members[0].getFullStart()))
      for (const member of node.members) {
        sections.push(`// Class: ${node.name?.text ?? '(anonymous)'}\n${member.getFullText(ast)}`)
      }
      sections.push(text.slice(node.members.end, node.getLastToken(ast)?.getStart(ast) ?? node.end))
    } else {
      sections.push(node.getFullText(ast))
    }
  }
  sections.push(ast.endOfFileToken.getFullText(ast))
  return sections
}

export async function splitFile(path: string, text: string, docs: boolean) {
  const sections = docs ? documentSections(path, text) : codeSections(path, text)
  const chunks = new Set<string>()
  for (const section of sections) {
    if (!section.trim()) continue
    const parts = section.length > chunkSize ? await splitter.splitText(section) : [section.trimEnd()]
    for (const part of parts) if (part.trim()) chunks.add(part)
  }
  return chunks
}

// Vectorize counts serialized UTF-8 bytes including JSON escapes and the file path.
export function* fitMetadata(chunk: Chunk): Generator<Chunk> {
  if (Buffer.byteLength(JSON.stringify(chunk)) <= 10 * 1024) {
    yield chunk
    return
  }
  const chars = [...chunk.text]
  if (chars.length < 2) throw new Error(`Metadata exceeds 10 KiB: ${chunk.path}`)
  const mid = Math.ceil(chars.length / 2)
  yield* fitMetadata({ ...chunk, text: chars.slice(0, mid).join('') })
  yield* fitMetadata({ ...chunk, text: chars.slice(mid).join('') })
}
