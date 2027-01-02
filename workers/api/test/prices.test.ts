import { describe, expect, it } from 'vitest'
import ragConfig from '../../../rag.config.ts'
import { QUOTA } from '../../shared/contracts.ts'
import { resolveConfig } from '../scripts/config.ts'
import { LIMITS, assertWithinReservation, bytesOf, maximumCost, tokenCost, truncateBytes, usageCost } from '../src/prices.ts'
import { CONFIG, type Index } from '../src/rag/config.ts'
import { inputOf } from '../src/rag/input.ts'

const MODEL = '@cf/openai/gpt-oss-20b'
const CLAUDE = 'claude-sonnet-4-6'
/** 同梱の `rag.config.ts` の検索先。 */
const { indexes } = resolveConfig(ragConfig, '.')
const indexesOf = (count: number): Index[] => Array.from({ length: count }, (_, index) => ({ ...indexes[index % indexes.length], name: `kind-${index}` }))

describe('単価と上限', () => {
  it('100 万トークンあたりの USD を、マイクロ USD に切り上げて計算する', () => {
    // 入力 1,000 トークン × 0.2 + 出力 200 トークン × 0.3 = 260 マイクロ USD
    expect(tokenCost(MODEL, 1000, 200)).toBe(260)
    expect(tokenCost('@cf/baai/bge-m3', 1, 0)).toBe(1)
    expect(() => tokenCost('@cf/unknown/model', 1, 1)).toThrow()
    expect(() => tokenCost('constructor', 1, 1)).toThrow()
  })

  it('応答に使用量がなければ、金額を決めない', () => {
    expect(usageCost(MODEL, { prompt_tokens: 1000, completion_tokens: 200 })).toBe(260)
    expect(usageCost(MODEL, { prompt_tokens: 1000 })).toBeNull()
    expect(usageCost(MODEL, {})).toBeNull()
    expect(usageCost(MODEL, undefined)).toBeNull()
    expect(usageCost(MODEL, { prompt_tokens: -1, completion_tokens: 1 })).toBeNull()
    // AI SDK は、使用量を別の名前で返す。
    expect(usageCost(CLAUDE, { inputTokens: 1000, outputTokens: 200 })).toBe(6000)
    // 出力が無料のモデルでは、入力の使用量だけで金額が決まる。
    expect(usageCost('jev-latest', { inputTokens: 1000 })).toBe(42)
    expect(usageCost('jev-latest', { outputTokens: 1 })).toBeNull()
  })

  it('同梱の設定で、質問 1 件の最大額は、予約する金額に収まる', () => {
    const maximum = maximumCost([MODEL, CLAUDE], indexes)
    expect(maximum).toBeLessThanOrEqual(QUOTA.reservationMicroUsd)
    // 余裕がありすぎると、予約した金額が、実際の費用とかけ離れる。
    expect(maximum).toBeGreaterThan(QUOTA.reservationMicroUsd * 0.8)
    expect(maximumCost([MODEL], indexes)).toBeLessThan(maximum)
    expect(() => assertWithinReservation([MODEL, CLAUDE], indexes)).not.toThrow()
  })

  it('最大額が予約する金額を超える設定と、単価の分からないモデルを見つける', () => {
    expect(() => assertWithinReservation([MODEL, CLAUDE], indexesOf(12))).toThrow(/exceeds the reservation/)
    expect(() => assertWithinReservation([MODEL, 'claude-unknown'], indexes)).toThrow(/No price for model claude-unknown/)
    expect(() => assertWithinReservation([MODEL], [])).toThrow(/No index/)
  })

  it('質問の長さの上限から、バイト数の上限が決まる', () => {
    expect(bytesOf('あ'.repeat(LIMITS.queryChars))).toBe(LIMITS.queryBytes)
    expect(bytesOf('😀'.repeat(LIMITS.queryChars / 2))).toBeLessThanOrEqual(LIMITS.queryBytes)
    expect(bytesOf(JSON.stringify('\u0001'.repeat(LIMITS.queryChars)).slice(1, -1))).toBe(LIMITS.queryJsonBytes)
  })

  it('文字の途中で切らずに、バイト数の上限まで切り詰める', () => {
    expect(truncateBytes('abc', 10)).toBe('abc')
    expect(truncateBytes('あいうえお', 7)).toBe('あい')
    expect(truncateBytes('a😀b', 4)).toBe('a')
    expect(truncateBytes('a😀b', 5)).toBe('a😀')
    expect(bytesOf(truncateBytes('あ'.repeat(5000), 5_700))).toBeLessThanOrEqual(5_700)
  })
})

describe('モデルに渡す入力', () => {
  const hit = (number: number, text: string) => ({ id: `id-${number}`, metadata: { repository: 'hono', kind: 'docs', path: `docs/${number}.md`, text } })

  const sizeOf = (input: unknown) => bytesOf(JSON.stringify(input))

  it('資料に、順位の順で参照番号を付ける', () => {
    const { input, used } = inputOf('質問', [hit(1, '一つ目'), hit(2, '二つ目')])
    expect(used).toHaveLength(2)
    expect(input).toMatchObject({ query: '質問', context: [{ ref: 1, path: 'docs/1.md', text: '一つ目' }, { ref: 2, path: 'docs/2.md', text: '二つ目' }] })
  })

  it('入力が上限のバイト数を超えないように、順位の低い資料を切り詰めるか外す', () => {
    const hits = Array.from({ length: CONFIG.rerankTopK }, (_, index) => hit(index + 1, 'あ'.repeat(3000)))
    const { input, used } = inputOf('質問', hits)
    expect(sizeOf(input)).toBeLessThanOrEqual(LIMITS.promptBytes)
    expect(used.length).toBeGreaterThan(0)
    expect(used.length).toBeLessThan(hits.length)
    expect(input.context).toHaveLength(used.length)
    expect(input.context.at(-1)!.text.length).toBeLessThan(3000)
  })

  it('エスケープで長くなる文字が並んでも、上限を超えない', () => {
    const hits = Array.from({ length: CONFIG.rerankTopK }, (_, index) => hit(index + 1, '"\n\u0001'.repeat(1500)))
    const { input } = inputOf('\u0001'.repeat(LIMITS.queryChars), hits)
    expect(sizeOf(input)).toBeLessThanOrEqual(LIMITS.promptBytes)
  })

  it('関数の断片には ID と行番号を付け、呼び出しの一覧は、本文を減らさずに入るときだけ足す', () => {
    const links = { calls: ['app:a.ts#b'], implementations: ['app:store.ts#open/Store.get'], calledBy: ['app:a.ts#c'] }
    const common = { repository: 'hono', kind: 'source', path: 'a.ts', symbol: 'app:a.ts#a', start: 3, end: 9, sameAs: ['web:a.ts#a'] }
    const of = (text: string, changes = {}) => ({ id: text, metadata: { ...common, symbolKind: 'function' as const, part: 0, parts: 1, text, ...links, ...changes } })
    expect(inputOf('質問', [of('function a() {}')]).input.context).toEqual([{ ref: 1, commit: undefined, ...common, text: 'function a() {}', ...links }])

    // 1 件目の一覧は長くて入らない。2 件目の本文と一覧は入る。
    const callers = Array.from({ length: 2000 }, (_, i) => `app:caller${i}.ts#caller${i}`)
    const { input } = inputOf('質問', [of('first', { calledBy: callers }), of('second')])
    expect(sizeOf(input)).toBeLessThanOrEqual(LIMITS.promptBytes)
    expect(input.context).toEqual([{ ref: 1, commit: undefined, ...common, text: 'first' }, { ref: 2, commit: undefined, ...common, text: 'second', ...links }])
  })

  it('質問だけで上限に近いときは、資料を入れない', () => {
    const { used } = inputOf('\u0001'.repeat(LIMITS.queryChars), [hit(1, 'a'.repeat(20_000))])
    expect(used.length).toBeLessThanOrEqual(1)
  })
})
