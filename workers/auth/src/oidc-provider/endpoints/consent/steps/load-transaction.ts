import { getAuthTransaction, validateTransactionId, type AuthTransaction } from '../../../core/index.js';
import { parseTransactionId, urlTransactionIdOf, type TransactionReference } from '../../../cookies.js';
import type { ProviderDependencies } from '../../../dependencies.js';
import { type ConsentError, transactionErrorOutcome } from '../screen.js';
import { step } from '../../step.js';

export const meta = step({
  id: 'load-transaction',
  endpoint: 'consent',
  kind: 'resolve',
  label: 'Cookie が指すトランザクションを読み込む',
  spec: 'OIDC Core 1.0 §3.1.2.4',
  function: 'loadTransaction',
  consumes: ['input'],
  produces: ['transactionId', 'transaction'],
  removable: false,
});

/**
 * Return the cookie transaction only when the URL and any submitted IDs match.
 *
 * トランザクションの ID は、`/authorize` が設定したトランザクションの Cookie（cookies.ts の `buildTransactionCookie()`）から読み、トランザクションはストアから読み込む。
 * Cookie がないとき、トランザクションが見つからないとき（すでに終わったものを含む）、期限切れのときは、代わりに表示するエラー（ステータスコード 400）を返す。
 *
 * @throws ストアの読み込みで `AuthTransactionError` 以外のエラーが起きたときは、それをそのまま投げる。
 * @spec OIDC Core 1.0 §3.1.2.4
 */
export async function loadTransaction(
  deps: Pick<ProviderDependencies, 'transactionStore'>,
  reference: TransactionReference,
  submittedTransactionIds: readonly unknown[] = [],
): Promise<{ transactionId: string; transaction: AuthTransaction } | ConsentError> {
  const transactionId = parseTransactionId(reference.cookie);
  if (!transactionId) {
    return {
      kind: 'error',
      error: 'No authorization request is in progress in this browser. Start again from the application.',
      statusCode: 400,
    };
  }
  const transactionStore = deps.transactionStore;
  try {
    validateTransactionId(transactionId, [urlTransactionIdOf(reference), ...submittedTransactionIds]);
    return { transactionId, transaction: await getAuthTransaction(transactionId, transactionStore) };
  } catch (error) {
    return transactionErrorOutcome(error);
  }
}
