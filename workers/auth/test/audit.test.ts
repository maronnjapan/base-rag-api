import type { Queue } from '@cloudflare/workers-types'
import { describe, expect, it, vi } from 'vitest'
import { verifyAuditEvent } from '../../shared/audit.ts'
import type { AuditEvent } from '../../shared/contracts.ts'
import { authAuditOf } from '../src/audit.ts'

function queue() {
  const sent: AuditEvent[] = []
  return { sent, binding: { send: async (event: AuditEvent) => void sent.push(event) } as unknown as Queue }
}

describe('認可の記録', () => {
  it('記録にハッシュを付けて、Queue に送る', async () => {
    const { sent, binding } = queue()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await authAuditOf({ AUDIT_QUEUE: binding })('auth.token_issued', { client_id: 'app', grant_type: 'client_credentials', http_status: 200 })
    log.mockRestore()
    expect(sent).toMatchObject([{ event: 'auth.token_issued', source: 'auth', seq: 0, client_id: 'app' }])
    expect(sent[0].event_id).toMatch(/^evt_[0-9a-f]{32}$/)
    expect(await verifyAuditEvent(sent[0])).toBe(true)
  })

  it('拒否の記録は、1 分に 60 件までしか Queue に送らない', async () => {
    const { sent, binding } = queue()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const audit = authAuditOf({ AUDIT_QUEUE: binding })
    for (let count = 0; count < 70; count += 1) await audit('auth.token_rejected', { reason: 'invalid_client', http_status: 401 })
    // 発行の記録は、件数を抑えない。
    for (let count = 0; count < 5; count += 1) await audit('auth.token_issued', { http_status: 200 })
    expect(sent.filter(event => event.event === 'auth.token_rejected')).toHaveLength(60)
    expect(sent.filter(event => event.event === 'auth.token_issued')).toHaveLength(5)
    // Queue に送らなかった記録も、Workers Logs には残る。
    expect(log).toHaveBeenCalledTimes(75)
    log.mockRestore()
  })

  it('Queue への送信に失敗しても、例外を投げない', async () => {
    const failing = { send: async () => { throw new Error('queue unavailable') } } as unknown as Queue
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(authAuditOf({ AUDIT_QUEUE: failing })('auth.token_issued', { http_status: 200 })).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledOnce()
    log.mockRestore()
    error.mockRestore()
  })
})
