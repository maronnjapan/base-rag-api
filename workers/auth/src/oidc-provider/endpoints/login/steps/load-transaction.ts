import { getAuthTransaction, validateTransactionId, type AuthTransaction } from '../../../core/index.js';
import { parseTransactionId, urlTransactionIdOf, type TransactionReference } from '../../../cookies.js';
import { type LoginError, transactionErrorOutcome } from '../screen.js';
import { step } from '../../step.js';
import type { ProviderDependencies } from '../../../dependencies.js';

export const meta = step({
  id: 'load-transaction',
  endpoint: 'login',
  kind: 'resolve',
  label: 'Cookie が指すトランザクションを読み込む',
  spec: 'OIDC Core 1.0 §3.1.2.3',
  function: 'loadTransaction',
  consumes: ['input'],
  produces: ['transactionId', 'transaction'],
  removable: false,
});

/**
 * Return the cookie transaction only when the URL and any submitted IDs match.
 *
 * トランザクションの ID は、`/authorize` が設定したトランザクションの Cookie（cookies.ts の `buildTransactionCookie()`）から読み、トランザクションはストアから読み込む（`loadTransactionById()`）。
 * Cookie の値と、URL のクエリにある `transaction_id` の値は、`reference` で受け取る。
 * Cookie がないとき、トランザクションが見つからないとき（すでに終わったものを含む）、期限切れのときは、代わりに表示するエラー（ステータスコード 400）を返す。
 *
 * @throws ストアの読み込みで `AuthTransactionError` 以外のエラーが起きたときは、それをそのまま投げる。
 * @spec OIDC Core 1.0 §3.1.2.3
 */
export async function loadTransaction(
  deps: Pick<ProviderDependencies, 'transactionStore'>,
  reference: TransactionReference,
  submittedTransactionIds: readonly unknown[] = [],
): Promise<{ transactionId: string; transaction: AuthTransaction } | LoginError> {
  const transactionId = parseTransactionId(reference.cookie);
  if (!transactionId) {
    return {
      kind: 'error',
      error: 'No authorization request is in progress in this browser. Start again from the application.',
      statusCode: 400,
    };
  }
  try {
    validateTransactionId(transactionId, [urlTransactionIdOf(reference), ...submittedTransactionIds]);
  } catch (error) {
    return transactionErrorOutcome(error);
  }
  const loaded = await loadTransactionById(deps, transactionId);
  if ('kind' in loaded) return loaded;
  return { transactionId, transaction: loaded.transaction };
}

/**
 * ID でトランザクションをストアから読み込んで返す。
 *
 * ID がすでに分かっているとき（Google でのログインのコールバックなど）に使う。
 * トランザクションが見つからないとき（すでに終わったものを含む）と期限切れのときは、代わりに表示するエラー（ステータスコード 400）を返す。
 *
 * @throws ストアの読み込みで `AuthTransactionError` 以外のエラーが起きたときは、それをそのまま投げる。
 */
export async function loadTransactionById(
  deps: Pick<ProviderDependencies, 'transactionStore'>,
  transactionId: string,
): Promise<{ transaction: AuthTransaction } | LoginError> {
  const transactionStore = deps.transactionStore;
  try {
    return { transaction: await getAuthTransaction(transactionId, transactionStore) };
  } catch (error) {
    return transactionErrorOutcome(error);
  }
}
