/**
 * EXTENSION (mtls): the failure of a check of mutual TLS (MtlsError), with
 * the OAuth error code and description to answer it with.
 *
 * mTLS（RFC 8705）の検査が失敗したときのエラー。
 *
 * `error` は、エラーレスポンスにそのまま載せる OAuth のエラーコードである。
 * トークンエンドポイントは RFC 6749 §5.2 のエラーレスポンスに、保護されたリソース（UserInfo エンドポイント）は
 * エラーレスポンスと `WWW-Authenticate` のチャレンジ（RFC 6750 §3）に載せる。
 * `errorDescription` には、このディレクトリの検査が決めた固定の文言だけを入れる。
 * クライアントが送った値を含めないので、`error_description` に使えない文字（RFC 6749 §5.2）が入ることはない。
 */

/** mTLS の検査の失敗を表す OAuth のエラーコードの一覧（{@link isMtlsError} が形で見分けるときにも使う）。 */
const MTLS_ERROR_CODES = [
  /**
   * 証明書束縛を登録したクライアントのトークンリクエストが、登録に合わない。
   * クライアント証明書が無い（RFC 8705 §3.4）、または DPoP proof を送った。
   * トークンエンドポイントが 400 で応答する（RFC 6749 §5.2）。
   */
  'invalid_request',
  /**
   * トークンリクエストに提示されたリフレッシュトークンが証明書に束縛されているのに、その証明書が提示されていない（RFC 8705 §4）。
   * トークンエンドポイントが 400 で応答する（RFC 6749 §5.2）。
   */
  'invalid_grant',
  /**
   * 保護されたリソース（UserInfo エンドポイント）に提示されたアクセストークンが証明書に束縛されているのに、
   * その証明書が提示されていない（RFC 8705 §3）。
   * 保護されたリソースだけが返す RFC 6750 §3.1 のエラーコードで、401 で応答する。
   */
  'invalid_token',
] as const;

/** mTLS の検査の失敗を表す OAuth のエラーコード。 */
export type MtlsErrorCode = (typeof MTLS_ERROR_CODES)[number];

/**
 * mTLS の検査の失敗。
 *
 * `error` と `errorDescription` は、エンドポイントがこの失敗を答えるエラーレスポンスの `error` と `error_description` にする値である。
 */
export class MtlsError extends Error {
  public readonly error: MtlsErrorCode;
  public readonly errorDescription: string;

  constructor(error: MtlsErrorCode, errorDescription: string) {
    super(errorDescription);
    this.name = 'MtlsError';
    this.error = error;
    this.errorDescription = errorDescription;
  }
}

/**
 * 値が mTLS の検査の失敗（`MtlsError`）かを、形で見分けて返す。
 *
 * 形で見分けるのは、別に読み込まれた（バンドルで複製された）このモジュールのエラーも同じに扱うためである。
 * `name` が `MtlsError` で、`error` が mTLS の検査のエラーコード（`MtlsErrorCode`）のどれかで、文字列の `errorDescription` を持つ値を、mTLS の検査の失敗とみなす。
 */
export function isMtlsError(value: unknown): value is MtlsError {
  if (value instanceof MtlsError) return true;
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { name?: unknown; error?: unknown; errorDescription?: unknown };
  return (
    candidate.name === 'MtlsError' &&
    (MTLS_ERROR_CODES as readonly unknown[]).includes(candidate.error) &&
    typeof candidate.errorDescription === 'string'
  );
}
