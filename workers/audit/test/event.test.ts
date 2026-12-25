import { describe, expect, it } from 'vitest'
import { parseAuditEvent } from '../src/event.ts'
import { sealed } from './support.ts'

describe('監査記録の検査', () => {
  it('必ずある項目とハッシュが正しい記録を受け付ける', async () => {
    const event = await sealed({ ts: '2026-12-13T04:00:08.420Z' })

    const parsed = await parseAuditEvent(event)

    expect(parsed).toMatchObject({
      ok: true,
      event: { eventId: event.event_id, source: 'ledger-A', seq: 1, hash: event.hash, ts: '2026-12-13T04:00:08.420Z', objectKey: `events/2026/12/13/ledger-A/${event.event_id}.json` },
    })
  })

  it.each([
    ['event_id がない', { event_id: undefined }],
    ['event_id が空', { event_id: '' }],
    ['source が文字列ではない', { source: 7 }],
    ['event が空', { event: '' }],
    ['seq が整数ではない', { seq: 1.5 }],
    ['seq が文字列', { seq: '1' }],
    ['ts が日時として読めない', { ts: '2026-13-45T00:00:00Z' }],
    ['ts にタイムゾーンがない', { ts: '2026-12-13T04:00:08' }],
    ['hash がない', { hash: undefined }],
  ])('%s記録を断る', async (_name, overrides) => {
    const event = { ...(await sealed()), ...overrides }

    expect(await parseAuditEvent(event)).toEqual({ ok: false, reason: 'invalid_shape' })
  })

  it('内容を書き換えた記録を、ハッシュの違いで断る', async () => {
    const event = await sealed()

    expect(await parseAuditEvent({ ...event, seq: 2 })).toEqual({ ok: false, reason: 'invalid_hash' })
    expect(await parseAuditEvent({ ...event, extra: 'added' })).toEqual({ ok: false, reason: 'invalid_hash' })
  })

  it('記録ではない本文を断る', async () => {
    expect(await parseAuditEvent('{broken')).toEqual({ ok: false, reason: 'invalid_json' })
    expect(await parseAuditEvent('"text"')).toEqual({ ok: false, reason: 'invalid_shape' })
    expect(await parseAuditEvent(null)).toEqual({ ok: false, reason: 'invalid_shape' })
    expect(await parseAuditEvent([])).toEqual({ ok: false, reason: 'invalid_shape' })
  })

  it('R2 のキーに入れる値は、階層が変わらないように符号化する', async () => {
    const event = await sealed({ source: 'api/v2', event_id: 'evt_a/b' })

    const parsed = await parseAuditEvent(event)

    expect(parsed).toMatchObject({ ok: true, event: { objectKey: 'events/2026/12/13/api%2Fv2/evt_a%2Fb.json' } })
  })
})
