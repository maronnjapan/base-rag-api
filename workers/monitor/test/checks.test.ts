import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QUOTA } from '../../shared/contracts.ts'
import { checkLedgers, checkRecords, type Finding } from '../src/checks.ts'
import { ago, HOUR, ledgersWith, ledgerStatus, MINUTE, NOW, resetDatabase, seedCheck, seedDeadLetter, seedEvents, seedProbe, times } from './support.ts'

beforeEach(async () => {
  await resetDatabase()
  vi.restoreAllMocks()
})

const keysOf = (findings: Finding[]) => findings.map(finding => finding.key).sort()
const records = () => checkRecords(env.AUDIT_DB, NOW)

describe('台帳の状態から分かる異常', () => {
  it('異常がなければ、何も見つけない', async () => {
    expect(await checkLedgers(ledgersWith())).toEqual({ findings: [], undetermined: [] })
  })

  it('月の予算の 70%、90%、100% で、段階を上げて知らせる', async () => {
    const budget = QUOTA.ledgerMonthlyMicroUsd
    const { findings } = await checkLedgers(ledgersWith({
      // 確定した金額と、確保している金額の合計で判定する。
      A: { settledMicroUsd: budget * 0.7 - 1, heldMicroUsd: 0 },
      B: { settledMicroUsd: budget * 0.6, heldMicroUsd: budget * 0.1 },
      C: { settledMicroUsd: budget * 0.9, heldMicroUsd: 0 },
      D: { settledMicroUsd: budget, heldMicroUsd: 25_000 },
    }))

    expect(findings.map(finding => [finding.key, finding.level, finding.repeat])).toEqual([
      ['ledger-B/budget', 'info', false],
      ['ledger-C/budget', 'warning', false],
      ['ledger-D/budget', 'critical', false],
    ])
    expect(findings[0]).toMatchObject({ target: '予算の消費（台帳 B）', count: '月の予算の 70.0%（52.50 USD / 75.00 USD）' })
    expect(findings[2].count).toBe('月の予算の 100.0%（75.03 USD / 75.00 USD）')
  })

  it('受け取りの確認が 5 分を超えて届いていない監査記録を見つける', async () => {
    const { findings } = await checkLedgers(ledgersWith({
      A: { auditPending: 3, auditOldestPendingMs: 5 * MINUTE },
      B: { auditPending: 12, auditOldestPendingMs: 7 * MINUTE + 1 },
    }))

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'ledger-B/audit_backlog', level: 'critical', target: '監査の滞留（台帳 B）', count: '未確認 12 件、最も古い記録は 7 分前', repeat: true })
  })

  it('費用が不明の質問を見つける', async () => {
    const { findings } = await checkLedgers(ledgersWith({ C: { unknown: 2 } }))

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'ledger-C/unknown', level: 'warning', target: '費用が不明の質問（台帳 C）', count: '2 件', repeat: true })
  })

  it('止めている受付とモデルを、1 回だけ知らせる異常として見つける', async () => {
    const { findings } = await checkLedgers(ledgersWith({
      A: { stops: [
        { scope: 'intake', reason: 'incident 42', operator: 'operator-1', since: 1 },
        { scope: 'model:@cf/openai/gpt-oss-20b', reason: 'cost', operator: 'operator-2', since: 2 },
      ] },
    }))

    expect(findings.map(finding => [finding.key, finding.level, finding.repeat, finding.target])).toEqual([
      ['ledger-A/stop/intake', 'info', false, '受付の停止（台帳 A）'],
      ['ledger-A/stop/model:@cf/openai/gpt-oss-20b', 'info', false, 'モデルの呼び出しの停止（台帳 A、@cf/openai/gpt-oss-20b）'],
    ])
    // 止めた理由と担当者は、通知に書かない。
    expect(JSON.stringify(findings)).not.toMatch(/incident 42|operator-1|operator-2/)
  })

  it('state Worker を呼べないときは、すべての台帳を読めないものとして知らせる', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const check = await checkLedgers({ statuses: async () => { throw new Error('state worker is down') } })

    expect(check.findings).toHaveLength(1)
    expect(check.findings[0]).toMatchObject({ key: 'ledgers/unreadable', level: 'critical', target: '状態を読めない台帳（台帳 A、B、C、D）', count: '4 台帳', repeat: true })
    expect(check.undetermined).toEqual(['ledger-A/', 'ledger-B/', 'ledger-C/', 'ledger-D/'])
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('一部の台帳の状態がないときは、その台帳だけを読めないものとして扱う', async () => {
    const check = await checkLedgers({ statuses: async () => [ledgerStatus('A'), ledgerStatus('B', { unknown: 1 }), ledgerStatus('D')] })

    expect(keysOf(check.findings)).toEqual(['ledger-B/unknown', 'ledgers/unreadable'])
    expect(check.findings.find(finding => finding.key === 'ledgers/unreadable')).toMatchObject({ target: '状態を読めない台帳（台帳 C）', count: '1 台帳' })
    expect(check.undetermined).toEqual(['ledger-C/'])
  })
})

describe('回答失敗の増加', () => {
  const finished = (outcome: string, ts = ago(MINUTE)) => ({ event: 'api.finished', ts, outcome })

  it('5 分間の質問が 100 件以上で、失敗が 2% を超えると知らせる', async () => {
    await seedEvents([...times(95, finished('completed')), ...times(2, finished('insufficient')), ...times(2, finished('failed')), finished('aborted')])

    const findings = await records()

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'answers/failure_rate', level: 'critical', target: '回答失敗の増加', count: '直近 5 分の質問 100 件のうち、失敗 3 件（3.0%）', repeat: true })
  })

  it('失敗がちょうど 2% のときは知らせない', async () => {
    await seedEvents([...times(98, finished('completed')), ...times(2, finished('failed'))])

    expect(await records()).toEqual([])
  })

  it('質問が 100 件に満たないときは知らせない', async () => {
    await seedEvents([...times(49, finished('completed')), ...times(50, finished('failed'))])

    expect(await records()).toEqual([])
  })

  it('資料が不足していたという回答は、失敗に数えない', async () => {
    await seedEvents([...times(50, finished('completed')), ...times(50, finished('insufficient'))])

    expect(await records()).toEqual([])
  })

  it('5 分より前の記録は数えない', async () => {
    await seedEvents([...times(90, finished('completed')), ...times(10, finished('failed', ago(5 * MINUTE + 1)))])

    expect(await records()).toEqual([])
  })

  it('利用者ごとの上限で断った質問と、送り直されて実行しなかった質問は、計算に入れない', async () => {
    const limited = (reason: string) => ({ event: 'api.finished', ts: ago(MINUTE), outcome: 'limited', reason })
    await seedEvents([
      ...times(100, finished('completed')),
      ...times(20, limited('actor_daily_count')),
      ...times(20, limited('actor_concurrency')),
      ...times(20, finished('duplicate')),
    ])

    expect(await records()).toEqual([])
  })

  it('計算に入れない質問を除くと 100 件に満たないときは、知らせない', async () => {
    await seedEvents([...times(60, finished('completed')), ...times(30, finished('failed')), ...times(40, finished('duplicate'))])

    expect(await records()).toEqual([])
  })

  it('台帳の上限と受付の停止で断った質問は、失敗に数える', async () => {
    await seedEvents([
      ...times(97, finished('completed')),
      { event: 'api.finished', ts: ago(MINUTE), outcome: 'limited', reason: 'ledger_monthly_budget' },
      { event: 'api.finished', ts: ago(MINUTE), outcome: 'limited', reason: 'ledger_concurrency' },
      { event: 'api.finished', ts: ago(MINUTE), outcome: 'stopped', reason: 'audit_backlog' },
    ])

    expect((await records()).map(finding => [finding.key, finding.count])).toEqual([
      ['answers/failure_rate', '直近 5 分の質問 100 件のうち、失敗 3 件（3.0%）'],
    ])
  })
})

describe('回答の遅延', () => {
  const answered = (elapsed_ms: number, ts = ago(MINUTE)) => ({ event: 'api.finished', ts, outcome: 'completed', elapsed_ms })

  it('10 分間の所要時間の 95 パーセンタイルが 15 秒を超えると知らせる', async () => {
    // 20 件の 95% に当たるのは、小さい順で 19 番目の値である。
    await seedEvents([...times(18, answered(2_000)), answered(18_200), answered(40_000)])

    const findings = await records()

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'answers/latency', level: 'warning', target: '回答の遅延', count: '直近 10 分の回答 20 件で、所要時間の 95 パーセンタイルは 18.2 秒', repeat: true })
  })

  it('95 パーセンタイルがちょうど 15 秒のときは知らせない', async () => {
    await seedEvents([...times(18, answered(2_000)), answered(15_000), answered(40_000)])

    expect(await records()).toEqual([])
  })

  it('件数が少ないときは判定しない', async () => {
    await seedEvents(times(19, answered(40_000)))

    expect(await records()).toEqual([])
  })

  it('10 分より前の記録は数えない', async () => {
    await seedEvents([...times(20, answered(2_000)), ...times(20, answered(40_000, ago(10 * MINUTE + 1)))])

    expect(await records()).toEqual([])
  })

  it('回答を返し終えなかった質問の時間は、計算に入れない', async () => {
    await seedEvents([
      ...times(20, answered(2_000)),
      // 制限時間で打ち切った質問は、回答失敗の増加で知らせる。
      ...times(5, { event: 'api.finished', ts: ago(MINUTE), outcome: 'failed', reason: 'deadline', elapsed_ms: 45_000 }),
    ])

    expect(await records()).toEqual([])
  })

  it('資料が不足していたという回答の時間は、計算に入れる', async () => {
    await seedEvents([...times(18, answered(2_000)), ...times(2, { event: 'api.finished', ts: ago(MINUTE), outcome: 'insufficient', elapsed_ms: 16_000 })])

    expect((await records()).map(finding => finding.key)).toEqual(['answers/latency'])
  })
})

describe('署名拒否の急増', () => {
  const rejected = (reason: string, ts = ago(MINUTE)) => ({ event: 'api.rejected', ts, reason })
  const tokenRejected = (reason: string, ts = ago(MINUTE)) => ({ event: 'auth.token_rejected', source: 'auth', ts, reason })
  const hourAgo = ago(HOUR + MINUTE)

  it('5 分間に 50 件以上あり、1 時間前が 0 件なら知らせる', async () => {
    await seedEvents([
      ...times(20, rejected('dpop_invalid')),
      ...times(10, rejected('mtls_mismatch')),
      ...times(10, rejected('token_invalid')),
      ...times(5, tokenRejected('invalid_dpop_proof')),
      ...times(5, tokenRejected('invalid_client')),
    ])

    const findings = await records()

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'access/signature_rejections', level: 'warning', target: '署名拒否の急増', count: '直近 5 分に 50 件（1 時間前の 5 分間は 0 件）', repeat: true })
  })

  it('50 件に満たないときは知らせない', async () => {
    await seedEvents(times(49, rejected('dpop_replayed')))

    expect(await records()).toEqual([])
  })

  it('1 時間前の 3 倍に満たないときは知らせない', async () => {
    await seedEvents([...times(59, rejected('dpop_invalid')), ...times(20, rejected('dpop_invalid', hourAgo))])

    expect(await records()).toEqual([])
  })

  it('1 時間前の 3 倍以上なら知らせる', async () => {
    await seedEvents([...times(60, rejected('dpop_invalid')), ...times(15, rejected('dpop_invalid', hourAgo)), ...times(5, tokenRejected('invalid_client', hourAgo))])

    const findings = await records()

    expect(findings.map(finding => finding.count)).toEqual(['直近 5 分に 60 件（1 時間前の 5 分間は 20 件）'])
  })

  it('署名と関係のない理由の拒否は数えない', async () => {
    await seedEvents([
      ...times(30, rejected('dpop_invalid')),
      ...times(40, rejected('rate_limited')),
      ...times(40, rejected('invalid_query')),
      ...times(40, tokenRejected('invalid_grant')),
      ...times(40, { event: 'auth.login_failed', source: 'auth', ts: ago(MINUTE), reason: 'invalid_client' }),
    ])

    expect(await records()).toEqual([])
  })
})

describe('権限違反', () => {
  it('1 件でもあれば知らせる', async () => {
    await seedEvents([{ event: 'api.rejected', ts: ago(59 * MINUTE), reason: 'scope_violation' }])

    const findings = await records()

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'access/scope_violation', level: 'critical', target: '権限違反', count: '直近 1 時間に 1 件', repeat: true })
    expect(findings[0].lookAt).toMatch(/^受付を止めてください。/)
  })

  it('1 時間より前の記録と、ほかの理由の拒否は数えない', async () => {
    await seedEvents([
      { event: 'api.rejected', ts: ago(HOUR + 1), reason: 'scope_violation' },
      { event: 'api.rejected', ts: ago(MINUTE), reason: 'insufficient_scope' },
    ])

    expect(await records()).toEqual([])
  })
})

describe('保存できなかった監査記録', () => {
  it('24 時間のうちに 1 件でもあれば知らせる', async () => {
    await seedDeadLetter('rag-audit-dlq:m1', ago(23 * HOUR))
    await seedDeadLetter('rag-audit:m2', ago(2 * HOUR), 'conflict')
    await seedDeadLetter('rag-audit-dlq:m0', ago(24 * HOUR + 1))

    const findings = await records()

    expect(findings).toHaveLength(1)
    // 時間ではくり返さず、新しい行が増えたときに、もう一度知らせる。
    expect(findings[0]).toMatchObject({ key: 'audit/dead_letters', level: 'critical', target: '保存できなかった監査記録', count: '直近 24 時間に 2 件', repeat: false, latestAt: ago(2 * HOUR) })
  })

  it('24 時間より前の行だけなら知らせない', async () => {
    await seedDeadLetter('rag-audit-dlq:m0', ago(24 * HOUR + 1))

    expect(await records()).toEqual([])
  })
})

describe('監査記録の連番の異常', () => {
  it('台帳ごとの最新の確認が失敗していれば知らせる', async () => {
    await seedCheck('ledger-A', ago(30 * HOUR), { gaps: 0, ok: true })
    await seedCheck('ledger-A', ago(6 * HOUR), { min_seq: 1, max_seq: 12, count: 10, gaps: 2, ok: false })
    await seedCheck('ledger-B', ago(6 * HOUR), { gaps: 0, ok: true })

    const findings = await records()

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'audit/sequence/ledger-A', level: 'critical', target: '監査記録の連番の異常（台帳 A）', count: '連番 1 から 12 までの範囲で、欠けている連番 2 件、重複している記録 0 件（保存されている記録は 10 件）', repeat: false, latestAt: ago(6 * HOUR) })
  })

  it('連番が欠けていなくても、同じ連番の記録が重複していれば知らせる', async () => {
    await seedCheck('ledger-C', ago(6 * HOUR), { min_seq: 5, max_seq: 9, count: 7, gaps: 0, ok: false })

    const findings = await records()

    expect(findings.map(finding => [finding.key, finding.count])).toEqual([
      ['audit/sequence/ledger-C', '連番 5 から 9 までの範囲で、欠けている連番 0 件、重複している記録 2 件（保存されている記録は 7 件）'],
    ])
  })

  it('前の確認が失敗していても、最新の確認が成功していれば知らせない', async () => {
    await seedCheck('ledger-A', ago(30 * HOUR), { gaps: 2, ok: false })
    await seedCheck('ledger-A', ago(6 * HOUR), { gaps: 0, ok: true })

    expect(await records()).toEqual([])
  })
})

describe('費用の急増', () => {
  const settled = (amount_microusd: number, ts = ago(10 * MINUTE)) => ({ event: 'quota.settled', source: 'ledger-A', ts, amount_microusd })

  it('予約した金額を超えた精算が 1 件でもあれば知らせる', async () => {
    await seedEvents([settled(QUOTA.reservationMicroUsd + 1), settled(16_000)])

    const findings = await records()

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'cost/over_reservation', level: 'critical', target: '費用の急増', count: '直近 1 時間に、予約した金額（0.150 USD）を超えた精算が 1 件', repeat: true })
  })

  it('予約した金額と同じ精算と、1 時間より前の精算は数えない', async () => {
    await seedEvents([settled(QUOTA.reservationMicroUsd), settled(QUOTA.reservationMicroUsd * 2, ago(HOUR + 1))])

    expect(await records()).toEqual([])
  })
})

describe('定期試験の失敗', () => {
  it('直近の 2 回が続けて失敗していれば知らせる', async () => {
    await seedProbe(ago(45 * MINUTE), true)
    await seedProbe(ago(30 * MINUTE), false, 'token', 'invalid_client')
    await seedProbe(ago(15 * MINUTE), false, 'api', 'http_503')

    const findings = await records()

    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ key: 'probe/failed', level: 'critical', target: '定期試験の失敗', count: '2 回続けて失敗（最後の試験は、段階が api、理由が http_503）', repeat: true })
  })

  it('直近の 1 回だけの失敗では知らせない', async () => {
    await seedProbe(ago(45 * MINUTE), false, 'api', 'http_503')
    await seedProbe(ago(30 * MINUTE), true)
    await seedProbe(ago(15 * MINUTE), false, 'api', 'http_503')

    expect(await records()).toEqual([])
  })

  it('試験の結果が 1 回分しかないときは知らせない', async () => {
    await seedProbe(ago(15 * MINUTE), false, 'api', 'http_503')

    expect(await records()).toEqual([])
  })
})

describe('通知に書く文', () => {
  it('どの異常も、対象と件数を持ち、調べる場所をです・ます体の文で書く', async () => {
    await seedEvents([{ event: 'api.rejected', ts: ago(MINUTE), reason: 'scope_violation' }])
    await seedDeadLetter('rag-audit-dlq:m1', ago(HOUR))
    const { findings } = await checkLedgers(ledgersWith({ A: { unknown: 1, auditPending: 1, auditOldestPendingMs: 6 * MINUTE } }))

    for (const finding of [...findings, ...await records()]) {
      expect(finding.target).not.toBe('')
      expect(finding.count).not.toBe('')
      expect(finding.lookAt).toMatch(/(ください|ます|ません)。$/)
    }
  })
})
