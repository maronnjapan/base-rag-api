import { reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it } from 'vitest'
import { REPLAY_MIN_TTL_SECONDS } from '../../shared/contracts.ts'
import type { Replay } from '../src/index.ts'
import { native, SECOND, T0 } from './helpers.ts'

afterEach(reset)

const T0_SECONDS = T0 / 1000

/** Replay の Durable Object を開き、テストが進める時計に差し替える。 */
async function openReplay() {
  const stub = exports.Replay.getByName('replay-0')
  const clock = { now: T0 }
  await runInDurableObject(stub, (instance: Replay) => {
    instance.clock = () => clock.now
  })
  const keys = () => runInDurableObject(stub, (_instance: Replay, state) => state.storage.sql.exec<{ key: string }>('SELECT key FROM seen ORDER BY key').toArray().map(row => row.key))
  const alarmAt = () => runInDurableObject(stub, (_instance: Replay, state) => state.storage.getAlarm())
  return { stub, clock, keys, alarmAt }
}

describe('Replay', () => {
  it('accepts a key only once', async () => {
    const { stub } = await openReplay()
    expect(await stub.consume('proof-1', T0_SECONDS + 60)).toBe(true)
    expect(await stub.consume('proof-1', T0_SECONDS + 60)).toBe(false)
    expect(await stub.consume('proof-2', T0_SECONDS + 60)).toBe(true)

    // 同時に届いた同じキーは、どちらか 1 つだけが受け付けられる。
    const results = await Promise.all([stub.consume('proof-3', T0_SECONDS + 60), stub.consume('proof-3', T0_SECONDS + 60)])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('remembers a key for at least 120 seconds, or until expiresAt when that is later', async () => {
    const { stub, clock } = await openReplay()
    expect(REPLAY_MIN_TTL_SECONDS).toBe(120)
    expect(await stub.consume('short', T0_SECONDS + 5)).toBe(true)
    expect(await stub.consume('long', T0_SECONDS + 300)).toBe(true)

    clock.now = T0 + 119 * SECOND
    expect(await stub.consume('short', T0_SECONDS + 5)).toBe(false)

    // 覚えておく時間が過ぎたキーは、初めてのキーとして扱う。
    clock.now = T0 + 120 * SECOND
    expect(await stub.consume('long', T0_SECONDS + 300)).toBe(false)
    expect(await stub.consume('short', T0_SECONDS + 125)).toBe(true)

    clock.now = T0 + 299 * SECOND
    expect(await stub.consume('long', T0_SECONDS + 300)).toBe(false)
    clock.now = T0 + 300 * SECOND
    expect(await stub.consume('long', T0_SECONDS + 400)).toBe(true)
  })

  it('purges expired keys from the alarm and stops when nothing is left', async () => {
    const { stub, clock, keys, alarmAt } = await openReplay()
    expect(await alarmAt()).toBeNull()
    await stub.consume('short', T0_SECONDS + 5)
    await stub.consume('long', T0_SECONDS + 300)
    expect(await alarmAt()).toBe(T0 + 120 * SECOND)

    clock.now = T0 + 120 * SECOND
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await keys()).toEqual(['long'])
    // 覚えているキーがある間は、アラームが続く。
    expect(await alarmAt()).toBe(T0 + 240 * SECOND)

    clock.now = T0 + 300 * SECOND
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    expect(await keys()).toEqual([])
    expect(await alarmAt()).toBeNull()

    // 次のキーが届くと、アラームがまた設定される。
    expect(await stub.consume('long', T0_SECONDS + 400)).toBe(true)
    expect(await alarmAt()).toBe(T0 + 420 * SECOND)
  })

  it('rejects keys longer than 512 characters and other invalid values', async () => {
    const { stub, keys } = await openReplay()
    expect(await stub.consume('k'.repeat(512), T0_SECONDS + 60)).toBe(true)
    await expect(native(stub.consume('k'.repeat(513), T0_SECONDS + 60))).rejects.toThrow('key is not valid')
    await expect(native(stub.consume('', T0_SECONDS + 60))).rejects.toThrow('key is not valid')
    await expect(native(stub.consume('proof-1', Number.NaN))).rejects.toThrow('expiresAt is not valid')
    expect(await keys()).toEqual(['k'.repeat(512)])
  })
})
