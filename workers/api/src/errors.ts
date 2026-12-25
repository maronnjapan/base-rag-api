/**
 * API が利用者に返すエラー。
 *
 * `reason` は記録に残す理由で、応答の本文には入れない。
 * 応答の本文に入れるのは `code` だけである。内部の状態を、応答から読み取らせないためである。
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reason: string,
    readonly headers: Record<string, string> = {},
    /** 質問を処理した結果を、利用者に知らせる本文。409 のときに、元の操作の ID と状態を入れる。 */
    readonly detail: Record<string, unknown> = {},
  ) {
    super(reason)
    this.name = 'ApiError'
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError
}
