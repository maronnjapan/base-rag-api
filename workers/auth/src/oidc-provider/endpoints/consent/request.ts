/**
 * The values the consent steps read from a request (the mappers of the
 * consent screen). They only take values out: checking them is the steps'
 * work.
 */
import { formFieldOf, formOf, type ProviderRequest } from '../../http.js';
import type { ConsentRequestInput, ConsentSubmission } from './screen.js';

/**
 * GET `/consent` のリクエストから、同意画面の表示に使う値を取り出して返す。
 *
 * 取り出すのは、`Cookie` ヘッダーの値と、URL のクエリにある `transaction_id` の値のすべてである。
 */
export function consentRequestOf(request: ProviderRequest): ConsentRequestInput {
  return {
    cookie: request.headers.cookie ?? null,
    urlTransactionIds: new URLSearchParams(request.query).getAll('transaction_id'),
  };
}

/**
 * POST `/consent` のリクエストから、同意フォームの送信の値を取り出して返す。
 *
 * 取り出すのは、`consentRequestOf()` の値、フォームの送信元を示す `Origin` と `Sec-Fetch-Site` のヘッダーの値、フォームの `transaction_id`、`csrf_token`、`action` である。
 * フォームの本文は一度だけ読む。
 * 本文をフォームとして読めないときは、どのフィールドも空文字列にする。
 */
export async function consentSubmissionOf(request: ProviderRequest): Promise<ConsentSubmission> {
  const form = await formOf(request);
  return {
    ...consentRequestOf(request),
    origin: request.headers.origin ?? null,
    secFetchSite: request.headers['sec-fetch-site'] ?? null,
    transactionId: formFieldOf(form, 'transaction_id'),
    csrfToken: formFieldOf(form, 'csrf_token'),
    action: formFieldOf(form, 'action'),
  };
}
