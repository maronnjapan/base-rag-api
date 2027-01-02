import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { SyntaxKind, getLeadingCommentRanges, type Node, type SourceFile } from 'typescript/ast'
import type { FunctionsConfig } from '../config.ts'
import { any, is, nameOf, stringOf, unwrap } from './ast.ts'

const LIST_ITEM = /^(?:[-*•・]|\d+[.)])\s/
const ENDS_WITH_PUNCTUATION = /[。、，．：；！？）」』】〕｝〉》]$/
const STARTS_WITH_PUNCTUATION = /^[（「『【〔｛〈《。、，．：；！？）」』】〕｝〉》]/
/** 漢字、かな、ハングル、全角の記号。 */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/

/** 改行で分けた文を 1 行につなぐ。日本語の文の間には空白を入れない。箇条書きの項目の前の改行は残す。 */
export function joinLines(lines: string[]) {
  return lines.map(line => line.trim()).filter(Boolean).reduce((text, line) => {
    if (!text) return line
    if (LIST_ITEM.test(line)) return `${text}\n${line}`
    const last = [...text].at(-1)!, [first] = line
    const japanese = ENDS_WITH_PUNCTUATION.test(text) || STARTS_WITH_PUNCTUATION.test(line) || (WIDE.test(last) && WIDE.test(first))
    return text + (japanese ? '' : ' ') + line
  }, '')
}

/** `{@link name}` を `` `name` `` にする。表示する文字を指定したリンクでは、その文字にする。 */
const withoutLinks = (text: string) =>
  text.replace(/\{@link(?:code|plain)?\s+([^}|\s]+)(?:\s*\|\s*([^}]+)|\s+([^}]+))?\}/g, (_, name, piped, spaced) => (piped ?? spaced)?.trim() || `\`${name}\``)

/** 宣言の説明。 */
export interface Doc {
  /** 最初の段落を、1 行につないだもの。 */
  summary: string
  /** 2 つ目以降の段落。タグの説明は含めない。 */
  description: string
  /** `@spec` に書いた、実装している仕様の箇所。 */
  spec: string[]
}

/** JSDoc の本文を、段落とタグに分ける。 */
export function parseDoc(text: string): Doc {
  const paragraphs: string[][] = [[]], spec: string[][] = []
  // タグの説明は、次のタグの前まで続く。@spec のほかのタグの説明は使わない。
  let current: string[] | undefined
  for (const line of text.split('\n')) {
    const tag = /^@([a-zA-Z]+)\s?(.*)$/.exec(line)
    if (tag) {
      current = [tag[2]]
      if (tag[1] === 'spec') spec.push(current)
    } else if (current) current.push(line)
    else if (line.trim()) paragraphs.at(-1)!.push(line)
    else paragraphs.push([])
  }
  const [summary = '', ...rest] = paragraphs.filter(lines => lines.length).map(joinLines)
  return {
    summary: withoutLinks(summary.replaceAll('\n', ' ')),
    description: withoutLinks(rest.join('\n\n')),
    spec: spec.map(lines => joinLines(lines).replaceAll('\n', ' ')).filter(Boolean),
  }
}

/** 宣言のすぐ上にある JSDoc の本文。 */
export function docAbove(file: SourceFile, declaration: Node): string | undefined {
  const block = getLeadingCommentRanges(file.text, declaration.pos)?.map(({ pos, end }) => file.text.slice(pos, end)).findLast(comment => comment.startsWith('/**'))
  return block?.replace(/^\/\*\*|\*\/$/g, '').split('\n').map(line => line.replace(/^\s*\*\s?/, '').trimEnd()).join('\n').trim()
}

/** ファイルが `step({ id, function, label, spec })` の形で説明している手順。`call` は、呼び出している関数の名前である。 */
export function stepOf(file: SourceFile, call: string) {
  for (const statement of file.statements as readonly Node[]) {
    if (!is(statement, SyntaxKind.VariableStatement)) continue
    for (const { initializer } of any(statement.declarationList).declarations) {
      const value = initializer && unwrap(initializer)
      const given = is(value, SyntaxKind.CallExpression) && nameOf(value.expression) === call && value.arguments.length ? unwrap(value.arguments[0]) : undefined
      if (!is(given, SyntaxKind.ObjectLiteralExpression)) continue
      const { id, function: name, label = id, spec } = Object.fromEntries(given.properties.map((property: Node) => [nameOf(any(property).name), stringOf(any(property).initializer)]))
      if (id && name) return { name: name as string, words: `[${id}] ${label}${spec ? ` — ${spec}` : ''}` }
    }
  }
  return undefined
}

/** コードの外のファイルに書いたコメント。 */
export interface Comments {
  /** 宣言の説明。`path` は、収集元のディレクトリからの相対パス。 */
  docOf(path: string, name: string): string | undefined
  /** `// [^id]` の行を、ファイルに書いてある文に置き換えたソース。行の数は変わらない。 */
  withNotes(source: string): string
}

/** コメントの文。1 行の文字列か、行の配列で書く。 */
const isWords = (value: unknown): value is string | string[] | undefined =>
  value === undefined || typeof value === 'string' || (Array.isArray(value) && value.every(line => typeof line === 'string'))

/**
 * コメントのファイルを読む。ファイルは、ID と、言語ごとの文を持つ要素の配列である。
 * 宣言の ID は `<対象の名前>:<ファイル>#<名前>`、文の前に置く印の ID は、それ以外の文字列になる。
 */
export function readComments(base: string, { file, languages, twins = {} }: NonNullable<FunctionsConfig['comments']>, idOf: (path: string) => string | undefined): Comments {
  const entries = JSON.parse(readFileSync(resolve(base, file), 'utf8'))
  if (!Array.isArray(entries)) throw new Error(`${file} is not an array of comments`)
  const texts = new Map<string, string>()
  for (const entry of entries) {
    if (typeof entry?.id !== 'string' || !languages.every(language => isWords(entry[language]))) throw new Error(`${file} has an invalid comment: ${JSON.stringify(entry)}`)
    // 先に書いた言語の文がなければ、次の言語の文を使う。
    const text = languages.map(language => [entry[language] ?? ''].flat().join('\n')).find(words => words.trim())
    if (text) texts.set(entry.id, text)
  }
  return {
    docOf(path, name) {
      // 自分の説明がない宣言では、対になるディレクトリにある同じファイルの説明を使う。
      const twin = Object.entries(twins).find(([directory]) => path.startsWith(`${posix.join(directory, '.')}/`))
      const paths = twin ? [path, posix.join(twin[1], path.slice(posix.join(twin[0], '.').length))] : [path]
      return paths.map(candidate => texts.get(`${idOf(candidate)}#${name}`)).find(text => text !== undefined)
    },
    withNotes: source => source.replace(/^([ \t]*)\/\/ \[\^([\w.-]+)\][ \t]*$/gm, (marker, indent, id) => {
      const text = texts.get(id)?.trim()
      return text && !text.includes('\n') ? `${indent}// ${text}` : marker
    }),
  }
}
