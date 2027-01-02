import { LIMITS, bytesOf, truncateBytes } from '../prices.ts'
import type { Chunk, Hit } from './config.ts'

/** 判定と回答の生成に渡す入力。`ref` は、回答の中で根拠を示すための番号である。 */
export type RagInput = { query: string; context: ({ ref: number } & Omit<Chunk, 'symbolKind' | 'part' | 'parts'>)[] }

/**
 * 並べ替えた資料から、判定と回答の生成に渡す入力を作る。`used` は、入力に入れた資料である。
 * JSON にしたときに上限のバイト数に入りきらない資料は、順位の低いものから外す。
 */
export function inputOf(query: string, ranked: Hit[]): { input: RagInput; used: Hit[] } {
  const context: RagInput['context'] = []
  const used: Hit[] = []
  const sizeOf = (entries: RagInput['context']) => bytesOf(JSON.stringify({ query, context: entries }))
  const sizeWith = (entry: RagInput['context'][number]) => sizeOf([...context, entry])
  for (const hit of ranked) {
    const { repository, commit, kind, path, symbol, start, end, sameAs, text } = hit.metadata
    const entry = { ref: used.length + 1, repository, commit, kind, path, symbol, start, end, sameAs, text }
    if (sizeWith(entry) > LIMITS.promptBytes) {
      // 入りきらない資料は、入る長さまで本文を切り詰める。短くなりすぎるときは使わない。
      let room = LIMITS.promptBytes - sizeWith({ ...entry, text: '' })
      while (room >= 200 && sizeWith({ ...entry, text: truncateBytes(text, room) }) > LIMITS.promptBytes) room = Math.floor(room / 2)
      if (room < 200) break
      entry.text = truncateBytes(text, room)
      context.push(entry)
      used.push(hit)
      break
    }
    context.push(entry)
    used.push(hit)
  }
  // 呼び出す関数と呼び出し元の一覧は、本文をすべて入れたあとで、残りに入るときだけ足す。一覧のために本文が減るのを防ぐ。
  used.forEach(({ metadata: { calls, implementations, calledBy } }, position) => {
    const linked = { ...context[position], calls, implementations, calledBy }
    if (sizeOf(context.with(position, linked)) <= LIMITS.promptBytes) context[position] = linked
  })
  return { input: { query, context }, used }
}
