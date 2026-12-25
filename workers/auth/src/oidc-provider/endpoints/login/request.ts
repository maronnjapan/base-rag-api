/**
 * The values the login steps read from a request (the mappers of the login
 * screen). They only take values out: checking them is the steps' work.
 */
import { formFieldOf, formOf, type ProviderRequest } from '../../http.js';
import type { LoginRequestInput, LoginSubmission } from './screen.js';

/**
 * GET `/login` のリクエストから、ログイン画面の表示に使う値を取り出して返す。
 *
 * 取り出すのは、`Cookie` ヘッダーの値と、URL のクエリにある `transaction_id` の値のすべてである。
 */
export function loginRequestOf(request: ProviderRequest): LoginRequestInput {
  return {
    cookie: request.headers.cookie ?? null,
    urlTransactionIds: new URLSearchParams(request.query).getAll('transaction_id'),
  };
}

/**
 * POST `/login` のリクエストから、ログインフォームの送信の値を取り出して返す。
 *
 * 取り出すのは、`loginRequestOf()` の値、フォームの送信元を示す `Origin` と `Sec-Fetch-Site` のヘッダーの値、フォームの `transaction_id`、`csrf_token`、`username`、`password` である。
 * フォームの本文は一度だけ読む。
 * 本文をフォームとして読めないときは、どのフィールドも空文字列にする。
 */
export async function loginSubmissionOf(request: ProviderRequest): Promise<LoginSubmission> {
  const form = await formOf(request);
  return {
    ...loginRequestOf(request),
    origin: request.headers.origin ?? null,
    secFetchSite: request.headers['sec-fetch-site'] ?? null,
    transactionId: formFieldOf(form, 'transaction_id'),
    csrfToken: formFieldOf(form, 'csrf_token'),
    username: formFieldOf(form, 'username'),
    password: formFieldOf(form, 'password'),
  };
}
