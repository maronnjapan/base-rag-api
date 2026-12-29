import { APICallError } from 'ai'
import type { Stage } from '../../../shared/contracts.ts'

/** 呼び出しの結果が使えなかったときのエラー。資料が足りないこととは区別する。 */
export class StageError extends Error {
  constructor(readonly stage: Stage, readonly reason: string) {
    super(reason)
    this.name = 'StageError'
  }
}

/**
 * Cloudflare の外のサービス（TypeSafe AI と Anthropic）の呼び出しが失敗したことを表すエラー。
 *
 * 相手が返したメッセージには、質問や資料の一部が入ることがある。
 * そのままログに出さないように、エラーの種類と HTTP ステータスだけを残す。
 */
export class UpstreamError extends Error {
  /** 相手が、モデルを動かす前に断ったかどうか。断られた呼び出しでは、費用が発生していない。 */
  readonly rejected: boolean

  constructor(service: string, cause: unknown) {
    const status = APICallError.isInstance(cause) ? cause.statusCode : undefined
    super(`${service}: ${cause instanceof Error ? cause.name : 'Error'}${status === undefined ? '' : ` (HTTP ${status})`}`)
    this.name = 'UpstreamError'
    // 529 は、混雑のために受け付けられなかったことを表す。ほかの 5xx は、処理を始めたあとの失敗かもしれない。
    this.rejected = status !== undefined && ((status >= 400 && status < 500) || status === 529)
  }
}
