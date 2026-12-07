import { remark } from 'remark'
import gfm from 'remark-gfm'
import mdx from 'remark-mdx'

const markdown = remark().use(gfm)
const markdownJsx = remark().use(gfm).use(mdx)

function parse(path: string, text: string) {
  if (path.endsWith('.mdx')) {
    try {
      return markdownJsx.parse(text)
    } catch {
      // MDX として解釈できないファイルは Markdown として読む。
    }
  }
  return markdown.parse(text)
}

/** Markdown・MDX を見出しごとに分割する (SPEC §13)。AST を使うので、コードブロック内の # は見出しにならない。 */
export function splitDocs(path: string, text: string) {
  const headings = parse(path, text).children.filter(node => node.type === 'heading')
  const cuts = [...new Set([0, ...headings.map(node => node.position!.start.offset!), text.length])]
  return cuts.slice(0, -1).map((start, i) => text.slice(start, cuts[i + 1]))
}
