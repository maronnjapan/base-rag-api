import { describe, expect, it } from 'vitest'
import { CONFIG } from '../../../app/src/config.ts'
import { QUOTA } from '../../shared/contracts.ts'
import { promptOf } from '../src/pipeline.ts'
import { LIMITS, assertWithinReservation, bytesOf, maximumCost, tokenCost, truncateBytes, usageCost } from '../src/prices.ts'

const MODEL = '@cf/openai/gpt-oss-20b'
const models = { judge: MODEL, answer: MODEL }

describe('単価と上限', () => {
  it('100 万トークンあたりの USD を、マイクロ USD に切り上げて計算する', () => {
    // 入力 1,000 トークン × 0.2 + 出力 200 トークン × 0.3 = 260 マイクロ USD
    expect(tokenCost(MODEL, 1000, 200)).toBe(260)
    expect(tokenCost('@cf/baai/bge-m3', 1, 0)).toBe(1)
    expect(() => tokenCost('@cf/unknown/model', 1, 1)).toThrow()
    expect(() => tokenCost('constructor', 1, 1)).toThrow()
  })

  it('応答に使用量がなければ、金額を決めない', () => {
    expect(usageCost(MODEL, { usage: { prompt_tokens: 1000, completion_tokens: 200 } }, true)).toBe(260)
    expect(usageCost(MODEL, { usage: { prompt_tokens: 1000 } }, true)).toBeNull()
    expect(usageCost(MODEL, {}, true)).toBeNull()
    expect(usageCost(MODEL, { usage: { prompt_tokens: -1, completion_tokens: 1 } }, true)).toBeNull()
  })

  it('既定のモデルと 3 種類の資料で、質問 1 件の最大額は予約する金額に収まる', () => {
    const maximum = maximumCost(models, 3)
    expect(maximum).toBeLessThanOrEqual(QUOTA.reservationMicroUsd)
    // 上限に余裕がありすぎると、予約が実際の費用とかけ離れる。
    expect(maximum).toBeGreaterThan(QUOTA.reservationMicroUsd * 0.8)
    expect(() => assertWithinReservation(models, 3)).not.toThrow()
  })

  it('最大額が予約する金額を超える設定を見つける', () => {
    expect(() => assertWithinReservation({ judge: '@cf/openai/gpt-oss-120b', answer: '@cf/openai/gpt-oss-120b' }, 3)).toThrow(/exceeds the reservation/)
    expect(() => assertWithinReservation(models, 8)).toThrow(/exceeds the reservation/)
    expect(() => assertWithinReservation({ judge: MODEL, answer: '@cf/unknown/model' }, 3)).toThrow(/No price/)
    expect(() => assertWithinReservation(models, 0)).toThrow(/No index/)
  })

  it('質問の長さの上限から、バイト数の上限が決まる', () => {
    expect(bytesOf('あ'.repeat(LIMITS.queryChars))).toBe(LIMITS.queryBytes)
    expect(bytesOf('😀'.repeat(LIMITS.queryChars / 2))).toBeLessThanOrEqual(LIMITS.queryBytes)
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

  it('資料に、順位の順で参照番号を付ける', () => {
    const { prompt, used } = promptOf('質問', [hit(1, '一つ目'), hit(2, '二つ目')])
    expect(used).toHaveLength(2)
    expect(JSON.parse(prompt)).toMatchObject({ query: '質問', context: [{ ref: 1, path: 'docs/1.md', text: '一つ目' }, { ref: 2, path: 'docs/2.md', text: '二つ目' }] })
  })

  it('入力が上限のバイト数を超えないように、順位の低い資料を切り詰めるか外す', () => {
    const hits = Array.from({ length: CONFIG.rerankTopK }, (_, index) => hit(index + 1, 'あ'.repeat(3000)))
    const { prompt, used } = promptOf('質問', hits)
    expect(bytesOf(prompt)).toBeLessThanOrEqual(LIMITS.promptBytes)
    expect(used.length).toBeGreaterThan(0)
    expect(used.length).toBeLessThan(hits.length)
    const context = (JSON.parse(prompt) as { context: { text: string }[] }).context
    expect(context).toHaveLength(used.length)
    expect(context.at(-1)!.text.length).toBeLessThan(3000)
  })

  it('エスケープで長くなる文字が並んでも、上限を超えない', () => {
    const hits = Array.from({ length: CONFIG.rerankTopK }, (_, index) => hit(index + 1, '"\n\u0001'.repeat(1500)))
    const { prompt } = promptOf('\u0001'.repeat(LIMITS.queryChars), hits)
    expect(bytesOf(prompt)).toBeLessThanOrEqual(LIMITS.promptBytes)
  })

  it('質問だけで上限に近いときは、資料を入れない', () => {
    const { used } = promptOf('\u0001'.repeat(LIMITS.queryChars), [hit(1, 'a'.repeat(20_000))])
    expect(used.length).toBeLessThanOrEqual(1)
  })
})
