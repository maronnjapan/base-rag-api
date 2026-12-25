import { CONFIG } from '../../../app/src/config.ts'
import { QUOTA, type Stage } from '../../shared/contracts.ts'

/**
 * 費用の計算に使う単価表と、質問 1 件の上限。金額は、整数のマイクロ USD（100 万分の 1 USD）に切り上げる。
 *
 * 単価は、Cloudflare の料金のページで 2026-12-24 に確かめた値である。
 * - Workers AI: https://developers.cloudflare.com/workers-ai/platform/pricing/
 * - Vectorize: https://developers.cloudflare.com/vectorize/platform/pricing/
 * 単価を変えたら、PRICE_VERSION も変える。台帳は、どの版の単価で見積もったかを記録する。
 */
export const PRICE_VERSION = '2026-12-24'

/** Workers AI のモデルごとの単価（100 万トークンあたりの USD）。1 トークンあたりのマイクロ USD と同じ数になる。 */
const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  '@cf/baai/bge-m3': { input: 0.012, output: 0 },
  '@cf/baai/bge-reranker-base': { input: 0.003, output: 0 },
  '@cf/openai/gpt-oss-20b': { input: 0.2, output: 0.3 },
  '@cf/openai/gpt-oss-120b': { input: 0.35, output: 0.75 },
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
  /** 判定と回答の生成に渡す入力（質問と資料の JSON）のバイト数。入りきらない資料は、順位の低いものから外す。 */
  promptBytes: 34_000,
  /** 指示文（system）のバイト数。 */
  systemBytes: 1_000,
  /** モデルが入力の前後に足すトークン数の見積もり。 */
  templateTokens: 256,
  /** 並べ替えに渡す資料 1 件（パスと本文）のバイト数。 */
  rerankContextBytes: 5_700,
  /** 判定の出力トークン数。 */
  judgeOutputTokens: 1024,
  /** 回答の出力トークン数。 */
  answerOutputTokens: 2048,
} as const

/** 段階ごとの、質問 1 件あたりの呼び出し回数。追加の検索は 1 回までなので、並べ替えと判定は 2 回までになる。 */
export function callLimits(indexCount: number): Record<Stage, number> {
  return { embed: 1, search: indexCount, rerank: 2, assess: 2, generate: 1 }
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

/** Workers AI が返す `usage`。返さないモデルもある。 */
export interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 応答の `usage` から、実際にかかった金額を計算する。`usage` がなければ `null` を返す。 */
export function usageCost(model: string, result: unknown, needsOutput: boolean): number | null {
  const usage = (result as { usage?: Usage } | null)?.usage
  const input = count(usage?.prompt_tokens)
  const output = count(usage?.completion_tokens)
  if (input === undefined || (needsOutput && output === undefined)) return null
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

/** 判定か回答の生成 1 回の最大額。 */
export function chatMax(model: string, inputBytes: number, maxOutputTokens: number): number {
  return tokenCost(model, inputBytes + LIMITS.templateTokens, maxOutputTokens)
}

/** 上限いっぱいまで使ったときの、質問 1 件の金額。 */
export function maximumCost(models: { judge: string; answer: string }, indexCount: number): number {
  const limits = callLimits(indexCount)
  const chatInput = LIMITS.promptBytes + LIMITS.systemBytes
  // 1 回目の並べ替えは最初の検索の結果だけ、2 回目はすべての検索の結果が入力になる。
  const candidates = [CONFIG.topK, indexCount * CONFIG.topK]
  return (
    tokenCost(CONFIG.embedding, LIMITS.queryBytes + 16, 0) * limits.embed +
    searchCost() * limits.search +
    candidates.reduce((sum, size) => sum + rerankMax(LIMITS.queryBytes, Array<number>(size).fill(LIMITS.rerankContextBytes)), 0) +
    chatMax(models.judge, chatInput, LIMITS.judgeOutputTokens) * limits.assess +
    chatMax(models.answer, chatInput, LIMITS.answerOutputTokens) * limits.generate
  )
}

/**
 * 設定されたモデルと検索先の数で、質問 1 件の最大額が予約する金額に収まるかを確かめる。
 * 収まらないときと、単価の分からないモデルがあるときは、例外を投げる。API は、その設定では質問を受け付けない。
 */
export function assertWithinReservation(models: { judge: string; answer: string }, indexCount: number): void {
  for (const model of [CONFIG.embedding, CONFIG.reranker, models.judge, models.answer]) {
    if (!hasPrice(model)) throw new Error(`No price for model ${model}`)
  }
  if (indexCount < 1) throw new Error('No index to search')
  const maximum = maximumCost(models, indexCount)
  if (maximum > QUOTA.reservationMicroUsd) throw new Error(`Maximum cost ${maximum} exceeds the reservation ${QUOTA.reservationMicroUsd}`)
}
