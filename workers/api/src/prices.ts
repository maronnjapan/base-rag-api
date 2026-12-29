import { QUOTA, type Stage } from '../../shared/contracts.ts'
import { CONFIG, type Index } from './rag/config.ts'

/**
 * 費用の計算に使う単価表と、質問 1 件の上限。金額は、整数のマイクロ USD（100 万分の 1 USD）に切り上げる。
 *
 * 単価は、それぞれの料金のページで 2026-12-29 に確かめた値である。
 * - Workers AI: https://developers.cloudflare.com/workers-ai/platform/pricing/
 * - Vectorize: https://developers.cloudflare.com/vectorize/platform/pricing/
 * - Jev（TypeSafe AI）: https://docs.typesafe.ai/models
 * - Claude（Anthropic）: https://platform.claude.com/docs/en/about-claude/pricing
 * 単価を変えたら、PRICE_VERSION も変える。台帳は、どの版の単価で見積もったかを記録する。
 */
export const PRICE_VERSION = '2026-12-29'

/** モデルごとの単価（100 万トークンあたりの USD）。1 トークンあたりのマイクロ USD と同じ数になる。 */
const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  '@cf/baai/bge-m3': { input: 0.012, output: 0 },
  '@cf/baai/bge-reranker-base': { input: 0.003, output: 0 },
  '@cf/openai/gpt-oss-20b': { input: 0.2, output: 0.3 },
  '@cf/openai/gpt-oss-120b': { input: 0.35, output: 0.75 },
  'jev-latest': { input: 0.042, output: 0 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
}

/** Vectorize の検索の単価（検索に使ったベクトルの次元 100 万あたりの USD）。 */
const VECTORIZE_QUERIED_DIMENSIONS = 0.01

/**
 * 入力の大きさの上限。この上限から、質問 1 件の最大額が、予約する金額に収まることを確かめる。
 *
 * トークン数は、呼び出す前には分からない。そこで、UTF-8 のバイト数を上限として使う。
 * 1 トークンは 1 バイト以上に当たるので、トークン数がバイト数を超えることはない。
 */
export const LIMITS = {
  /** 質問の長さ（JavaScript の `length`）。 */
  queryChars: 4000,
  /** 質問のバイト数の上限。`length` が 4,000 の文字列は、UTF-8 で 12,000 バイト以下になる。 */
  queryBytes: 12_000,
  /** 質問を JSON に書いたときのバイト数の上限。制御文字は `\u0001` のような 6 バイトになるので、`length` の 6 倍になる。 */
  queryJsonBytes: 24_000,
  /** 判定と回答の生成に渡す入力（質問と資料の JSON）のバイト数。入りきらない資料は、順位の低いものから外す。 */
  promptBytes: 34_000,
  /** 回答の生成の指示文（system）と、資料を判定する問いのバイト数。 */
  systemBytes: 1_000,
  /** モデルが入力の前後に足すトークン数の見積もり。 */
  templateTokens: 256,
  /** 並べ替えに渡す資料 1 件（パスと本文）のバイト数。 */
  rerankContextBytes: 5_700,
  /** 回答の出力トークン数。 */
  answerOutputTokens: 2048,
} as const

/** 段階ごとの、質問 1 件あたりの呼び出し回数。追加の検索は 1 回までなので、並べ替えと判定は 2 回までになる。 */
export function callLimits(indexCount: number): Record<Stage, number> {
  return { route: 1, embed: 1, search: indexCount, rerank: 2, assess: 2, generate: 1 }
}

const encoder = new TextEncoder()

export function bytesOf(text: string): number {
  return encoder.encode(text).length
}

/** 文字の途中で切らずに、`maxBytes` バイト以下になるところまでを返す。 */
export function truncateBytes(text: string, maxBytes: number): string {
  if (text.length * 3 <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
    if (bytes + size > maxBytes) break
    bytes += size
    end += char.length
  }
  return text.slice(0, end)
}

export function hasPrice(model: string): boolean {
  return Object.hasOwn(MODEL_PRICES, model)
}

export function tokenCost(model: string, inputTokens: number, outputTokens: number): number {
  // 単価の分からないモデルは呼ばない。受付の前に `assertWithinReservation()` で確かめる。
  if (!hasPrice(model)) throw new Error(`No price for model ${model}`)
  const price = MODEL_PRICES[model]
  return Math.ceil(inputTokens * price.input + outputTokens * price.output)
}

/** 応答に書かれた、使ったトークン数。項目の名前は、Workers AI と AI SDK で違う。書かれていないこともある。 */
export interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  inputTokens?: number
  outputTokens?: number
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 使ったトークン数から、実際にかかった金額を計算する。トークン数が分からなければ `null` を返す。 */
export function usageCost(model: string, usage: Usage | undefined): number | null {
  const input = count(usage?.prompt_tokens ?? usage?.inputTokens)
  const output = count(usage?.completion_tokens ?? usage?.outputTokens)
  // 出力が無料のモデルでは、出力のトークン数が分からなくても計算できる。
  if (input === undefined || (output === undefined && tokenCost(model, 0, 1) > 0)) return null
  return tokenCost(model, input, output ?? 0)
}

/** 質問の Embedding の最大額。 */
export function embedMax(query: string): number {
  return tokenCost(CONFIG.embedding, bytesOf(query) + 16, 0)
}

/** Vectorize の検索 1 回の金額。検索に使うベクトル 1 本の次元数で決まる。 */
export function searchCost(): number {
  return Math.ceil(CONFIG.dimensions * VECTORIZE_QUERIED_DIMENSIONS)
}

/** 並べ替え 1 回の最大額。資料 1 件ごとに、質問と資料の組が入力になる。 */
export function rerankMax(queryBytes: number, contextBytes: number[]): number {
  return tokenCost(CONFIG.reranker, contextBytes.reduce((sum, bytes) => sum + queryBytes + bytes + 16, 0), 0)
}

/** Jev の判定 1 回の最大額。`inputBytes` は、判定させる内容と問いの JSON のバイト数である。 */
export function judgeMax(inputBytes: number): number {
  return tokenCost(CONFIG.jev, inputBytes + LIMITS.templateTokens, 0)
}

/** 回答の生成 1 回の最大額。 */
export function chatMax(model: string, inputBytes: number, maxOutputTokens: number): number {
  return tokenCost(model, inputBytes + LIMITS.templateTokens, maxOutputTokens)
}

/** 上限いっぱいまで使ったときの、質問 1 件の金額。`answerModels` は、回答の生成に使うことのあるモデルである。 */
export function maximumCost(answerModels: readonly string[], indexes: readonly Index[]): number {
  const limits = callLimits(indexes.length)
  const answerInput = LIMITS.promptBytes + LIMITS.systemBytes
  // 追加の検索があるとき、1 回目の並べ替えに渡るのは、多くても 1 種類を残した検索の結果である。2 回目には、すべての種類の結果が渡る。
  const reranked = indexes.length === 1 ? [1] : [indexes.length - 1, indexes.length]
  return (
    judgeMax(LIMITS.queryJsonBytes + bytesOf(JSON.stringify(indexes))) * limits.route +
    tokenCost(CONFIG.embedding, LIMITS.queryBytes + 16, 0) * limits.embed +
    searchCost() * limits.search +
    reranked.reduce((sum, count) => sum + rerankMax(LIMITS.queryBytes, Array<number>(count * CONFIG.topK).fill(LIMITS.rerankContextBytes)), 0) +
    judgeMax(answerInput) * limits.assess +
    Math.max(...answerModels.map(model => chatMax(model, answerInput, LIMITS.answerOutputTokens))) * limits.generate
  )
}

/**
 * 設定されたモデルと検索先で、質問 1 件の最大額が予約する金額に収まるかを確かめる。
 * 収まらないときと、単価の分からないモデルがあるときは、例外を投げる。API は、その設定では質問を受け付けない。
 */
export function assertWithinReservation(answerModels: readonly string[], indexes: readonly Index[]): void {
  for (const model of [CONFIG.embedding, CONFIG.reranker, CONFIG.jev, ...answerModels]) {
    if (!hasPrice(model)) throw new Error(`No price for model ${model}`)
  }
  if (indexes.length < 1) throw new Error('No index to search')
  const maximum = maximumCost(answerModels, indexes)
  if (maximum > QUOTA.reservationMicroUsd) throw new Error(`Maximum cost ${maximum} exceeds the reservation ${QUOTA.reservationMicroUsd}`)
}
