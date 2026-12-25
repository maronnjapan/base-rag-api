import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it } from 'vitest'
import { LOGIN_GUARD } from '../../shared/contracts.ts'
import type { LoginGuard } from '../src/index.ts'
import { HOUR, SECOND, T0 } from './helpers.ts'

afterEach(reset)

/** LoginGuard の Durable Object を開き、テストが進める時計に差し替える。名前は、Auth Worker が作るアカウントのハッシュに当たる。 */
async function openGuard(account = 'a'.repeat(64)) {
  const stub = exports.LoginGuard.getByName(account)
  const clock = { now: T0 }
  await runInDurableObject(stub, (instance: LoginGuard) => {
    instance.clock = () => clock.now
  })
  const alarmAt = () => runInDurableObject(stub, (_instance: LoginGuard, state) => state.storage.getAlarm())
  return { stub, clock, alarmAt }
}

async function fail(stub: DurableObjectStub<LoginGuard>, times: number) {
  let last = { failures: 0, retryAfterSeconds: 0 }
  for (let count = 0; count < times; count += 1) last = await stub.recordFailure()
  return last
}

describe('LoginGuard', () => {
  it('starts a wait of 60 seconds after 5 consecutive failures', async () => {
    const { stub, clock } = await openGuard()
    expect(LOGIN_GUARD).toMatchObject({ failuresBeforeWait: 5, firstWaitSeconds: 60, maxWaitSeconds: 900 })
    expect(await stub.check()).toEqual({ allowed: true, retryAfterSeconds: 0 })

    expect(await fail(stub, 4)).toEqual({ failures: 4, retryAfterSeconds: 0 })
    expect(await stub.check()).toEqual({ allowed: true, retryAfterSeconds: 0 })

    expect(await stub.recordFailure()).toEqual({ failures: 5, retryAfterSeconds: 60 })
    expect(await stub.check()).toEqual({ allowed: false, retryAfterSeconds: 60 })
    clock.now = T0 + 30 * SECOND + 1
    expect(await stub.check()).toEqual({ allowed: false, retryAfterSeconds: 30 })
    clock.now = T0 + 60 * SECOND
    expect(await stub.check()).toEqual({ allowed: true, retryAfterSeconds: 0 })
  })

  it('doubles the wait on each further failure up to 900 seconds', async () => {
    const { stub } = await openGuard()
    await fail(stub, 5)
    const waits: number[] = []
    for (let count = 0; count < 6; count += 1) waits.push((await stub.recordFailure()).retryAfterSeconds)
    expect(waits).toEqual([120, 240, 480, 900, 900, 900])
    expect(await stub.check()).toEqual({ allowed: false, retryAfterSeconds: 900 })
  })

  it('resets the count on success', async () => {
    const { stub, alarmAt } = await openGuard()
    await fail(stub, 6)
    expect(await stub.check()).toMatchObject({ allowed: false })

    await stub.recordSuccess()
    expect(await stub.check()).toEqual({ allowed: true, retryAfterSeconds: 0 })
    expect(await alarmAt()).toBeNull()
    expect(await stub.recordFailure()).toEqual({ failures: 1, retryAfterSeconds: 0 })
  })

  it('forgets the failures 24 hours after the last failure', async () => {
    const { stub, clock, alarmAt } = await openGuard()
    await fail(stub, 3)
    clock.now = T0 + HOUR
    expect(await stub.recordFailure()).toEqual({ failures: 4, retryAfterSeconds: 0 })
    // アラームは、最後の失敗から 24 時間後に設定し直される。
    expect(await alarmAt()).toBe(T0 + HOUR + LOGIN_GUARD.forgetAfterSeconds * SECOND)

    clock.now = T0 + HOUR + LOGIN_GUARD.forgetAfterSeconds * SECOND
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const rows = await runInDurableObject(stub, (_instance: LoginGuard, state) => state.storage.sql.exec('SELECT failures FROM guard').toArray())
    expect(rows).toEqual([])
    expect(await alarmAt()).toBeNull()
    expect(await stub.recordFailure()).toEqual({ failures: 1, retryAfterSeconds: 0 })
  })

  it('counts each account separately', async () => {
    const first = await openGuard('a'.repeat(64))
    const second = await openGuard('b'.repeat(64))
    await fail(first.stub, 5)
    expect(await first.stub.check()).toMatchObject({ allowed: false })
    expect(await second.stub.check()).toEqual({ allowed: true, retryAfterSeconds: 0 })
  })
})
