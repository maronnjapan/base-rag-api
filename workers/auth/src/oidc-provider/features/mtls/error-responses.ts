/**
 * EXTENSION (mtls): how the endpoints answer the failure of a check of
 * mutual TLS (MtlsError, errors.ts). The steps of the feature turn the
 * failure into the error of their endpoint with these functions, so the
 * error steps of the endpoints answer it as they answer their own.
 */
import { TokenEndpointError } from '../../endpoints/token/response.js';
import { UserInfoEndpointError } from '../../endpoints/userinfo/response.js';
import { isMtlsError } from './errors.js';

/**
 * mTLS の検査の失敗を、トークンエンドポイントが 400 で答えるエラーにして返す。
 *
 * `invalid_request` と `invalid_grant` の失敗を、そのエラーコードと説明を持つ `TokenEndpointError` にする（RFC 6749 §5.2）。
 * mTLS の検査の失敗でない値と、保護されたリソースだけが返す `invalid_token` の失敗は、そのまま返す。
 *
 * @spec RFC 6749 §5.2
 */
export function tokenEndpointErrorOf(error: unknown): unknown {
  if (!isMtlsError(error) || error.error === 'invalid_token') return error;
  return new TokenEndpointError({
    status: 400,
    body: { error: error.error, error_description: error.errorDescription },
  });
}

/**
 * mTLS の検査の失敗を、UserInfo エンドポイントが 401 で答えるエラーにして返す。
 *
 * `invalid_token` の失敗を、そのエラーコードと説明を持つ `UserInfoEndpointError` にする。
 * エラーの情報は、リクエストがトークンを提示した認証スキームのチャレンジ（`WWW-Authenticate`）にも入る（RFC 6750 §3）。
 * mTLS の検査の失敗でない値と、トークンエンドポイントだけが返す `invalid_request` と `invalid_grant` の失敗は、そのまま返す。
 *
 * @spec RFC 8705 §3
 * @spec RFC 6750 §3.1
 */
export function userInfoEndpointErrorOf(error: unknown): unknown {
  if (!isMtlsError(error) || error.error !== 'invalid_token') return error;
  return new UserInfoEndpointError(
    { status: 401, body: { error: error.error, error_description: error.errorDescription } },
    { error: error.error, errorDescription: error.errorDescription },
  );
}
