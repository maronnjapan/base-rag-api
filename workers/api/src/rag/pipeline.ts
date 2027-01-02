import { assess } from './assess.ts'
import type { Chunk, Complexity, Hit, Index, LlmMode, Provider } from './config.ts'
import { inputOf, type RagInput } from './input.ts'
import { generate } from './llm.ts'
import { rerank } from './rerank.ts'
import { route } from './router.ts'
import { embedQuery, search } from './search.ts'
import type { RagDeps } from './workers-ai.ts'

/**
 * 質問に答える処理（SPEC §26）。
 *
 * 1. 検索できる資料の種類のうち、検索する必要があるものを Jev の判定で選ぶ。
 * 2. 質問の Embedding を 1 回だけ作り、選んだ種類を検索する。
 * 3. 並べ替えて、上位の資料で答えられるかと、回答の難しさを Jev で判定する。
 * 4. 答えられないときは、残りの種類をすべて検索して、もう一度だけ並べ替えと判定を行う。
 * 5. 答えられるときだけ、回答を 1 回生成する。難しさと設定で、Workers AI か Claude を選ぶ。
 *
 * 費用のかかる呼び出しは、すべて Meter を通す。Meter は、呼び出す前に台帳へ段階を記録する。
 */

export const INSUFFICIENT_ANSWER = '回答に必要な資料が不足しています。'

export interface AnswerResult {
  answer: string
  /** `insufficient` は、資料が足りないので、決まった文を返したことを表す。 */
  outcome: 'completed' | 'insufficient'
  /** 回答を生成した提供元と、Jev が判定した難しさ。回答を生成しなかったときは入らない。 */
  provider?: Provider
  complexity?: Complexity
  /** 検索した資料の種類。 */
  indexes: string[]
  /** 根拠にした資料。関数ごとに登録した資料には、関数の ID と、最初の行と最後の行も入る。 */
  sources: ({ ref: number } & Pick<Chunk, 'path' | 'commit' | 'kind' | 'symbol' | 'start' | 'end'>)[]
}

type Judgment = { input: RagInput; used: Hit[] } & ({ sufficient: true; complexity: Complexity } | { sufficient: false })

async function judgmentOf(deps: RagDeps, query: string, ranked: Hit[]): Promise<Judgment> {
  const { input, used } = inputOf(query, ranked)
  // 資料が 1 件もないときは、Jev を呼ばずに、足りないと判定する。
  if (!used.length) return { input, used, sufficient: false }
  return { input, used, ...await assess(deps, input) }
}

function providerOf(mode: LlmMode, complexity: Complexity): Provider {
  if (mode !== 'auto') return mode
  return complexity === 'high' ? 'claude' : 'cloudflare'
}

function sameHits(left: Hit[], right: Hit[]): boolean {
  return left.length === right.length && left.every((hit, position) => hit.id === right[position].id)
}

/**
 * 質問に答える。`permitted` は、送信者が検索できる資料の種類である。ほかの種類は検索しない。
 * `onText` を渡すと、回答の文を、生成された順に断片で渡す。
 */
export async function answer(deps: RagDeps, query: string, permitted: Index[], onText?: (text: string) => unknown): Promise<AnswerResult> {
  let searched = await route(deps, query, permitted)
  const vector = await embedQuery(deps, query)
  const candidates = await search(deps, vector, searched)
  let ranked = await rerank(deps, query, candidates)
  let judgment = await judgmentOf(deps, query, ranked)

  const remaining = permitted.filter(index => !searched.includes(index))
  if (!judgment.sufficient && remaining.length) {
    candidates.push(...await search(deps, vector, remaining))
    searched = permitted
    const reranked = await rerank(deps, query, candidates)
    // 上位の資料が変わらなければ、判定の結果も変わらないので、もう一度は判定しない。
    if (!sameHits(ranked, reranked)) {
      ranked = reranked
      judgment = await judgmentOf(deps, query, ranked)
    }
  }

  const found = {
    indexes: searched.map(index => index.name),
    sources: judgment.used.map(({ metadata: { path, commit, kind, symbol, start, end } }, position) => ({ ref: position + 1, path, commit, kind, symbol, start, end })),
  }
  if (!judgment.sufficient) {
    await onText?.(INSUFFICIENT_ANSWER)
    return { answer: INSUFFICIENT_ANSWER, outcome: 'insufficient', ...found }
  }
  const { complexity } = judgment
  const provider = providerOf(deps.env.LLM_MODE, complexity)
  return { answer: await generate(deps, provider, JSON.stringify(judgment.input), onText), outcome: 'completed', provider, complexity, ...found }
}
