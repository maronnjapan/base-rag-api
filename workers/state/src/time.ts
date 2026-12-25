/**
 * 予算と件数の期間を区切る関数。期間は UTC で区切る。
 */

/** UTC の月（`2026-12` の形）。 */
export function utcMonth(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7)
}

/** UTC の日付（`2026-12-24` の形）。 */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** 次の月（UTC）が始まるまでの秒数。1 秒に満たない端数は切り上げる。 */
export function secondsUntilNextUtcMonth(ms: number): number {
  const date = new Date(ms)
  return secondsUntil(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1), ms)
}

/** 次の日（UTC）が始まるまでの秒数。1 秒に満たない端数は切り上げる。 */
export function secondsUntilNextUtcDay(ms: number): number {
  const date = new Date(ms)
  return secondsUntil(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1), ms)
}

function secondsUntil(target: number, ms: number): number {
  return Math.ceil((target - ms) / 1000)
}
