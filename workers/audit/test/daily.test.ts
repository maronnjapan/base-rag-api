import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { handleAuditBatch } from '../src/consumer.ts'
import { checkSequences, purgeExpired, runDaily } from '../src/daily.ts'
import { insertDeadLetter } from '../src/store.ts'
import { deadLetterRows, depsWith, eventRows, FakeMessage, FakeReceipts, QUEUE, resetStores, sealed } from './support.ts'

const NOW = new Date('2026-12-24T18:23:00.000Z')

beforeEach(async () => {
  await resetStores()
  vi.restoreAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

/** 台帳の記録を、連番ごとに 1 件ずつ保存する。 */
async function store(source: string, seqs: number[], ts = '2026-12-24T12:00:00.000Z'): Promise<void> {
  const messages = await Promise.all(seqs.map(async seq => new FakeMessage(await sealed({ source, seq, ts }))))
  await handleAuditBatch(QUEUE, messages, depsWith(new FakeReceipts()))
}

interface CheckRow {
  checked_at: string
  source: string
  min_seq: number | null
  max_seq: number | null
  count: number
  gaps: number
  ok: number
}

async function checkRows(): Promise<CheckRow[]> {
  return (await env.AUDIT_DB.prepare('SELECT * FROM audit_checks ORDER BY checked_at, source').all<CheckRow>()).results
}

describe('期限を過ぎた行の削除', () => {
  it('ts から 30 日を過ぎた記録だけを消す', async () => {
    await store('ledger-A', [1], '2026-11-24T18:22:59.999Z')
    await store('ledger-A', [2], '2026-11-24T18:23:00.000Z')
    await store('api', [0], '2026-10-01T00:00:00.000Z')

    expect(await purgeExpired(env.AUDIT_DB, NOW)).toEqual({ audit_events: 2, dead_letters: 0, audit_checks: 0, monitor_probes: 0 })

    expect((await eventRows()).map(row => [row.source, row.seq])).toEqual([['ledger-A', 2]])
  })

  it('受け取ってから 30 日を過ぎた dead_letters を消す', async () => {
    const letter = { queue: QUEUE, body: '{}', reason: 'invalid_shape' as const }
    await insertDeadLetter(env.AUDIT_DB, { ...letter, messageId: 'old', receivedAt: '2026-11-24T18:22:59.999Z' })
    await insertDeadLetter(env.AUDIT_DB, { ...letter, messageId: 'new', receivedAt: '2026-11-24T18:23:00.000Z' })

    expect(await purgeExpired(env.AUDIT_DB, NOW)).toEqual({ audit_events: 0, dead_letters: 1, audit_checks: 0, monitor_probes: 0 })

    expect((await deadLetterRows()).map(row => row.id)).toEqual([`${QUEUE}:new`])
  })

  it('30 日を過ぎた連番の確認の結果と、定期試験の結果を消す', async () => {
    const check = env.AUDIT_DB.prepare('INSERT INTO audit_checks (checked_at, source, min_seq, max_seq, count, gaps, ok) VALUES (?1, ?2, 1, 1, 1, 0, 1)')
    const probe = env.AUDIT_DB.prepare("INSERT INTO monitor_probes (ts, mode, ok, http_status, elapsed_ms, stage, reason) VALUES (?1, 'json', 1, 200, 1200, NULL, NULL)")
    await env.AUDIT_DB.batch([
      check.bind('2026-11-24T18:22:59.999Z', 'ledger-A'),
      check.bind('2026-11-24T18:23:00.000Z', 'ledger-A'),
      probe.bind('2026-11-24T18:22:59.999Z'),
      probe.bind('2026-11-24T18:23:00.000Z'),
    ])
    // 異常の行は、解消していても消さない。
    await env.AUDIT_DB.prepare("INSERT INTO monitor_alerts (key, level, first_seen, last_seen, last_notified, resolved_at, summary) VALUES ('probe/failed', 'critical', ?1, ?1, ?1, ?1, '定期試験の失敗')").bind('2026-10-01T00:00:00.000Z').run()

    expect(await purgeExpired(env.AUDIT_DB, NOW)).toEqual({ audit_events: 0, dead_letters: 0, audit_checks: 1, monitor_probes: 1 })

    expect((await checkRows()).map(row => row.checked_at)).toEqual(['2026-11-24T18:23:00.000Z'])
    expect((await env.AUDIT_DB.prepare('SELECT ts FROM monitor_probes').all<{ ts: string }>()).results.map(row => row.ts)).toEqual(['2026-11-24T18:23:00.000Z'])
    expect((await env.AUDIT_DB.prepare('SELECT COUNT(*) AS count FROM monitor_alerts').first<{ count: number }>())?.count).toBe(1)
  })

  it('R2 のオブジェクトは消さない', async () => {
    await store('ledger-A', [1], '2026-10-01T00:00:00.000Z')

    await purgeExpired(env.AUDIT_DB, NOW)

    expect(await eventRows()).toEqual([])
    expect((await env.AUDIT_BUCKET.list({ prefix: 'events/2026/10/01/ledger-A/' })).objects).toHaveLength(1)
  })
})

describe('連番の確認', () => {
  it('台帳ごとに 1 行ずつ結果を書く', async () => {
    await store('ledger-A', [7, 8, 9])
    await store('ledger-B', [1])

    const checks = await checkSequences(env.AUDIT_DB, NOW)

    expect(checks.map(check => check.ok)).toEqual([true, true, true, true])
    expect(await checkRows()).toEqual([
      { checked_at: NOW.toISOString(), source: 'ledger-A', min_seq: 7, max_seq: 9, count: 3, gaps: 0, ok: 1 },
      { checked_at: NOW.toISOString(), source: 'ledger-B', min_seq: 1, max_seq: 1, count: 1, gaps: 0, ok: 1 },
      { checked_at: NOW.toISOString(), source: 'ledger-C', min_seq: null, max_seq: null, count: 0, gaps: 0, ok: 1 },
      { checked_at: NOW.toISOString(), source: 'ledger-D', min_seq: null, max_seq: null, count: 0, gaps: 0, ok: 1 },
    ])
  })

  it('連番が飛んでいる台帳を見つける', async () => {
    await store('ledger-A', [1, 2, 3])
    await store('ledger-B', [1, 2, 5, 6, 8])

    const checks = await checkSequences(env.AUDIT_DB, NOW)

    expect(checks.find(check => check.source === 'ledger-A')).toMatchObject({ gaps: 0, ok: true })
    expect(checks.find(check => check.source === 'ledger-B')).toEqual({ source: 'ledger-B', minSeq: 1, maxSeq: 8, count: 5, gaps: 3, ok: false })
    expect((await checkRows()).find(row => row.source === 'ledger-B')).toMatchObject({ min_seq: 1, max_seq: 8, count: 5, gaps: 3, ok: 0 })
  })

  it('同じ連番の記録が 2 つあるときも、異常として扱う', async () => {
    await store('ledger-C', [1, 2, 2, 3])

    const checks = await checkSequences(env.AUDIT_DB, NOW)

    expect(checks.find(check => check.source === 'ledger-C')).toEqual({ source: 'ledger-C', minSeq: 1, maxSeq: 3, count: 4, gaps: 0, ok: false })
  })

  it('届いたばかりの記録は、まだ届いていない記録が前にあっても欠落と数えない', async () => {
    await store('ledger-A', [1, 2], '2026-12-24T18:12:59.000Z')
    // 連番 3 は、まだ Queue の中にある。
    await store('ledger-A', [4], '2026-12-24T18:20:00.000Z')

    const checks = await checkSequences(env.AUDIT_DB, NOW)

    expect(checks.find(check => check.source === 'ledger-A')).toEqual({ source: 'ledger-A', minSeq: 1, maxSeq: 2, count: 2, gaps: 0, ok: true })
  })

  it('台帳ではない送信元の記録は確かめない', async () => {
    await store('api', [0, 0, 0])

    await checkSequences(env.AUDIT_DB, NOW)

    expect((await checkRows()).map(row => row.source)).toEqual(['ledger-A', 'ledger-B', 'ledger-C', 'ledger-D'])
  })
})

describe('毎日の定期処理', () => {
  it('期限を過ぎた行を消してから、残った記録の連番を確かめる', async () => {
    await store('ledger-A', [1, 2], '2026-11-01T00:00:00.000Z')
    await store('ledger-A', [3, 4])

    await runDaily(env.AUDIT_DB, NOW)

    expect((await eventRows()).map(row => row.seq)).toEqual([3, 4])
    expect((await checkRows()).find(row => row.source === 'ledger-A')).toMatchObject({ min_seq: 3, max_seq: 4, count: 2, gaps: 0, ok: 1 })
  })

  it('連番が飛んでいるときは、エラーとして記録する', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await store('ledger-D', [1, 3])
    error.mockClear()

    await runDaily(env.AUDIT_DB, NOW)

    expect(error).toHaveBeenCalledTimes(1)
    expect(JSON.parse(error.mock.calls[0][0] as string)).toEqual({ event: 'audit.sequence_checked', source: 'ledger-D', min_seq: 1, max_seq: 3, count: 2, gaps: 1, ok: false })
  })

  it('行を消せなかった日も、連番を確かめる。失敗はログに残し、呼び出しも失敗させる', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await store('ledger-A', [1, 2])
    await env.AUDIT_DB.exec('DROP TABLE dead_letters')
    error.mockClear()

    await expect(runDaily(env.AUDIT_DB, NOW)).rejects.toThrow(/dead_letters/)

    expect((await checkRows()).map(row => [row.source, row.ok])).toEqual([['ledger-A', 1], ['ledger-B', 1], ['ledger-C', 1], ['ledger-D', 1]])
    const lines = error.mock.calls.map(call => JSON.parse(call[0] as string))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ event: 'audit.daily_failed', step: 'purge' })
    expect(lines[0].error).toContain('dead_letters')
  })

  it('連番を確かめられなかったときも、失敗をログに残し、呼び出しを失敗させる', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await store('ledger-A', [1], '2026-11-01T00:00:00.000Z')
    await env.AUDIT_DB.exec('DROP TABLE audit_checks')
    error.mockClear()

    await expect(runDaily(env.AUDIT_DB, NOW)).rejects.toThrow(/audit_checks/)

    // 監査記録の期限を過ぎた行は、消されている。
    expect(await eventRows()).toEqual([])
    // audit_checks の古い行を消す処理も失敗するので、行の削除と連番の確認の両方がログに残る。
    expect(error.mock.calls.map(call => JSON.parse(call[0] as string))).toMatchObject([
      { event: 'audit.daily_failed', step: 'purge' },
      { event: 'audit.daily_failed', step: 'sequence_check' },
    ])
  })
})
