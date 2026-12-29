import type { QuotaRpc, Stage } from '../../shared/contracts.ts'
import { UpstreamError } from './rag/errors.ts'

/** 質問の処理を、途中で終える理由。 */
export type StopReason = 'deadline' | 'client_disconnected' | 'call_limit' | 'checkpoint_refused'

export class StopError extends Error {
  constructor(readonly reason: StopReason, readonly stage: Stage, readonly detail?: string) {
    super(detail ?? reason)
    this.name = 'StopError'
  }
}

export interface MeteredCall {
  stage: Stage
  model: string | null
  /** この呼び出しの最大額。応答から金額が分からないときに使う。 */
  maxMicroUsd: number
  /**
   * `refused` は、呼び出す前に止めたもの。費用は発生していない。
   * `running` は、呼び出したが結果を受け取っていないもの。金額は分からない。
   * `done` は、結果を受け取ったもの。`microUsd` に金額が入る。
   */
  state: 'refused' | 'running' | 'done'
  microUsd: number
}

export interface MeterOptions {
  quota: Pick<QuotaRpc, 'checkpoint'>
  operationId: string
  /** この時刻（Unix epoch ミリ秒）を過ぎたら、新しい呼び出しを始めない。 */
  deadline: number
  /** 利用者が接続を切ったかどうか。 */
  aborted: () => boolean
  /** 段階ごとの呼び出し回数の上限。 */
  limits: Record<Stage, number>
  now?: () => number
}

/**
 * 費用のかかる呼び出しを、1 件ずつ数える。
 *
 * 呼び出す前に、制限時間、接続、回数の上限を確かめ、台帳に段階を記録する。
 * 呼び出したあとに、かかった金額を記録する。結果を受け取れなかった呼び出しは、金額が分からないものとして残る。
 */
export class Meter {
  readonly calls: MeteredCall[] = []
  private readonly now: () => number

  constructor(private readonly options: MeterOptions) {
    this.now = options.now ?? Date.now
  }

  /** いま、処理を続けてよいかを確かめる。 */
  check(stage: Stage): void {
    if (this.options.aborted()) throw new StopError('client_disconnected', stage)
    if (this.now() >= this.options.deadline) throw new StopError('deadline', stage)
  }

  /** 呼び出しの記録を始める。呼び出してよくないときは、StopError を投げる。 */
  async begin(stage: Stage, model: string | null, maxMicroUsd: number): Promise<MeteredCall> {
    this.check(stage)
    if (this.calls.filter(call => call.stage === stage).length >= this.options.limits[stage]) throw new StopError('call_limit', stage)
    // 回数は、台帳に尋ねる前に数える。同時に始めた呼び出しが、上限を超えないようにするためである。
    const call: MeteredCall = { stage, model, maxMicroUsd, state: 'refused', microUsd: 0 }
    this.calls.push(call)
    let verdict: { proceed: boolean; reason: string | null }
    try {
      verdict = await this.options.quota.checkpoint(this.options.operationId, stage, model)
    } catch (error) {
      console.error(JSON.stringify({ event: 'api.checkpoint_failed', stage, message: String(error) }))
      throw new StopError('checkpoint_refused', stage, 'ledger_unreachable')
    }
    if (!verdict.proceed) throw new StopError('checkpoint_refused', stage, verdict.reason ?? 'refused')
    // ここから先は費用が発生する。結果を受け取るまで、金額は分からないものとして扱う。
    call.state = 'running'
    return call
  }

  /**
   * 呼び出しを 1 回行う。`costOf` が `null` を返したときは、最大額を記録する。
   * `invoke` に渡す signal は、結果を待つのをやめたときに中断される。
   */
  async call<T>(stage: Stage, model: string | null, maxMicroUsd: number, invoke: (signal: AbortSignal) => Promise<T>, costOf: (result: T) => number | null): Promise<T> {
    const call = await this.begin(stage, model, maxMicroUsd)
    const controller = new AbortController()
    try {
      const result = await this.withinDeadline(invoke(controller.signal), stage)
      this.finish(call, costOf(result))
      return result
    } catch (error) {
      controller.abort()
      this.fail(call, error)
      throw error
    }
  }

  /** 結果を受け取った呼び出しの金額を記録する。`microUsd` が `null` のときは、最大額を記録する。 */
  finish(call: MeteredCall, microUsd: number | null): void {
    call.state = 'done'
    call.microUsd = microUsd ?? call.maxMicroUsd
  }

  /**
   * 失敗した呼び出しを記録する。相手がモデルを動かす前に断ったことが分かるときは、0 を記録する。
   * ほかの失敗では、費用が発生したかどうかが分からないので、金額は分からないまま残る。
   */
  fail(call: MeteredCall, error: unknown): void {
    if (error instanceof UpstreamError && error.rejected) this.finish(call, 0)
  }

  /** 結果を受け取れなかった呼び出しを、最大額で数える。その段階の結果がなくても、処理を続けられるときに使う。 */
  assumeMaximum(stage: Stage): void {
    for (const call of this.calls) {
      if (call.stage === stage && call.state === 'running') this.finish(call, null)
    }
  }

  /** 制限時間までに終わらなければ、StopError を投げる。始めた呼び出しの金額は、分からないまま残る。 */
  withinDeadline<T>(promise: Promise<T>, stage: Stage): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StopError('deadline', stage)), Math.max(this.options.deadline - this.now(), 0))
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  }

  /**
   * ここまでの金額の合計。
   * `started` は、費用が発生する呼び出しを 1 回でも始めたかどうか。
   * `certain` は、始めた呼び出しのすべてで金額が分かっているかどうか。
   */
  total(): { microUsd: number; started: boolean; certain: boolean; lastStage: Stage | null; lastModel: string | null } {
    return {
      microUsd: this.calls.reduce((sum, call) => sum + call.microUsd, 0),
      started: this.calls.some(call => call.state !== 'refused'),
      certain: this.calls.every(call => call.state !== 'running'),
      lastStage: this.calls.at(-1)?.stage ?? null,
      lastModel: this.calls.findLast(call => call.model !== null)?.model ?? null,
    }
  }
}
